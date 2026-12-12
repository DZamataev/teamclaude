import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

// An inference-scoped client key is refused the control plane, except for one
// read: GET /teamclaude/quota answers it the pool aggregate and nothing else, so
// a friend's client can show its usage limits without seeing whose accounts
// make up the pool. Every other key keeps the full payload.

const SHARED_KEY = 'tc-shared';
const SCOPED_KEY = 'tc-agent-inference';
const FULL_KEY = 'tc-laptop-full';
const EMAIL = 'owner@example.com';

// Every spelling of the quota read: the gate's exception and the route agree on
// each, for every kind of key. `%2F` is an encoded separator, which
// classificationPath decodes, so it is the quota read too.
const QUOTA_PATHS = ['/teamclaude/quota', '/teamrouter/quota?x=1', '/teamclaude/%71uota', '/%74eamrouter/quota', '/teamclaude%2Fquota'];

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// A raw request, so the path reaches the wire exactly as written.
function send(port, { method = 'GET', path, key } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: key ? { 'x-api-key': key } : {} }, (res) => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function withProxy(fn, proxyOverrides = {}) {
  const hits = [];
  const upstream = http.createServer((req, res) => {
    hits.push(req.url);
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  const upstreamPort = await listen(upstream);
  const reloads = { count: 0 };
  const hooks = {
    reload: async () => { reloads.count++; return { added: 0, removed: 0 }; },
    getQuotaExtra: () => ({ warmup: { enabled: false } }),
  };
  const am = new AccountManager([
    { name: EMAIL, type: 'oauth', accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, rateLimitTier: 'default_claude_max_20x', accountUuid: 'acct-uuid-1234' },
  ], 0.98);
  Object.assign(am.accounts[0].quota, { unified5h: 0.25, unified5hReset: Date.now() + 3_600_000, unified5hSeenAt: Date.now() });
  const config = {
    proxy: {
      apiKey: SHARED_KEY,
      clientKeys: [
        { name: 'friend', key: SCOPED_KEY, scope: 'inference' },
        { name: 'laptop', key: FULL_KEY },
      ],
      ...proxyOverrides,
    },
    upstream: `http://127.0.0.1:${upstreamPort}`,
  };
  const proxy = createProxyServer(am, config, hooks);
  const port = await listen(proxy);
  try {
    await fn({ port, hits, reloads, am });
  } finally {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
}

test('an inference key reads the pool aggregate alone, in every spelling the gate admits', async () => {
  await withProxy(async ({ port, hits, am }) => {
    const { aggregate } = am.getQuotaSummary();
    assert.ok(aggregate.fiveHour, 'the fixture has a reading to aggregate');
    for (const path of QUOTA_PATHS) {
      const res = await send(port, { path, key: SCOPED_KEY });
      assert.equal(res.status, 200, path);
      assert.equal(res.headers['cache-control'], 'no-store', path);
      assert.deepEqual(JSON.parse(res.text), { aggregate }, path);
      assert.doesNotMatch(res.text, /owner@example|acct-uuid|warmup|max_20x/, path);
    }
    assert.deepEqual(hits, [], 'answered by the proxy, never forwarded');
  });
});

test('every other control request stays refused to an inference key', async () => {
  await withProxy(async ({ port, hits, reloads }) => {
    for (const [method, path] of [
      ['GET', '/teamclaude/status'],
      ['GET', '/teamclaude/usage'],
      ['POST', '/teamclaude/reload'],
      ['POST', '/teamclaude/quota'],
      ['HEAD', '/teamclaude/quota'],
      ['GET', '/teamclaude/quota/x'],
      ['GET', '/teamclaude/quota/'],
      ['GET', '/teamclaude/quotas'],
      ['GET', '/teamrouter/quotas'],
    ]) {
      const res = await send(port, { method, path, key: SCOPED_KEY });
      assert.equal(res.status, 403, `${method} ${path}`);
      if (method !== 'HEAD') assert.match(JSON.parse(res.text).error, /scoped to inference/, `${method} ${path}`);
    }
    assert.deepEqual(hits, []);
    assert.equal(reloads.count, 0);
  });
});

test('a full key and the shared key keep the full quota payload', async () => {
  await withProxy(async ({ port, am }) => {
    const full = { ...am.getQuotaSummary(), warmup: { enabled: false } };
    for (const key of [FULL_KEY, SHARED_KEY]) {
      for (const path of QUOTA_PATHS) {
        const res = await send(port, { path, key });
        assert.equal(res.status, 200, `${key} ${path}`);
        assert.equal(res.headers['cache-control'], 'no-store', `${key} ${path}`);
        const body = JSON.parse(res.text);
        assert.deepEqual(body, full, `${key} ${path}`);
        assert.equal(body.accounts[0].name, EMAIL);
      }
    }
  });
});

test('the quota read still needs a key when loopback is not exempt', async () => {
  await withProxy(async ({ port, hits }) => {
    for (const path of QUOTA_PATHS) {
      const res = await send(port, { path });
      assert.equal(res.status, 401, path);
      assert.doesNotMatch(res.text, /aggregate/, path);
    }
    assert.deepEqual(hits, []);
  }, { trustLoopback: false });
});
