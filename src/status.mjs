import { createServer, createConnection } from 'node:net';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { PublishError } from './errors.mjs';

const MAX_SNAPSHOT_BYTES = 256 * 1024;
const STATES = new Set(['starting', 'connecting', 'connected', 'reconnecting', 'blocked', 'stopped']);
const socketName = 'control.sock';

export class PublicationStatus {
  #connection;
  #phase = () => 'none';
  #state;
  #routes;
  #urls = {};
  #certificateExpiry = null;
  #connectedAt = null;
  #errorCode = null;
  #profile;
  #api;
  #logger;

  constructor(config, logger = () => {}) {
    this.#profile = config.profile;
    this.#api = config.provider.api;
    this.#routes = config.routes;
    this.#state = 'starting';
    this.#logger = logger;
  }
  setPhase(phase) { this.#phase = phase; }
  setState(state, errorCode = null) {
    if (this.#state === state && this.#errorCode === errorCode) return;
    this.#state = state;
    this.#errorCode = errorCode;
    this.#logger({ event: 'state', state, ...(errorCode ? { errorCode } : {}) });
  }
  attach(connection) {
    const urls = connection.urls;
    this.#urls = Object.fromEntries(Object.keys(this.#routes).map(name => {
      let address;
      try { address = new URL(urls[name]); } catch { throw new PublishError('provider_error', 'Provider did not return every route URL.'); }
      if (address.protocol !== 'https:' || address.username || address.password ||
          address.search || address.hash || address.pathname !== '/') {
        throw new PublishError('provider_error', 'Provider returned an invalid HTTPS URL.');
      }
      return [name, address.origin];
    }));
    this.#certificateExpiry = expiryString(connection.tunnel.certificateExpiry);
    this.#connection = connection;
    this.setState('connected');
    this.#logger({ event: 'published', urls: this.#urls });
  }
  detach() { this.#connection = undefined; }
  event(event) {
    switch (event.type) {
      case 'connecting': this.setState('connecting'); break;
      case 'connected':
        if (this.#connection) this.setState('connected');
        break;
      case 'disconnected':
      case 'reconnecting': this.setState('reconnecting', 'provider_unavailable'); break;
      case 'route-conflict': this.setState('blocked', 'route_conflict'); break;
      case 'certificate-renewed': this.#certificateExpiry = expiryString(event.expiry); break;
      default: break;
    }
  }
  snapshot() {
    let connections = 0;
    let state = this.#state;
    if (this.#connection && !['blocked', 'stopped'].includes(state)) {
      try {
        const current = this.#connection.status();
        if (STATES.has(current.state)) state = current.state;
        if (current.state === 'waiting-routes') state = 'connecting';
        if (Number.isSafeInteger(current.connections) && current.connections >= 0) connections = current.connections;
        if (Number.isFinite(current.connectedAt)) this.#connectedAt = new Date(current.connectedAt).toISOString();
      } catch { state = 'reconnecting'; }
    }
    return {
      version: 1,
      profile: this.#profile,
      provider: { type: 'opentunnel', api: this.#api },
      state,
      identityPhase: this.#phase(),
      routes: this.#routes,
      urls: this.#urls,
      connections,
      connectedAt: this.#connectedAt,
      certificateExpiry: this.#certificateExpiry,
      errorCode: state === 'connected' ? null : this.#errorCode,
    };
  }
}

function expiryString(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function connectSocket(path, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(timeout, () => socket.destroy(new PublishError('control_unavailable', 'Control socket timed out.')));
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

export async function openControl(directory, snapshot) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, socketName);
  try {
    const existing = await lstat(path);
    if (!existing.isSocket()) throw new PublishError('control_invalid', 'Control path is not a Unix socket.');
    let active;
    try { active = await connectSocket(path, 500); } catch (error) {
      if (error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT') {
        throw new PublishError('control_unavailable', 'Could not establish whether the existing control socket is stale.');
      }
    }
    if (active) {
      active.destroy();
      throw new PublishError('control_unavailable', 'A publisher already owns the control socket.');
    }
    await unlink(path);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.setTimeout(2000, () => socket.destroy());
    try { socket.end(`${JSON.stringify(snapshot())}\n`); } catch { socket.destroy(); }
  });
  server.listen(path);
  await once(server, 'listening');
  try { await chmod(path, 0o600); } catch (error) {
    await new Promise(resolve => server.close(resolve));
    throw error;
  }
  return () => new Promise(resolve => server.close(resolve));
}

export function readControl(directory) {
  const path = join(directory, socketName);
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let bytes = 0;
    let data = '';
    socket.setEncoding('utf8');
    socket.setTimeout(2000, () => socket.destroy(new PublishError('control_unavailable', 'Control socket timed out.')));
    socket.on('error', error => reject(error instanceof PublishError ? error :
      new PublishError('control_unavailable', 'Publisher control socket is unavailable.')));
    socket.on('data', chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_SNAPSHOT_BYTES) {
        socket.destroy(new PublishError('control_invalid', 'Control response is too large.'));
        return;
      }
      data += chunk;
    });
    socket.once('end', () => {
      try {
        const result = JSON.parse(data);
        if (result.version !== 1 || !STATES.has(result.state) || !result.routes || !result.urls) throw new Error('Invalid snapshot');
        resolve(result);
      } catch { reject(new PublishError('control_invalid', 'Control response is invalid.')); }
    });
    socket.once('close', () => reject(new PublishError('control_unavailable', 'Control socket closed without response.')));
  });
}

export function isReady(snapshot) {
  return snapshot.state === 'connected' && Object.keys(snapshot.routes ?? {}).length > 0 &&
    Object.keys(snapshot.routes).every(name => typeof snapshot.urls?.[name] === 'string');
}
