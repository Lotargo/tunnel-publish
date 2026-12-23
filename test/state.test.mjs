import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openState } from '../src/state.mjs';
import { revokePublisher } from '../src/provider.mjs';

const config = { profile: 'demo', provider: { type: 'opentunnel', api: 'https://example.com' }, routes: { demo: { target: 'web:80', proxyProtocol: 'v2' } } };
const pending = { id: 'id-1', hostname: 'example-id.example.com', token: 'test-token', privateKey: 'test-private-key', csr: 'test-csr' };
const ready = { ...pending, certificate: 'test-certificate', chain: '', certificateExpiry: new Date('2030-01-01T00:00:00.000Z') };

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'tunnel-publish-state-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('pending and ready identity are durable and bound to the configured provider', async t => {
  const path = await directory(t);
  const state = await openState(path, config);
  assert.equal(state.phase(), 'none');
  await state.store.savePending(config.profile, pending);
  const resumed = await openState(path, config);
  assert.deepEqual(await resumed.store.loadPending(config.profile), pending);
  await resumed.store.save(config.profile, ready);
  const reopened = await openState(path, config);
  assert.equal(reopened.phase(), 'ready');
  assert.equal((await reopened.store.load(config.profile)).certificateExpiry.toISOString(), ready.certificateExpiry.toISOString());
  assert.equal(await reopened.store.loadPending(config.profile), undefined);
  assert.equal((await reopened.store.list()).length, 1);
  if (process.platform !== 'win32') assert.equal((await stat(join(path,'identity.json'))).mode & 0o777, 0o600);
  await assert.rejects(openState(path, { ...config, profile: 'other' }), { code: 'state_binding_mismatch' });
  await assert.rejects(openState(path, { ...config, provider: { ...config.provider, api: 'https://different.example.com' } }), { code: 'state_binding_mismatch' });
});

test('recovers a complete interrupted atomic replacement and preserves damaged replacements', async t => {
  const path = await directory(t);
  const state = await openState(path, config);
  await state.store.savePending(config.profile, pending);
  const body = JSON.parse(await readFile(join(path, 'identity.json'), 'utf8'));
  const replacement = { ...body, identity: { kind: 'ready', data: { ...ready, certificateExpiry: ready.certificateExpiry.toISOString() } } };
  await writeFile(join(path, 'identity.next'), JSON.stringify(replacement), { mode: 0o600 });
  assert.equal((await openState(path, config)).phase(), 'ready');
  await writeFile(join(path, 'identity.next'), '{', { mode: 0o600 });
  await assert.rejects(openState(path, config), { code: 'state_invalid' });
  assert.equal(await readFile(join(path, 'identity.next'), 'utf8'), '{');
  assert.equal(JSON.parse(await readFile(join(path, 'identity.json'), 'utf8')).identity.kind, 'ready');
});

test('fails closed on an unbound volume and identity replacement', async t => {
  const path = await directory(t);
  await writeFile(join(path, 'unknown'), 'unsafe to adopt');
  await assert.rejects(openState(path, config), { code: 'state_unbound' });
  const separate = await directory(t);
  const state = await openState(separate, config);
  await state.store.savePending(config.profile, pending);
  await assert.rejects(state.store.savePending(config.profile, { ...pending, id: 'different' }), { code: 'state_transition' });
  const reopened = await openState(separate, config);
  assert.equal((await reopened.store.loadPending(config.profile)).id, pending.id);
});

for (const phase of ['pending', 'ready']) {
  test(`revocation confirms remote removal before clearing ${phase} credentials`, async t => {
    const path = await directory(t);
    const state = await openState(path, config);
    if (phase === 'pending') await state.store.savePending(config.profile, pending);
    else await state.store.save(config.profile, ready);
    for (const code of [503, 404]) {
      await assert.rejects(revokePublisher(config, state, { removeRemote: async () => code }), { code: 'revoke_not_confirmed' });
      assert.equal(state.phase(), phase);
    }
    const result = await revokePublisher(config, state, { removeRemote: async (api, identity) => {
      assert.equal(api, config.provider.api);
      assert.equal(identity.token, pending.token);
      return 204;
    }});
    assert.equal(result.revoked, true);
    const reopened = await openState(path, config);
    assert.equal(reopened.phase(), 'none');
    assert.doesNotMatch(await readFile(join(path, 'identity.json'), 'utf8'), /test-token|test-private-key/);
    const repeat = await revokePublisher(config, reopened, { removeRemote: async () => assert.fail('Unexpected provider request') });
    assert.equal(repeat.revoked, false);
  });
}
