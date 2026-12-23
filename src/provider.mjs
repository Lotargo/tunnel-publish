import { create, publicUrl } from '@opentunnel/client';
import { EnvHttpProxyAgent, fetch as httpFetch } from 'undici';
import { setTimeout as delay } from 'node:timers/promises';
import { sdkRoutes } from './config.mjs';
import { PublishError, safeCode } from './errors.mjs';

function transient(error) {
  let cause = error;
  for (let depth = 0; cause && depth < 6; depth += 1, cause = cause.cause) {
    if (cause._tag === 'ServiceUnavailableError' || cause.reason?._tag === 'TransportError' ||
        ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH'].includes(cause.code)) return true;
    const code = cause.response?.status;
    if (code === 429 || (code >= 500 && code <= 599)) return true;
  }
  return false;
}

async function drainEvents(connection) {
  // The SDK feeds an unbounded async event queue even when onEvent is supplied.
  for await (const _event of connection.events) { /* drained; status is read from the SDK */ }
}

/** Runs one SDK bridge. Known fatal errors block, SDK handles attached-bridge reconnects. */
export async function runPublisher(config, state, status, signal, {
  makeClient = create,
  storageSignal,
  wait = delay,
} = {}) {
  const combined = storageSignal ? AbortSignal.any([signal, storageSignal]) : signal;
  let retry = 1000;
  while (!combined.aborted) {
    let client;
    let connection;
    let events;
    let failure;
    try {
      client = makeClient({ api: config.provider.api, store: state.store });
      connection = await client.tunnel.connect({
        profile: config.profile,
        routes: sdkRoutes(config),
        signal: combined,
        onRouteConflict: 'fail',
        onEvent: event => { if (!combined.aborted) status.event(event); },
      });
      // Attach rejection handlers to both SDK promises immediately.
      connection.closed.catch(() => {});
      events = drainEvents(connection).catch(() => {});
      status.attach(connection);
      await connection.closed;
      if (!combined.aborted) failure = new PublishError('transport_stopped', 'Bridge stopped unexpectedly.');
    } catch (error) { failure = error; }
    finally {
      status.detach();
      if (connection) await connection.close().catch(() => {});
      if (client) await client.dispose().catch(() => {});
      if (events) await events;
      try { await state.flush(); } catch (error) { failure = error; }
    }
    if (signal.aborted) return { state: 'stopped' };
    if (storageSignal?.aborted) return { state: 'blocked', errorCode: safeCode(storageSignal.reason, 'state_write_failed') };
    // Retry an interrupted provision/lookup only when the identity is already durable.
    // Repeating an ambiguous create request could register another tunnel.
    if (!connection && state.phase() !== 'none' && transient(failure) && !['bad_token', 'route_conflict', 'cert_not_ready'].includes(failure?.code)) {
      status.setState('reconnecting', 'provider_unavailable');
      try { await wait(retry, undefined, { signal: combined }); } catch { break; }
      retry = Math.min(retry * 2, 30_000);
      continue;
    }
    return { state: 'blocked', errorCode: safeCode(failure) };
  }
  return signal.aborted ? { state: 'stopped' } : { state: 'blocked', errorCode: safeCode(storageSignal?.reason, 'state_write_failed') };
}

async function deleteRemote(api, identity) {
  const dispatcher = new EnvHttpProxyAgent();
  try {
    const response = await httpFetch(new URL(`/api/tunnel/${encodeURIComponent(identity.id)}`, api), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${identity.token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      dispatcher,
    });
    await response.body?.cancel();
    return response.status;
  } finally { await dispatcher.close(); }
}

/** The SDK's remove only handles ready identities. The same documented DELETE covers pending ones. */
export async function revokePublisher(config, state, { removeRemote = deleteRemote } = {}) {
  if (!state) return { revoked: false, urls: {} };
  const identity = await state.store.load(config.profile) ?? await state.store.loadPending(config.profile);
  if (!identity) return { revoked: false, urls: {} };
  let responseStatus;
  try { responseStatus = await removeRemote(config.provider.api, identity); } catch {
    throw new PublishError('revoke_not_confirmed', 'The gateway did not confirm revocation; identity was preserved.');
  }
  if (responseStatus !== 204) {
    throw new PublishError('revoke_not_confirmed', `Gateway returned HTTP ${Number.isInteger(responseStatus) ? responseStatus : 'error'}. Identity was preserved.`);
  }
  const urls = Object.fromEntries(Object.keys(config.routes).map(route => [route, publicUrl(route, identity.hostname)]));
  await state.store.remove(config.profile);
  await state.flush();
  return { revoked: true, urls };
}
