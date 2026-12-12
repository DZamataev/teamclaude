import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawnServer } from '../test-helpers/spawn-server.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function writeConfig({ port = 3, apiKey = 'shared-secret', clientKeys = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-client-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({
    proxy: { port, apiKey, clientKeys },
    upstream: 'https://api.anthropic.com',
    upstreamProxy: false,
    accounts: [],
  }), { mode: 0o644 });
  return path;
}

// A CLI that never exits must fail the test rather than hang it, but the
// deadline has to cover the work the process legitimately does — including
// waiting its turn behind the other updaters in the concurrency test below.
// That queue takes one config write per process, and on a small single-core
// host each turn is slow enough that a ten-second cap killed processes that
// were working correctly.
const CLI_TIMEOUT_MS = 120_000;

function runCli(configPath, cliArgs) {
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  // A spawned child inherits the shell's proxy variables; they must not turn a
  // localhost reload or status read into a tunnel (test/README.md).
  for (const key of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(key)) delete env[key];
  const child = spawn(process.execPath, [cliPath, ...cliArgs], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, CLI_TIMEOUT_MS);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function readProxy(configPath) {
  return JSON.parse(await readFile(configPath, 'utf8')).proxy;
}

function printedKey(stdout) {
  return /Key \(shown once\): (tc-[A-Za-z0-9_-]{43})\b/.exec(stdout)?.[1];
}

async function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function withStatus(body, fn) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  const port = await listen(server);
  try {
    return await fn(port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('client add writes the exact entry, defaults to inference, and prints the key once', async () => {
  const configPath = await writeConfig();
  const res = await runCli(configPath, ['client', 'add', 'mbp']);

  assert.equal(res.code, 0, res.stderr);
  const printed = printedKey(res.stdout);
  assert.ok(printed, `generated key not printed:\n${res.stdout}`);
  const proxy = await readProxy(configPath);
  assert.equal(proxy.clientKeys.length, 1);
  const entry = proxy.clientKeys[0];
  assert.deepEqual(Object.keys(entry), ['name', 'key', 'scope', 'createdAt']);
  assert.equal(entry.name, 'mbp');
  assert.equal(entry.key, printed);
  assert.equal(entry.scope, 'inference');
  assert.ok(!Number.isNaN(Date.parse(entry.createdAt)));
  assert.equal(new Date(entry.createdAt).toISOString(), entry.createdAt, 'ISO-8601 UTC');
  assert.equal(proxy.apiKey, 'shared-secret');
  assert.doesNotMatch(res.stdout + res.stderr, /Key: /, 'the old bare Key: line is gone');
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
});

test('client add stores explicit scope, weeklyUsd and note', async () => {
  const configPath = await writeConfig();
  const res = await runCli(configPath, [
    'client', 'add', ' ops ', '--scope', 'full', '--weekly-usd', '25.50', '--note', 'build box',
  ]);
  assert.equal(res.code, 0, res.stderr);
  const [entry] = (await readProxy(configPath)).clientKeys;
  assert.equal(entry.name, 'ops');
  assert.equal(entry.scope, 'full');
  assert.equal(entry.weeklyUsd, 25.5);
  assert.equal(entry.note, 'build box');
});

test('client add refuses a duplicate normalized name without rewriting the config', async () => {
  const configPath = await writeConfig({ clientKeys: [{ name: 'mbp', key: 'existing-client-secret' }] });
  const before = await readFile(configPath, 'utf8');
  const res = await runCli(configPath, ['client', 'add', ' mbp ']);

  assert.equal(res.code, 2);
  assert.match(res.stderr, /already exists/i);
  assert.doesNotMatch(res.stdout + res.stderr, /existing-client-secret/);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('client add refuses invalid names, scopes, limits and notes with exit 2', async () => {
  const configPath = await writeConfig();
  const before = await readFile(configPath, 'utf8');
  const cases = [
    { argv: ['client', 'add', '   '], pattern: /valid client name/i },
    { argv: ['client', 'add', 'bad\nname'], pattern: /valid client name/i },
    { argv: ['client', 'add', 'a', '--scope', 'bogus'], pattern: /--scope takes full or inference/ },
    { argv: ['client', 'add', 'a', '--weekly-usd', '0'], pattern: /--weekly-usd/ },
    { argv: ['client', 'add', 'a', '--weekly-usd', '0.001'], pattern: /--weekly-usd/ },
    { argv: ['client', 'add', 'a', '--weekly-usd', '9000000000.01'], pattern: /--weekly-usd/ },
    { argv: ['client', 'add', 'a', '--weekly-usd', 'abc'], pattern: /--weekly-usd/ },
    { argv: ['client', 'add', 'a', '--weekly-usd', '1e3'], pattern: /--weekly-usd/ },
    { argv: ['client', 'add', 'a', '--note', 'x'.repeat(121)], pattern: /--note/ },
    { argv: ['client', 'add', 'a', '--note', 'bell\u0007'], pattern: /--note/ },
    { argv: ['client', 'add', 'a', '--bogus'], pattern: /Unknown option --bogus/ },
    { argv: ['client', 'add', 'a', 'extra'], pattern: /Usage: teamclaude client/ },
  ];
  for (const { argv, pattern } of cases) {
    const res = await runCli(configPath, argv);
    assert.equal(res.code, 2, `${argv.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, pattern, argv.join(' '));
  }
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('client list prints the documented columns and masks keys', async () => {
  const secret = 'tc-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef';
  const configPath = await writeConfig({ clientKeys: [
    { name: 'shared_api_key', key: 'shared-secret' },
    { name: 'mbp', key: secret, scope: 'full', weeklyUsd: 5, createdAt: '2026-01-02T03:04:05.000Z' },
  ] });

  const listed = await runCli(configPath, ['client', 'list']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /NAME\s+KEY\s+SCOPE\s+WEEKLY_USD\s+SPENT_THIS_WEEK\s+LAST_USED\s+CREATED/);
  assert.match(listed.stdout, /shared_api_key/);
  assert.match(listed.stdout, /\(shared apiKey\)/, 'the shared credential is marked');
  assert.equal((listed.stdout.match(/\(shared apiKey\)/g) || []).length, 1, 'only the matching entry');
  assert.match(listed.stdout, /full/, 'an entry without a scope reads full');
  assert.match(listed.stdout, /mbp/);
  assert.match(listed.stdout, /tc-01…cdef/);
  assert.doesNotMatch(listed.stdout, new RegExp(secret));
  assert.match(listed.stdout, /\$5\.00/);
  assert.match(listed.stdout, /2026-01-02T03:04:05\.000Z/);
  assert.match(listed.stdout, /Spend resets at server restart unless proxy\.usageHistory is on\./);
});

test('client list --show-keys is removed and says how to rotate', async () => {
  const configPath = await writeConfig({ clientKeys: [{ name: 'mbp', key: 'tc-long-enough-secret' }] });
  const res = await runCli(configPath, ['client', 'list', '--show-keys']);

  assert.equal(res.code, 2);
  assert.match(res.stderr, /Keys are shown once; use: teamclaude client rotate <name>/);
  assert.doesNotMatch(res.stdout + res.stderr, /tc-long-enough-secret/);
});

test('client list safely shows and remove revokes a legacy control-character name', async () => {
  const name = 'legacy\nname';
  const configPath = await writeConfig({ clientKeys: [{ name, key: 'legacy-secret' }] });

  const listed = await runCli(configPath, ['client', 'list']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /legacy name/);
  assert.doesNotMatch(listed.stdout, /legacy\nname/);

  const removed = await runCli(configPath, ['client', 'remove', name]);
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual((await readProxy(configPath)).clientKeys, []);
  assert.doesNotMatch(removed.stdout + removed.stderr, /legacy\nname/);
});

test('client list --json reports spend and last use from a reachable server', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'agent', key: 'tc-agent-key-long-enough', scope: 'inference', weeklyUsd: 5, note: 'nightly' },
    { name: 'plain', key: 'tc-plain-key-long-enough' },
  ] });
  await withStatus({
    clientLimits: [{ name: 'agent', weeklyUsd: 5, spentUsd: 1.23, remainingUsd: 3.77, resetsAt: '2026-12-14T00:00:00.000Z' }],
    clients: { agent: { lastUsed: '2026-12-12T09:00:00.000Z' } },
  }, async port => {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.proxy.port = port;
    await writeFile(configPath, JSON.stringify(config));
    const res = await runCli(configPath, ['client', 'list', '--json']);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), [
      {
        name: 'agent',
        keyMasked: 'tc-ag…ough',
        scope: 'inference',
        weeklyUsd: 5,
        spentUsd: 1.23,
        lastUsed: '2026-12-12T09:00:00.000Z',
        createdAt: null,
        note: 'nightly',
        sharedApiKey: false,
        limitRefused: false,
      },
      {
        name: 'plain',
        keyMasked: 'tc-pl…ough',
        scope: 'full',
        weeklyUsd: null,
        spentUsd: null,
        lastUsed: null,
        createdAt: null,
        note: null,
        sharedApiKey: false,
        limitRefused: false,
      },
    ]);
  });
});

test('client list with no server shows ? for unknown values and — for no limit', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'agent', key: 'tc-agent-key-long-enough', scope: 'inference', weeklyUsd: 5 },
    { name: 'plain', key: 'tc-plain-key-long-enough' },
  ] });
  const table = await runCli(configPath, ['client', 'list']);
  assert.equal(table.code, 0, table.stderr);
  assert.match(table.stdout, /agent\s+tc-ag…ough\s+inference\s+\$5\.00\s+\?\s+\?/);
  assert.match(table.stdout, /plain\s+tc-pl…ough\s+full\s+—\s+—\s+\?/);

  const json = await runCli(configPath, ['client', 'list', '--json']);
  assert.equal(json.code, 0, json.stderr);
  const rows = JSON.parse(json.stdout);
  assert.equal(rows[0].spentUsd, null);
  assert.equal(rows[0].lastUsed, null);
  assert.equal(rows[1].spentUsd, null);
});

test('client list reads status keylessly when no full-scope credential exists', async t => {
  // The reload path falls back to a keyless loopback request, and status does
  // the same: an install with only inference keys still shows its spend rather
  // than turning every value into "unknown".
  const server = await spawnServer({
    config: () => ({
      proxy: { clientKeys: [{ name: 'agent', key: 'tc-inference-key-long-enough', scope: 'inference', weeklyUsd: 5 }] },
      upstream: 'http://127.0.0.1:9',
      upstreamProxy: false,
      accounts: [{ name: 'api', type: 'apikey', apiKey: 'k1' }],
    }),
    signal: t.signal,
  });
  t.after(() => server.stop());

  const res = await runCli(server.configPath, ['client', 'list', '--json']);
  assert.equal(res.code, 0, res.stderr);
  const [row] = JSON.parse(res.stdout);
  assert.equal(row.weeklyUsd, 5);
  assert.equal(row.spentUsd, 0, 'a keyless loopback status read answered');
  assert.equal(row.lastUsed, null, 'reachable but never used');
});

test('client list shows refused for a server-invalid limit and marks a shared key', async () => {
  const configPath = await writeConfig({
    apiKey: 'shared-secret',
    clientKeys: [
      { name: 'shared_api_key', key: 'shared-secret', weeklyUsd: 0.001 },
      { name: 'bad', key: 'tc-bad-key-long-enough', weeklyUsd: 0.001 },
    ],
  });
  await withStatus({
    clientLimits: [
      { name: 'shared_api_key', invalid: true },
      { name: 'bad', invalid: true },
    ],
    clients: {},
  }, async port => {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    config.proxy.port = port;
    await writeFile(configPath, JSON.stringify(config));

    const table = await runCli(configPath, ['client', 'list']);
    assert.equal(table.code, 0, table.stderr);
    assert.equal((table.stdout.match(/refused/g) || []).length, 2, 'both limits are refused');
    assert.equal((table.stdout.match(/\(shared apiKey\)/g) || []).length, 1);

    const json = await runCli(configPath, ['client', 'list', '--json']);
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).map(row => [
      row.name, row.weeklyUsd, row.spentUsd, row.limitRefused, row.sharedApiKey,
    ]), [
      ['shared_api_key', null, null, true, true],
      ['bad', null, null, true, false],
    ]);
  });
});

test('client rotate replaces the key, keeps every other field and reloads a running server', async t => {
  const server = await spawnServer({
    config: () => ({
      proxy: { apiKey: 'shared-secret' },
      upstream: 'http://127.0.0.1:9',
      upstreamProxy: false,
      accounts: [{ name: 'api', type: 'apikey', apiKey: 'k1' }],
    }),
    signal: t.signal,
  });
  t.after(() => server.stop());

  const added = await runCli(server.configPath, ['client', 'add', 'agent', '--scope', 'full', '--note', 'ops']);
  assert.equal(added.code, 0, added.stderr);
  const oldKey = printedKey(added.stdout);
  assert.ok(oldKey);
  const before = (await readProxy(server.configPath)).clientKeys[0];
  assert.equal(before.key, oldKey);
  const oldRes = await fetch(`http://127.0.0.1:${server.port}/teamclaude/status`, { headers: { 'x-api-key': oldKey, 'x-forwarded-for': '203.0.113.7' } });
  assert.equal(oldRes.status, 200);
  await oldRes.arrayBuffer();

  const rotated = await runCli(server.configPath, ['client', 'rotate', 'agent']);
  assert.equal(rotated.code, 0, rotated.stderr);
  const newKey = printedKey(rotated.stdout);
  assert.ok(newKey);
  const after = (await readProxy(server.configPath)).clientKeys[0];
  assert.equal(after.name, 'agent');
  assert.equal(after.key, newKey);
  assert.equal(after.scope, 'full');
  assert.equal(after.note, 'ops');
  assert.equal(after.createdAt, before.createdAt);
  assert.ok(!Number.isNaN(Date.parse(after.rotatedAt)));

  const rejected = await fetch(`http://127.0.0.1:${server.port}/teamclaude/status`, { headers: { 'x-api-key': oldKey, 'x-forwarded-for': '203.0.113.7' } });
  assert.equal(rejected.status, 401);
  await rejected.arrayBuffer();
  const accepted = await fetch(`http://127.0.0.1:${server.port}/teamclaude/status`, { headers: { 'x-api-key': newKey, 'x-forwarded-for': '203.0.113.7' } });
  assert.equal(accepted.status, 200);
  await accepted.arrayBuffer();
});

test('client rotate and set need exactly one entry and never touch the config otherwise', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'dup', key: 'dup-1' },
    { name: ' dup ', key: 'dup-2' },
    { name: 'only', key: 'only-key' },
  ] });
  const before = await readFile(configPath, 'utf8');
  for (const argv of [
    ['client', 'rotate', 'missing'],
    ['client', 'rotate', 'dup'],
    ['client', 'set', 'missing', '--scope', 'full'],
    ['client', 'set', 'dup', '--scope', 'full'],
  ]) {
    const res = await runCli(configPath, argv);
    assert.equal(res.code, 2, `${argv.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /Unknown client|ambiguous/);
  }
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('client rotate refuses a key shared with proxy.apiKey or another entry', async () => {
  for (const clientKeys of [
    [{ name: 'shared', key: 'shared-secret' }, { name: 'other', key: 'other-key' }],
    [{ name: 'laptop', key: 'same-key' }, { name: 'desktop', key: 'same-key' }],
  ]) {
    const configPath = await writeConfig({ clientKeys });
    const before = await readFile(configPath, 'utf8');
    const res = await runCli(configPath, ['client', 'rotate', clientKeys[0].name]);
    assert.equal(res.code, 2, res.stderr);
    assert.match(res.stderr, /would (?:remain valid|leave that shared key valid)/);
    assert.equal(await readFile(configPath, 'utf8'), before);
  }
});

test('client set --no-limit and --no-note remove those fields in place', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'agent', key: 'agent-key', scope: 'full', weeklyUsd: 5, note: 'old', createdAt: '2026-01-01T00:00:00.000Z' },
  ] });
  const res = await runCli(configPath, ['client', 'set', 'agent', '--no-limit', '--no-note', '--scope', 'inference']);

  assert.equal(res.code, 0, res.stderr);
  const [entry] = (await readProxy(configPath)).clientKeys;
  assert.deepEqual(entry, {
    name: 'agent',
    key: 'agent-key',
    scope: 'inference',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
});

test('client set replaces the limit and note and rejects conflicting flags', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'agent', key: 'agent-key', weeklyUsd: 5, note: 'old' },
  ] });
  const set = await runCli(configPath, ['client', 'set', 'agent', '--weekly-usd', '12.75', '--note', 'new']);
  assert.equal(set.code, 0, set.stderr);
  const [entry] = (await readProxy(configPath)).clientKeys;
  assert.equal(entry.weeklyUsd, 12.75);
  assert.equal(entry.note, 'new');

  const before = await readFile(configPath, 'utf8');
  for (const argv of [
    ['client', 'set', 'agent'],
    ['client', 'set', 'agent', '--weekly-usd', '1', '--no-limit'],
    ['client', 'set', 'agent', '--note', 'x', '--no-note'],
  ]) {
    const res = await runCli(configPath, argv);
    assert.equal(res.code, 2, `${argv.join(' ')}: ${res.stderr}`);
  }
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('client remove revokes every key for the exact normalized name', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'mbp', key: 'mbp-1' },
    { name: 'other', key: 'other-key' },
    { name: ' mbp ', key: 'mbp-2' },
  ] });
  const res = await runCli(configPath, ['client', 'remove', 'mbp']);

  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Removed 2 keys? for client "mbp"/);
  assert.deepEqual((await readProxy(configPath)).clientKeys, [{ name: 'other', key: 'other-key' }]);
});

test('client remove refuses a key that is still accepted as proxy.apiKey', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'shared_api_key', key: 'shared-secret' },
    { name: 'mbp', key: 'mbp-key' },
  ] });
  const before = await readFile(configPath, 'utf8');
  const res = await runCli(configPath, ['client', 'remove', 'shared_api_key']);

  assert.equal(res.code, 2);
  assert.match(res.stderr, /proxy\.apiKey/);
  assert.match(res.stderr, /would remain valid/i);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

// The same lie one step further out: two clients issued the same key (a copied
// credential, or two machines an operator set up alike). Removing one leaves
// the key working under the other name, so "Removed 1 key" would tell an
// operator a credential is withdrawn while it still authenticates.
test('client remove refuses a key another client still holds', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'laptop', key: 'shared-between-two' },
    { name: 'desktop', key: 'shared-between-two' },
    { name: 'other', key: 'its-own-key' },
  ] });
  const before = await readFile(configPath, 'utf8');
  const res = await runCli(configPath, ['client', 'remove', 'laptop']);

  assert.equal(res.code, 2);
  assert.match(res.stderr, /shares its key with "desktop"/);
  assert.match(res.stderr, /would remain valid/i);
  assert.equal(await readFile(configPath, 'utf8'), before, 'the config is untouched');
});

// The ordinary case must keep working: a client with its own key is removed
// even while other clients exist.
test('client remove refuses to leave the proxy with no credential at all', async () => {
  const configPath = await writeConfig({ apiKey: null, clientKeys: [{ name: 'only', key: 'only-key' }] });
  const before = await readFile(configPath, 'utf8');
  const res = await runCli(configPath, ['client', 'remove', 'only']);

  assert.equal(res.code, 2);
  assert.match(res.stderr, /proxy\.apiKey is unset/);
  assert.match(res.stderr, /accept every caller without a key/);
  assert.match(res.stderr, /Set proxy\.apiKey first, or add another client key/);
  assert.equal(await readFile(configPath, 'utf8'), before, 'the config is untouched');

  // A malformed survivor is not a usable key, so it does not keep the gate closed.
  const malformed = await writeConfig({ apiKey: null, clientKeys: [
    { name: 'only', key: 'only-key' },
    { name: 'broken', key: '' },
  ] });
  const beforeMalformed = await readFile(malformed, 'utf8');
  const refused = await runCli(malformed, ['client', 'remove', 'only']);
  assert.equal(refused.code, 2, refused.stderr);
  assert.equal(await readFile(malformed, 'utf8'), beforeMalformed);
});

test('client remove allows the last key when a shared apiKey or another usable key remains', async () => {
  const withShared = await writeConfig({ clientKeys: [{ name: 'only', key: 'only-key' }] });
  const shared = await runCli(withShared, ['client', 'remove', 'only']);
  assert.equal(shared.code, 0, shared.stderr);
  assert.deepEqual((await readProxy(withShared)).clientKeys, []);

  const withPeer = await writeConfig({ apiKey: null, clientKeys: [
    { name: 'a', key: 'a-key' },
    { name: 'b', key: 'b-key' },
  ] });
  const peer = await runCli(withPeer, ['client', 'remove', 'a']);
  assert.equal(peer.code, 0, peer.stderr);
  assert.deepEqual((await readProxy(withPeer)).clientKeys, [{ name: 'b', key: 'b-key' }]);
});

test('client remove still revokes a key no one else holds', async () => {
  const configPath = await writeConfig({ clientKeys: [
    { name: 'laptop', key: 'laptop-only' },
    { name: 'desktop', key: 'desktop-only' },
  ] });
  const res = await runCli(configPath, ['client', 'remove', 'laptop']);

  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual((await readProxy(configPath)).clientKeys, [{ name: 'desktop', key: 'desktop-only' }]);
});

// Entries carry upstream's per-key fields (scope, weeklyUsd, and whatever
// comes next); a mutation of one client must leave every other entry whole.
test('client add and remove keep the other entries\' scope and weeklyUsd', async () => {
  const scoped = { name: 'agent', key: 'agent-key', scope: 'inference', weeklyUsd: 25, note: 'kept verbatim' };
  const capped = { name: 'ci', key: 'ci-key', weeklyUsd: 5, note: 'kept verbatim' };
  const configPath = await writeConfig({ clientKeys: [scoped, capped, { name: 'old', key: 'old-key' }] });

  const added = await runCli(configPath, ['client', 'add', 'mbp']);
  assert.equal(added.code, 0, added.stderr);
  const afterAdd = (await readProxy(configPath)).clientKeys;
  assert.deepEqual(afterAdd.slice(0, 3), [scoped, capped, { name: 'old', key: 'old-key' }]);
  assert.equal(afterAdd[3].name, 'mbp');

  const removed = await runCli(configPath, ['client', 'remove', 'old']);
  assert.equal(removed.code, 0, removed.stderr);
  assert.deepEqual((await readProxy(configPath)).clientKeys, [scoped, capped, afterAdd[3]]);
});

// An inference-scoped key is refused every /teamclaude/* route, reload
// included, so without a shared key the reload must present a full-scope one.
test('client add reloads with a full-scope client key, never an inference-scoped one', async t => {
  let seenKey = null;
  const server = http.createServer((req, res) => {
    seenKey = req.headers['x-api-key'];
    res.writeHead(seenKey === 'full-key' ? 200 : 403, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const configPath = await writeConfig({
    port: server.address().port,
    apiKey: null,
    clientKeys: [
      { name: 'agent', key: 'agent-key', scope: 'inference' },
      { name: 'typo', key: 'typo-key', scope: 'ful' },
      { name: 'ops', key: 'full-key', scope: 'full' },
    ],
  });

  const res = await runCli(configPath, ['client', 'add', 'new-client']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(seenKey, 'full-key');
});

test('client add reloads a running server with the shared proxy key', async t => {
  let seen = null;
  const server = http.createServer((req, res) => {
    seen = { method: req.method, url: req.url, key: req.headers['x-api-key'] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const configPath = await writeConfig({ port: server.address().port });

  const res = await runCli(configPath, ['client', 'add', 'mob']);
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(seen, { method: 'POST', url: '/teamclaude/reload', key: 'shared-secret' });
  assert.match(res.stdout, /Reloaded running server/);
});

test('client add authenticates reload with an existing client key when there is no shared key', async t => {
  let seenKey = null;
  const server = http.createServer((req, res) => {
    seenKey = req.headers['x-api-key'];
    if (seenKey !== 'existing-key') {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const configPath = await writeConfig({
    port: server.address().port,
    apiKey: null,
    clientKeys: [{ name: 'existing', key: 'existing-key' }],
  });

  const res = await runCli(configPath, ['client', 'add', 'new-client']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(seenKey, 'existing-key');
});

// The server resolves a presented key clientKeys-first, first match wins, so a
// value an inference entry shares — with proxy.apiKey, or with a later full
// entry — authenticates as inference and is refused /teamclaude/reload.
for (const [label, apiKey, clientKeys] of [
  ['shared with proxy.apiKey', 'dup-key', [
    { name: 'agent', key: 'dup-key', scope: 'inference' },
    { name: 'ops', key: 'full-key' },
  ]],
  ['shared by an earlier inference entry and a later full one', null, [
    { name: 'agent', key: 'dup-key', scope: 'inference' },
    { name: 'ops-old', key: 'dup-key', scope: 'full' },
    { name: 'ops', key: 'full-key' },
  ]],
]) {
  test(`client add reloads with a key the server reads as full scope (a value ${label})`, async t => {
    let seenKey = null;
    const server = http.createServer((req, res) => {
      seenKey = req.headers['x-api-key'];
      res.writeHead(seenKey === 'full-key' ? 200 : 403, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const configPath = await writeConfig({ port: server.address().port, apiKey, clientKeys });

    const res = await runCli(configPath, ['client', 'add', 'new-client']);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(seenKey, 'full-key');
  });
}

// Only a 401/403 is about the missing key; a server error is reported as itself.
test('a failed keyless reload that is not a refusal is not blamed on the key', async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'reload crashed' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const configPath = await writeConfig({
    port: server.address().port,
    apiKey: null,
    clientKeys: [{ name: 'agent', key: 'agent-key', scope: 'inference' }],
  });

  const res = await runCli(configPath, ['client', 'add', 'new-client']);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /not reloaded: reload crashed/);
  assert.match(res.stderr, /old keys and settings/);
  assert.doesNotMatch(res.stderr, /control plane/);
});

test('client add says so plainly when no configured key may reload the server', async t => {
  let seenKey = null;
  const server = http.createServer((req, res) => {
    seenKey = req.headers['x-api-key'];
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid proxy API key' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const configPath = await writeConfig({
    port: server.address().port,
    apiKey: 'dup-key',
    clientKeys: [{ name: 'agent', key: 'dup-key', scope: 'inference' }],
  });

  const res = await runCli(configPath, ['client', 'add', 'new-client']);
  assert.equal(res.code, 1);
  assert.equal(seenKey, '', 'no inference key is presented to the control plane');
  assert.match(res.stderr, /saved, but the running server was not reloaded: the server refused a keyless reload \(Invalid proxy API key\): no configured key may reach the control plane/);
  assert.equal((await readProxy(configPath)).clientKeys.length, 2, 'the mutation itself landed');
});

test('client mutation reports a running server reload failure', async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'reload rejected' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const configPath = await writeConfig({ port: server.address().port });

  const res = await runCli(configPath, ['client', 'add', 'mob']);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /reload rejected|HTTP 500/i);
  assert.match(res.stderr, /saved/i);
});

test('a failed rotate says the old key stays accepted', async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'reload rejected' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const configPath = await writeConfig({
    port: server.address().port,
    clientKeys: [{ name: 'agent', key: 'old-key' }],
  });

  const res = await runCli(configPath, ['client', 'rotate', 'agent']);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /saved/i);
  assert.match(res.stderr, /old key stays accepted until then/);
});

test('concurrent client adds preserve every successful mutation', async () => {
  const configPath = await writeConfig();
  // Enough writers to contend for the lock several times over, few enough to
  // fit on the machine under test. Each one is a whole Node process (~70MB),
  // so twelve at once plus the test runner exceeds a 1GB host with no swap:
  // they then crawl against each other and the harness kills them at its
  // deadline, which reads as "the CLI hung" rather than "the box ran out".
  // Four still proves the property — a queue that must be waited out — and
  // leaves the same evidence in a fraction of the footprint.
  const names = Array.from({ length: 4 }, (_, i) => `client-${i}`);
  const results = await Promise.all(names.map(name => runCli(configPath, ['client', 'add', name])));

  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const entries = (await readProxy(configPath)).clientKeys;
  assert.deepEqual(new Set(entries.map(entry => entry.name)), new Set(names));
});

test('client command rejects unknown forms with usage', async () => {
  const configPath = await writeConfig();
  for (const argv of [
    ['client'],
    ['client', 'bogus'],
    ['client', 'list', '--bogus'],
    ['client', 'remove'],
  ]) {
    const res = await runCli(configPath, argv);
    assert.equal(res.code, 2, `${argv.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /Usage: teamclaude client/);
  }
});

test('top-level help documents client key management', async () => {
  const configPath = await writeConfig();
  const res = await runCli(configPath, ['help']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /client <sub>\s+Manage per-client proxy keys: add \| list \| rotate \| set \| remove/);
});

// A config that lists clients whose entries are unusable — an empty key, a
// blank name — is not the same as a config that lists none. The server ignores
// both, but an operator reading "No client keys configured" over a file that
// visibly names clients goes looking in the wrong place.
test('client list distinguishes no entries from no USABLE entries', async () => {
  const empty = await writeConfig({ clientKeys: [] });
  const emptyRes = await runCli(empty, ['client', 'list']);
  assert.equal(emptyRes.code, 0, emptyRes.stderr);
  assert.match(emptyRes.stdout, /No client keys configured\./);
  const emptyJson = await runCli(empty, ['client', 'list', '--json']);
  assert.equal(emptyJson.code, 0, emptyJson.stderr);
  assert.deepEqual(JSON.parse(emptyJson.stdout), []);

  const malformed = await writeConfig({ clientKeys: [
    { name: 'alice', key: '' },
    { name: '   ', key: 'orphaned-key' },
  ] });
  const malformedRes = await runCli(malformed, ['client', 'list']);
  assert.equal(malformedRes.code, 0, malformedRes.stderr);
  assert.match(malformedRes.stdout, /No usable client keys configured \(2 malformed entries ignored\)\./);
});

// A listener that accepts the TCP connection and then never answers — a wedged
// server, or a stale port some other process now holds. Without a deadline on
// the reload the credential command hangs forever, with the key already on
// disk and the operator unable to tell whether the running server has it.
test('a mutation does not hang when the reload endpoint never answers', async () => {
  const silent = net.createServer(socket => { socket.resume(); /* never reply */ });
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  const port = silent.address().port;

  try {
    const configPath = await writeConfig({ port });
    const started = Date.now();
    const res = await runCli(configPath, ['client', 'add', 'wedged']);
    const took = Date.now() - started;

    assert.equal(res.code, 1, 'a reload that never answers fails the command');
    assert.ok(took < 30_000, `gave up rather than hanging (took ${took}ms)`);
  } finally {
    await new Promise(resolve => silent.close(resolve));
  }
});
