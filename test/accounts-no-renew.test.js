import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnvWithoutProxy } from '../test-helpers/env.js';

// `teamclaude accounts` never renews a token (R2): a renewal rotates the refresh
// token, and a running server holding the same one would be left with a dead
// copy. `accounts --refresh` is the offline maintenance that does. The token
// endpoint is answered in the child (test-helpers/token-endpoint.js), which
// says on stderr whenever a renewal was spent.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const tokenEndpointPreload = new URL('../test-helpers/token-endpoint.js', import.meta.url).href;
const RENEWED = /token-endpoint stub: answered refresh_token/;

async function runAccounts(t, cliArgs) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-accounts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const config = {
    proxy: { port: 1, apiKey: 'tc-test' }, // nothing listens on 1: the reload notice is a no-op
    upstreamProxy: false,
    accounts: [{ id: 'a-id', name: 'a@example.com', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: 1 }],
  };
  const before = JSON.stringify(config);
  await writeFile(configPath, before);
  const child = spawn(process.execPath, ['--import', tokenEndpointPreload, cliPath, 'accounts', ...cliArgs], {
    env: childEnvWithoutProxy({
      TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
      TEAMCLAUDE_TEST_TOKEN_RESPONSE: JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 }),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
    signal: t.signal,
  });
  child.on('error', () => {});
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  const code = await new Promise(resolve => child.on('close', resolve));
  return { code, stdout, stderr, before, after: await readFile(configPath, 'utf8') };
}

test('accounts lists an expired token without renewing it or touching the config', async (t) => {
  const res = await runAccounts(t, []);
  assert.equal(res.code, 0, res.stderr);
  assert.doesNotMatch(res.stderr, RENEWED, 'no renewal was spent');
  assert.match(res.stdout, /a@example\.com \(token expired — the server renews it on next use\)/);
  assert.equal(res.after, res.before, 'the file is as it was');
});

test('accounts --refresh renews it and saves the new pair', async (t) => {
  const res = await runAccounts(t, ['--refresh']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stderr, RENEWED);
  const row = JSON.parse(res.after).accounts[0];
  assert.equal(row.refreshToken, 'rt-new');
  assert.equal(row.accessToken, 'at-new');
});

test('the help text calls --refresh offline maintenance', async (t) => {
  const child = spawn(process.execPath, [cliPath, 'help'], { env: childEnvWithoutProxy({ TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' }), stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal });
  child.on('error', () => {});
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', c => { out += c; });
  await new Promise(resolve => child.on('close', resolve));
  assert.match(out.replace(/\s+/g, ' '), /--refresh renews ones about to expire and saves them: offline maintenance, stop the server first; running it beside a live server can race its renewals/);
});
