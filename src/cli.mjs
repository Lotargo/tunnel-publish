#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readConfig } from './config.mjs';
import packageInfo from '../package.json' with { type: 'json' };
import { readControl, isReady } from './status.mjs';
import { PublishError, safeError } from './errors.mjs';

const { version } = packageInfo;
const help = `Tunnel Publish ${version}

Usage:
  tunnel-publish validate --config FILE
  tunnel-publish run --config FILE
  tunnel-publish status [--json]
  tunnel-publish health --ready
  tunnel-publish revoke --config FILE
  tunnel-publish --version

Use a dedicated named state volume per project. Stop the publisher before revocation.
`;

function argumentsFor(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, strict: true, allowPositionals: true, options: {
      config: { type: 'string' }, json: { type: 'boolean' }, ready: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    }});
  } catch { throw new PublishError('invalid_config', 'Invalid CLI arguments. Use --help.'); }
  const [command, ...rest] = parsed.positionals;
  const { values } = parsed;
  if (values.help || command === 'help' || (!command && !values.version)) return { command: 'help' };
  if (values.version && !command) return { command: 'version' };
  if (rest.length || values.version) throw new PublishError('invalid_config', 'Unexpected CLI arguments.');
  const permitted = {
    validate: ['config'], run: ['config'], revoke: ['config'], status: ['json'], health: ['ready'],
  }[command];
  if (!permitted || Object.keys(values).some(key => !permitted.includes(key))) {
    throw new PublishError('invalid_config', 'Invalid command or command options. Use --help.');
  }
  if (permitted.includes('config') && !values.config) throw new PublishError('invalid_config', '--config FILE is required.');
  if (command === 'health' && !values.ready) throw new PublishError('invalid_config', 'Use health --ready.');
  return { command, ...values };
}

async function locked(command, config) {
  if (process.platform !== 'linux') throw new PublishError('invalid_config', 'run and revoke require the Linux container and flock.');
  const directory = process.env.TUNNEL_PUBLISH_STATE_DIR || '/state';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  process.umask(0o077);
  const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
  const child = spawn('flock', ['-n', '-E', '75', '-F', join(directory, '.lock'), process.execPath, worker, command, config], { stdio: 'inherit' });
  const stop = signal => { if (child.pid && child.exitCode === null) child.kill(signal); };
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    const outcome = await new Promise((resolve, reject) => {
      child.once('error', () => reject(new PublishError('state_write_failed', 'Unable to start flock.')));
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 143)));
    });
    if (outcome === 75) console.error('Volume is already owned by an active publication. Stop it before running or revoking.');
    return outcome;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

async function main(argv) {
  const args = argumentsFor(argv);
  switch (args.command) {
    case 'help': console.log(help); return 0;
    case 'version': console.log(version); return 0;
    case 'validate': {
      const config = await readConfig(args.config);
      console.log(`Valid configuration: ${config.profile}, ${Object.keys(config.routes).length} route(s).`);
      return 0;
    }
    case 'run':
    case 'revoke':
      await readConfig(args.config);
      return locked(args.command, args.config);
    case 'status':
    case 'health': {
      const snapshot = await readControl(process.env.TUNNEL_PUBLISH_RUN_DIR || '/run/tunnel-publish');
      if (args.command === 'health') return isReady(snapshot) ? 0 : 1;
      if (args.json) console.log(JSON.stringify(snapshot));
      else {
        console.log(`${snapshot.profile}: ${snapshot.state} (${snapshot.identityPhase})`);
        for (const [name, route] of Object.entries(snapshot.routes)) {
          console.log(`  ${name}: ${snapshot.urls[name] ?? 'pending'} -> ${route.target} [${route.proxyProtocol}]`);
        }
        console.log(`Connections: ${snapshot.connections}; certificate expiry: ${snapshot.certificateExpiry ?? 'pending'}`);
        if (snapshot.errorCode) console.log(`Error: ${snapshot.errorCode}`);
      }
      return 0;
    }
  }
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
  console.error(safeError(error));
  process.exitCode = ['invalid_config', 'invalid_yaml'].includes(error?.code) ? 2 : 1;
});
