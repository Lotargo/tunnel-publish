import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const run = args => spawnSync(process.execPath, ['src/cli.mjs', ...args], { encoding: 'utf8', timeout: 10000 });

test('CLI validation and usage are locally available', () => {
  assert.equal(run(['validate', '--config', 'examples/nginx/publish.yaml']).status, 0);
  assert.match(run(['--version']).stdout, /^0\.1\.0/);
  assert.equal(run(['run']).status, 2);
  assert.equal(run(['validate', '--config', 'nonexistent.yaml']).status, 2);
  assert.equal(run(['health']).status, 2);
});
