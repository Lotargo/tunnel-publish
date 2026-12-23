import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { parseDocument } from 'yaml';
import { isValidRouteName } from '@opentunnel/client';
import { isValidProfile, parseTarget } from '@opentunnel/protocol/names';
import { PublishError } from './errors.mjs';

export const DEFAULT_PROVIDER_API = 'https://opentunnel.xyz';
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_ROUTES = 128;

function invalid(message) {
  throw new PublishError('invalid_config', message);
}

function record(value, allowed, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    invalid(`${field} must be a mapping.`);
  }
  if (allowed && Object.keys(value).some(key => !allowed.includes(key))) {
    invalid(`${field} contains an unsupported field.`);
  }
  return value;
}

export function normalizeProviderApi(value = DEFAULT_PROVIDER_API) {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#\s\\]+\/?$/i.test(value)) invalid('provider.api must be an HTTPS origin.');
  let parsed;
  try { parsed = new URL(value); } catch { invalid('provider.api must be an HTTPS origin.'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash || /[?#]/.test(value)) {
    invalid('provider.api must be an HTTPS origin without credentials, path, query or fragment.');
  }
  return parsed.origin;
}

function routeTarget(value) {
  if (typeof value !== 'string') invalid('Each route target must be host:port.');
  const parsed = parseTarget(value);
  if (!parsed) invalid('Each route target must be host:port with a port from 1 to 65535.');
  // The protocol parser accepts unbracketed IPv6; require conventional, unambiguous addresses.
  if ((parsed.host.includes(':') || value.startsWith('[')) &&
      (!value.startsWith('[') || isIP(parsed.host) !== 6)) {
    invalid('IPv6 route addresses must use [address]:port.');
  }
  return value;
}

export function parseConfig(source) {
  if (Buffer.byteLength(source, 'utf8') > MAX_CONFIG_BYTES) invalid('Configuration exceeds 64 KiB.');
  let raw;
  try {
    const document = parseDocument(source, { schema: 'core', uniqueKeys: true, strict: true, prettyErrors: false });
    if (document.errors.length || document.warnings.length) throw new Error('Invalid document');
    raw = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new PublishError('invalid_yaml', 'Expected a single strict YAML document without duplicate keys or aliases.');
  }
  const root = record(raw, ['version', 'profile', 'provider', 'routes'], 'Configuration');
  if (root.version !== 1) invalid('version must be 1.');
  if (typeof root.profile !== 'string' || !isValidProfile(root.profile)) {
    invalid('profile must be a lowercase DNS label.');
  }
  const provider = record(root.provider, ['type', 'api'], 'provider');
  if (provider.type !== 'opentunnel') invalid('provider.type must be opentunnel.');
  const api = normalizeProviderApi(Object.hasOwn(provider, 'api') ? provider.api : undefined);
  const mapping = record(root.routes, null, 'routes');
  const entries = Object.entries(mapping);
  if (!entries.length || entries.length > MAX_ROUTES) invalid('routes must contain 1 to 128 entries.');
  const routes = Object.fromEntries(entries.map(([name, value]) => {
    if (!isValidRouteName(name)) invalid('Route names must be lowercase DNS labels or @.');
    const route = record(value, ['target', 'proxyProtocol'], `Route ${name}`);
    const target = routeTarget(route.target);
    if (!['v2', 'none'].includes(route.proxyProtocol)) {
      invalid(`Route ${name} requires proxyProtocol: v2 or none.`);
    }
    return [name, { target, proxyProtocol: route.proxyProtocol }];
  }));
  return { version: 1, profile: root.profile, provider: { type: 'opentunnel', api }, routes };
}

export async function readConfig(path) {
  let source;
  try { source = await readFile(path, 'utf8'); } catch {
    throw new PublishError('invalid_config', 'Configuration file could not be read.');
  }
  return parseConfig(source);
}

export function sdkRoutes(config) {
  return Object.fromEntries(Object.entries(config.routes).map(([name, route]) => [
    name, route.proxyProtocol === 'v2' ? { target: route.target, proxyProtocol: 'v2' } : route.target,
  ]));
}
