import { mkdir, lstat, open, readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidProfile } from '@opentunnel/protocol/names';
import { PublishError } from './errors.mjs';

const STATE_VERSION = 1;
const string = value => typeof value === 'string' && value.length > 0;

function stateError(code, message, cause) {
  return new PublishError(code, message, { cause });
}

function validateIdentity(identity) {
  if (identity === null) return;
  if (!identity || !['pending', 'ready'].includes(identity.kind) ||
      !['id', 'hostname', 'token', 'privateKey'].every(key => string(identity.data?.[key]))) {
    throw stateError('state_invalid', 'Stored identity is incomplete or invalid.');
  }
  const data = identity.data;
  if (identity.kind === 'pending') {
    if (!string(data.csr)) throw stateError('state_invalid', 'Pending identity is incomplete.');
  } else if (!string(data.certificate) || typeof data.chain !== 'string' ||
      !string(data.certificateExpiry) || !Number.isFinite(Date.parse(data.certificateExpiry))) {
    throw stateError('state_invalid', 'Stored certificate is incomplete or invalid.');
  }
}

function validateState(state, config) {
  if (!state || state.version !== STATE_VERSION || typeof state.profile !== 'string' || !isValidProfile(state.profile) ||
      typeof state.api !== 'string' || !Object.hasOwn(state, 'identity')) {
    throw stateError('state_invalid', 'Identity state has an unsupported or damaged format.');
  }
  if (state.profile !== config.profile || state.api !== config.provider.api) {
    throw stateError('state_binding_mismatch', 'The volume is bound to another profile or API origin. Use a separate volume.');
  }
  validateIdentity(state.identity);
  return state;
}

function validateTransition(current, replacement) {
  if (replacement && current &&
      (replacement.data.id !== current.data.id || replacement.data.token !== current.data.token ||
       replacement.data.hostname !== current.data.hostname ||
       (current.kind === 'ready' && replacement.kind === 'pending'))) {
    throw stateError('state_transition', 'The SDK attempted to replace an existing identity.');
  }
}

async function readOptional(path, config) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
      throw stateError('state_invalid', 'Identity state must be a regular, owner-only file.');
    }
    const body = await readFile(path, 'utf8');
    let value;
    try { value = JSON.parse(body); } catch {
      throw stateError('state_invalid', 'An identity state file is damaged. It was preserved for recovery.');
    }
    return validateState(value, config);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    if (error instanceof PublishError) throw error;
    throw stateError('state_read_failed', 'Identity state could not be read.', error);
  }
}

async function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function commit(directory, next, destination) {
  await rename(next, destination);
  await syncDirectory(directory);
}

async function writeState(directory, nextPath, path, state) {
  let handle;
  try {
    handle = await open(nextPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(state)}\n`, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await commit(directory, nextPath, path);
  } catch (error) {
    // Leave an interrupted replacement available for inspection/recovery.
    throw stateError('state_write_failed', 'Identity state could not be saved atomically.', error);
  }
}

function pendingData(value) {
  return { id: value.id, hostname: value.hostname, token: value.token, privateKey: value.privateKey, csr: value.csr };
}

function readyData(value) {
  return {
    id: value.id, hostname: value.hostname, token: value.token, privateKey: value.privateKey,
    certificate: value.certificate, chain: value.chain,
    certificateExpiry: value.certificateExpiry instanceof Date && Number.isFinite(value.certificateExpiry.getTime())
      ? value.certificateExpiry.toISOString() : value.certificateExpiry,
  };
}

/** An OpenTunnel storage implementation. Operations must run under the volume's flock. */
export async function openState(directory, config, { create = true, onFailure = () => {} } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'identity.json');
  const nextPath = join(directory, 'identity.next');
  let state = await readOptional(path, config);
  const next = await readOptional(nextPath, config);
  if (next) {
    validateTransition(state?.identity, next.identity);
    await commit(directory, nextPath, path).catch(error => {
      throw stateError('state_write_failed', 'Interrupted identity replacement could not be recovered.', error);
    });
    state = next;
  }
  if (!state) {
    // Refuse to adopt credentials created by another CLI without an origin binding.
    const entries = await readdir(directory);
    if (entries.some(name => name !== '.lock')) {
      throw stateError('state_unbound', 'The volume contains unrecognized state. Use a separate volume.');
    }
    if (!create) return null;
    state = { version: STATE_VERSION, profile: config.profile, api: config.provider.api, identity: null };
    await writeState(directory, nextPath, path, state);
  }
  let tail = Promise.resolve();
  let failed;
  function requireProfile(profile) {
    if (profile !== config.profile) throw stateError('state_binding_mismatch', 'Unexpected storage profile.');
  }
  async function current() {
    await tail;
    if (failed) throw failed;
    return state.identity;
  }
  function update(profile, identity) {
    requireProfile(profile);
    const operation = tail.then(async () => {
      if (failed) throw failed;
      validateIdentity(identity);
      validateTransition(state.identity, identity);
      const replacement = { ...state, identity };
      await writeState(directory, nextPath, path, replacement);
      state = replacement;
    });
    tail = operation.catch(error => { failed = error; onFailure(error); });
    return operation;
  }
  const store = {
    async profiles() { return await current() ? [config.profile] : []; },
    async load(profile) {
      requireProfile(profile);
      const identity = await current();
      return identity?.kind === 'ready' ? { ...identity.data, certificateExpiry: new Date(identity.data.certificateExpiry) } : undefined;
    },
    async loadPending(profile) {
      requireProfile(profile);
      const identity = await current();
      return identity?.kind === 'pending' ? { ...identity.data } : undefined;
    },
    save(profile, identity) { return update(profile, { kind: 'ready', data: readyData(identity) }); },
    savePending(profile, identity) { return update(profile, { kind: 'pending', data: pendingData(identity) }); },
    remove(profile) { return update(profile, null); },
    async list() {
      const tunnel = await this.load(config.profile);
      return tunnel ? [{ profile: config.profile, tunnel }] : [];
    },
  };
  return {
    store,
    phase: () => state.identity?.kind ?? 'none',
    async flush() { await tail; if (failed) throw failed; },
  };
}
