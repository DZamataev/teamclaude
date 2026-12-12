import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnvWithoutProxy } from '../test-helpers/env.js';

// `teamclaude import` of a credential the pool already holds (R2): renewing it
// would rotate the refresh token the running server holds and kill that copy.
// So when the config, read at the time of the check, holds the same refresh or
// access token, nothing is renewed or written, and the command says where it is.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const tokenEndpointPreload = new URL('../test-helpers/token-endpoint.js', import.meta.url).href;
const RENEWED = /token-endpoint stub: answered refresh_token/;
const pooled = { id: 'p-id', name: 'work@example.com', type: 'oauth', accessToken: 'at-pool', refreshToken: 'rt-pool', expiresAt: Date.now() + 3_600_000 };

async function runImport(t, creds) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-import-pooled-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const before = JSON.stringify({ proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [pooled] });
  await writeFile(configPath, before);
  const child = spawn(process.execPath, ['--import', tokenEndpointPreload, cliPath, 'import', '--json', JSON.stringify(creds)], {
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

for (const [label, creds] of [
  ['the same refresh token (an expired access token that would otherwise be renewed)', { accessToken: 'at-stale', refreshToken: 'rt-pool', expiresAt: 1 }],
  ['the same access token', { accessToken: 'at-pool', refreshToken: 'rt-other', expiresAt: 1 }],
]) {
  test(`an import of ${label} is neither renewed nor written`, async (t) => {
    const res = await runImport(t, creds);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /already in the pool as "work@example\.com"/);
    assert.doesNotMatch(res.stderr, RENEWED);
    assert.equal(res.after, res.before);
  });
}

test('an import of a credential the pool does not hold still goes on to renew it', async (t) => {
  const res = await runImport(t, { accessToken: 'at-x', refreshToken: 'rt-x', expiresAt: 1 });
  assert.doesNotMatch(res.stdout, /already in the pool/);
  assert.match(res.stderr, RENEWED, 'the check is about the pooled credential only');
});
