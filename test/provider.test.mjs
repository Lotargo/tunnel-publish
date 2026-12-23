import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { PublicationStatus, isReady } from '../src/status.mjs';
import { runPublisher } from '../src/provider.mjs';

const config = { profile: 'demo', provider: { type: 'opentunnel', api: 'https://example.com' }, routes: { demo: { target: 'nginx:8080', proxyProtocol: 'v2' } } };
const state = phase => ({ store: {}, phase: () => phase, flush: async () => {} });

function fixture(controller) {
  let finish;
  const counts = { close: 0, dispose: 0, drained: 0 };
  const closed = new Promise(resolve => { finish = resolve; });
  const connection = {
    urls: { demo: 'https://demo.example.com' },
    tunnel: { certificateExpiry: new Date('2030-01-01T00:00:00Z'), token: 'MUST_NOT_LOG', privateKey: 'MUST_NOT_LOG' },
    status: () => ({ state: 'connected', connections: 3, connectedAt: 1 }),
    events: (async function* () { for (let i=0;i<8;i+=1) { counts.drained += 1; yield { type: 'connection-opened' }; } })(),
    closed,
    close: async () => { counts.close += 1; finish(); },
  };
  controller.signal.addEventListener('abort', finish, { once: true });
  const client = {
    tunnel: { connect: async options => {
      assert.equal(options.onRouteConflict, 'fail');
      assert.deepEqual(options.routes, { demo: { target: 'nginx:8080', proxyProtocol: 'v2' } });
      options.onEvent({ type: 'connecting' });
      return connection;
    }},
    dispose: async () => { counts.dispose += 1; },
  };
  return { connection, counts, client };
}

test('publisher attaches, drains every event, exposes sanitized status, then stops', async () => {
  const controller = new AbortController();
  const records = [];
  const status = new PublicationStatus(config, record => records.push(record));
  const f = fixture(controller);
  const running = runPublisher(config, state('ready'), status, controller.signal, { makeClient: () => f.client });
  await setImmediate();
  assert.equal(isReady(status.snapshot()), true);
  assert.equal(status.snapshot().connections, 3);
  assert.equal(status.snapshot().urls.demo, 'https://demo.example.com');
  assert.doesNotMatch(JSON.stringify({ records, snapshot: status.snapshot() }), /MUST_NOT_LOG/);
  controller.abort();
  assert.deepEqual(await running, { state: 'stopped' });
  assert.equal(f.counts.drained, 8);
  assert.equal(f.counts.close, 1);
  assert.equal(f.counts.dispose, 1);
});

test('conflict is fatal without stealing the route or repeating provisioning', async () => {
  let attempts = 0;
  const status = new PublicationStatus(config);
  const result = await runPublisher(config, state('ready'), status, new AbortController().signal, {
    makeClient: () => ({ tunnel: { connect: async () => { attempts += 1; throw { code: 'route_conflict' }; } }, dispose: async () => {} }),
    wait: () => assert.fail('conflict must not retry'),
  });
  assert.deepEqual(result, { state: 'blocked', errorCode: 'route_conflict' });
  assert.equal(attempts, 1);
});

test('a durable pending identity permits retry after a transient lookup failure', async () => {
  const controller = new AbortController();
  const status = new PublicationStatus(config);
  const f = fixture(controller);
  let attempts = 0;
  const running = runPublisher(config, state('pending'), status, controller.signal, {
    makeClient: () => ++attempts === 1 ? {
      tunnel: { connect: async () => { throw { cause: { _tag: 'ServiceUnavailableError' } }; } }, dispose: async () => {},
    } : f.client,
    wait: async () => {},
  });
  await setImmediate();
  assert.equal(attempts, 2);
  assert.equal(isReady(status.snapshot()), true);
  controller.abort();
  assert.deepEqual(await running, { state: 'stopped' });
});

test('an ambiguous first create error is not retried automatically', async () => {
  let attempts = 0;
  const result = await runPublisher(config, state('none'), new PublicationStatus(config), new AbortController().signal, {
    makeClient: () => ({ tunnel: { connect: async () => { attempts += 1; throw { cause: { code: 'ETIMEDOUT' } }; } }, dispose: async () => {} }),
    wait: () => assert.fail('Ambiguous create must not retry'),
  });
  assert.equal(result.state, 'blocked');
  assert.equal(attempts, 1);
});
