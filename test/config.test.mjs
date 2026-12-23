import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, sdkRoutes } from '../src/config.mjs';

const input = `version: 1
profile: demo-project
provider:
  type: opentunnel
routes:
  demo:
    target: nginx:8080
    proxyProtocol: v2
  "@":
    target: "[::1]:3000"
    proxyProtocol: none
`;

test('validates a named and root route; direct route has no PROXY header', () => {
  const config = parseConfig(input);
  assert.equal(config.provider.api, 'https://opentunnel.xyz');
  assert.deepEqual(sdkRoutes(config), { demo: { target: 'nginx:8080', proxyProtocol: 'v2' }, '@': '[::1]:3000' });
});

test('normalizes an explicit HTTPS origin', () => {
  assert.equal(parseConfig(input.replace('type: opentunnel', 'type: opentunnel\n  api: https://example.com:443/')).provider.api, 'https://example.com');
});

for (const [label, invalid] of [
  ['version', input.replace('version: 1','version: 2')],
  ['profile', input.replace('demo-project','../demo')],
  ['unknown field', input+'extra: true\n'],
  ['duplicate key', input.replace('version: 1','version: 1\nversion: 1')],
  ['duplicate route', input+'  demo:\n    target: other:80\n    proxyProtocol: none\n'],
  ['route name', input.replace('  demo:', '  api.example:')],
  ['port', input.replace('nginx:8080','nginx:65536')],
  ['URL target', input.replace('nginx:8080','http://nginx:8080')],
  ['malformed IPv6', input.replace('[::1]:3000','[bad]:3000')],
  ['proxy option', input.replace('proxyProtocol: v2','proxyProtocol: v1')],
  ['missing proxy option', input.replace('    proxyProtocol: v2\n','')],
  ['empty routes', input.split('routes:')[0]+'routes: {}\n'],
  ['insecure provider', input.replace('type: opentunnel','type: opentunnel\n  api: http://example.com')],
  ['embedded credentials', input.replace('type: opentunnel','type: opentunnel\n  api: https://user:pass@example.com')],
  ['provider path', input.replace('type: opentunnel','type: opentunnel\n  api: https://example.com/path')],
  ['alias', input.replace('profile: demo-project','profile: &profile demo-project').replace('target: nginx:8080','target: *profile')],
  ['multiple documents', input+'---\nversion: 1\n'],
]) {
  test(`rejects ${label}`, () => assert.throws(() => parseConfig(invalid), { name: 'PublishError' }));
}
