import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readConfig } from './config.mjs';
import { openState } from './state.mjs';
import { openControl, PublicationStatus } from './status.mjs';
import { revokePublisher, runPublisher } from './provider.mjs';
import { safeCode, safeError } from './errors.mjs';

export const stateDirectory = () => process.env.TUNNEL_PUBLISH_STATE_DIR || '/state';
export const runDirectory = () => process.env.TUNNEL_PUBLISH_RUN_DIR || '/run/tunnel-publish';
const log = record => console.log(JSON.stringify(record));

function waitForAbort(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
}

export async function runService(config, signal, {
  directory = stateDirectory(),
  controlDirectory = runDirectory(),
  logger = log,
} = {}) {
  const status = new PublicationStatus(config, logger);
  const closeControl = await openControl(controlDirectory, () => status.snapshot());
  const storage = new AbortController();
  try {
    let result;
    try {
      const state = await openState(directory, config, { onFailure: error => storage.abort(error) });
      status.setPhase(state.phase);
      result = await runPublisher(config, state, status, signal, { storageSignal: storage.signal });
    } catch (error) { result = { state: 'blocked', errorCode: safeCode(error, 'state_read_failed') }; }
    if (result.state === 'blocked' && !signal.aborted) {
      status.setState('blocked', result.errorCode);
      await waitForAbort(signal);
    }
  } finally {
    status.setState('stopped');
    await closeControl();
  }
}

// Executed by the foreground flock subprocess, never by the public entrypoint without a lock.
async function main() {
  process.umask(0o077);
  const [command, configPath] = process.argv.slice(2);
  const config = await readConfig(configPath);
  if (command === 'revoke') {
    const state = await openState(stateDirectory(), config, { create: false });
    log(await revokePublisher(config, state));
    return;
  }
  const channel = new AbortController();
  const stop = () => channel.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await runService(config, channel.signal);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(safeError(error)); process.exitCode = 1; });
}
