import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager, settleTokensForShutdown } from '../src/account-manager.js';

// The token part of a graceful stop (R1.6): after admissions close, the drain
// (when configured) and then a barrier in which grants still running finish and
// rotated tokens reach the disk, all inside one budget of drain + 30 s. Time is
// a fake clock here: the waits race the budget by mechanism, and the test moves
// the clock only when nothing else can happen.

function fakeClock() {
  let now = 0;
  /** @type {{ at: number, resolve: () => void }[]} */
  const timers = [];
  return {
    now: () => now,
    /** @param {number} ms */
    sleep(ms) {
      return new Promise((resolve) => { timers.push({ at: now + Math.max(0, ms), resolve: () => resolve(undefined) }); });
    },
    /** Run `work` to completion, advancing to the next timer whenever it is idle.
     * @template T @param {Promise<T>} work @returns {Promise<T>} */
    async run(work) {
      let done = false;
      /** @type {T} */
      let value;
      work.then((v) => { done = true; value = v; });
      for (let guard = 0; guard < 10_000; guard++) {
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
        if (done) return /** @type {T} */ (value);
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        if (!next) throw new Error('stuck: nothing left to wait for');
        now = Math.max(now, next.at);
        next.resolve();
      }
      throw new Error('too many steps');
    },
  };
}

const NEW = { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: 1e15 };

/** An account due for renewal whose grant takes `grantMs` of fake time (Infinity: never answers). */
function manager(clock, grantMs) {
  return new AccountManager([{
    id: 'a-id', name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000,
  }], 0.98, {
    refreshFn: () => (grantMs === Infinity ? new Promise(() => {}) : clock.sleep(grantMs).then(() => ({ ...NEW }))),
  });
}

/** A writer with nothing pending. */
const idleWriter = { flush: async () => [], pendingKeys: () => [] };

test('a grant that never answers ends at the budget and is reported', async () => {
  const clock = fakeClock();
  const m = manager(clock, Infinity);
  m.ensureTokenFresh(0);
  /** @type {string[]} */
  const log = [];
  const result = await clock.run(settleTokensForShutdown({ accountManager: m, writer: idleWriter, deadline: 30_000, now: clock.now, sleep: clock.sleep, log: (l) => log.push(l) }));
  assert.equal(clock.now(), 30_000, 'held exactly to the budget');
  assert.deepEqual(result.granting.map(a => a.name), ['a']);
  assert.deepEqual(log, ['[TeamClaude] ERROR: the token renewal for "a" was still in flight when the shutdown budget ran out; the rotation may be lost. If the account cannot renew after the restart, run: teamclaude login']);
});

test('a write that keeps failing gets one flush per loop and is reported', async () => {
  const clock = fakeClock();
  const m = manager(clock, 0);
  /** @type {number[]} */
  const flushedAt = [];
  const failing = {
    flush: async () => { flushedAt.push(clock.now()); return ['a']; },
    pendingKeys: () => ['a'],
  };
  const result = await clock.run(settleTokensForShutdown({ accountManager: m, writer: failing, deadline: 30_000, now: clock.now, sleep: clock.sleep, pauseMs: 1_000 }));
  assert.deepEqual(result.unsaved, ['a']);
  assert.equal(flushedAt.length, 30, 'one attempt per pause, not a spin');
  assert.ok(flushedAt.every((t, i) => i === 0 || t - flushedAt[i - 1] === 1_000), flushedAt.join(','));
});

test('a refresh started by a request admitted before the close is joined', async () => {
  const clock = fakeClock();
  const m = manager(clock, 7_000);
  let published = null;
  // The drain: an in-flight request renews the token at 5 s, and finishes at 6 s.
  const waitForIdle = async () => {
    await clock.sleep(5_000);
    m.ensureTokenFresh(0);
    await clock.sleep(1_000);
    return true;
  };
  m.onTokenRefresh(() => { published = clock.now(); });
  const result = await clock.run(settleTokensForShutdown({
    accountManager: m, writer: idleWriter, deadline: 50_000, drainMs: 20_000, waitForIdle, now: clock.now, sleep: clock.sleep,
  }));
  assert.equal(result.idle, true);
  assert.equal(published, 12_000, 'the barrier waited for the grant the request started');
  assert.deepEqual(result.granting, []);
  assert.equal(m.accounts[0].refreshToken, 'rt-new');
});

test('no grant starts once refreshes are closed', async () => {
  const clock = fakeClock();
  let grants = 0;
  const m = new AccountManager([{ id: 'a-id', name: 'a', type: 'oauth', accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() - 1000 }], 0.98, {
    refreshFn: async () => { grants += 1; return { ...NEW }; },
  });
  await clock.run(settleTokensForShutdown({ accountManager: m, writer: idleWriter, deadline: 30_000, now: clock.now, sleep: clock.sleep }));
  await m.ensureTokenFresh(0, true);
  assert.equal(grants, 0);
});

for (const [grantMs, finishes] of [[40_000, true], [70_000, false]]) {
  test(`a ${grantMs / 1000} s grant started before the signal ${finishes ? 'finishes inside drain 20 + barrier 30' : 'is reported'}`, async () => {
    const clock = fakeClock();
    const m = manager(clock, grantMs);
    m.ensureTokenFresh(0);
    // The drain has requests that never finish: it uses its whole window.
    const waitForIdle = (/** @type {number} */ ms) => clock.sleep(ms).then(() => false);
    /** @type {string[]} */
    const log = [];
    const result = await clock.run(settleTokensForShutdown({
      accountManager: m, writer: idleWriter, deadline: 50_000, drainMs: 20_000, waitForIdle, now: clock.now, sleep: clock.sleep, log: (l) => log.push(l),
    }));
    assert.equal(result.idle, false);
    assert.equal(log.filter(l => /^\[TeamClaude\] ERROR: the token renewal for "a" was still in flight/.test(l)).length, finishes ? 0 : 1, log.join('\n'));
    if (finishes) {
      assert.deepEqual(result.granting, []);
      assert.equal(m.accounts[0].refreshToken, 'rt-new');
      assert.equal(clock.now(), 40_000, 'done when the grant was, not at the deadline');
    } else {
      assert.deepEqual(result.granting.map(a => a.name), ['a']);
      assert.equal(clock.now(), 50_000);
    }
  });
}

// ── a grant in flight is never cut short (V9) ────────────────────────────────
//
// V9 measured a grant held 40 s by the token endpoint, past a 20 s drain: the
// config kept the old token and the endpoint counted a reuse. The grant was
// not cut by the drain or the client: refreshAccessToken aborted its own sent
// request at REFRESH_TIMEOUT_MS and sent the same refresh token again, after
// the endpoint had rotated it. A sent grant is now waited on (for the time all
// attempts used to share) and never resent after a timeout.
//
// No clock here: AbortSignal.timeout is replaced by signals the test fires
// itself, so "REFRESH_TIMEOUT_MS has passed" is an event, and the fake token
// endpoint answers only when the test releases it.


const REFRESH_TIMEOUT_MS = 4321; // a value no other timer in these tests uses

/** A token endpoint that holds every grant until released, and refuses a reused refresh token. */
async function tokenEndpoint(t) {
  /** @type {string[]} */
  const seen = [];
  /** @type {(() => void)[]} */
  const held = [];
  /** @type {(() => void)|null} */
  let onRequest = null;
  const retired = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const token = JSON.parse(body).refresh_token;
      seen.push(token);
      const answer = () => {
        if (retired.has(token)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'refresh token reused' }));
          return;
        }
        // The endpoint rotates the moment it answers, whether or not anyone is listening.
        retired.add(token);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'at-granted', refresh_token: 'rt-granted', expires_in: 3600 }));
      };
      if (retired.has(token)) answer();
      else held.push(answer);
      onRequest?.();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {
    url: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/v1/oauth/token`,
    seen,
    /** Resolves once a grant is being held. */
    async holding() { while (!held.length) await new Promise((r) => { onRequest = () => r(undefined); }); },
    release() { for (const answer of held.splice(0)) answer(); },
  };
}

/** Replace AbortSignal.timeout with signals the test fires; `elapse(ms)` fires every one of at most `ms`. */
function controllableTimeouts(t) {
  /** @type {{ ms: number, controller: AbortController }[]} */
  const signals = [];
  t.mock.method(AbortSignal, 'timeout', (/** @type {number} */ ms) => {
    const controller = new AbortController();
    signals.push({ ms, controller });
    return controller.signal;
  });
  return {
    elapse(/** @type {number} */ ms) {
      for (const s of signals) if (s.ms <= ms) s.controller.abort(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    },
  };
}

/** A config file and the server's token persistence over it. */
async function persistedAccount(t, endpointUrl) {
  const dir = await mkdtemp(join(tmpdir(), 'tc-grant-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'teamclaude.json');
  const prev = process.env.TEAMCLAUDE_CONFIG;
  const prevTimeout = process.env.TEAMCLAUDE_REFRESH_TIMEOUT_MS;
  process.env.TEAMCLAUDE_CONFIG = path;
  process.env.TEAMCLAUDE_REFRESH_TIMEOUT_MS = String(REFRESH_TIMEOUT_MS);
  t.after(() => {
    if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = prev;
    if (prevTimeout === undefined) delete process.env.TEAMCLAUDE_REFRESH_TIMEOUT_MS; else process.env.TEAMCLAUDE_REFRESH_TIMEOUT_MS = prevTimeout;
  });
  const row = { id: 'a-id', name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000 };
  await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'k' }, upstreamProxy: false, accounts: [row] }));
  const { refreshAccessToken } = await import('../src/oauth.js');
  const { createTokenPersistence } = await import('../src/account-pairing.js');
  const config = { accounts: [{ ...row }] };
  const am = new AccountManager(config.accounts, 0.98, {
    refreshFn: (/** @type {string} */ rt, /** @type {any} */ _ep, /** @type {any} */ routing, /** @type {any} */ opts) => refreshAccessToken(rt, endpointUrl, routing, opts),
    tokenPublishWaitMs: 600_000,
  });
  const persistence = createTokenPersistence({ accountManager: am, config, reload: async () => {}, log: () => {} });
  am.setTokenPersister((account, tokens, info) => persistence.persist(account, tokens, info));
  am.onTokenRefresh((idx, tokens, info) => { if (!info) persistence.installed(idx, tokens); });
  return { am, persistence, read: async () => JSON.parse(await readFile(path, 'utf8')).accounts[0] };
}

/** console.log silenced while `fn` runs. */
async function quietly(fn) {
  const orig = console.log;
  console.log = () => {};
  try { return await fn(); } finally { console.log = orig; }
}

test('a grant answered after REFRESH_TIMEOUT_MS is waited for, not aborted and resent', async (t) => {
  const endpoint = await tokenEndpoint(t);
  const clock = controllableTimeouts(t);
  const { am, persistence, read } = await persistedAccount(t, endpoint.url);
  await quietly(async () => {
    const renewal = am.ensureTokenFresh(0);
    await endpoint.holding();
    clock.elapse(REFRESH_TIMEOUT_MS); // one attempt's worth of time passes
    endpoint.release();
    await renewal;
    await persistence.writer.idle();
  });
  assert.deepEqual(endpoint.seen, ['rt-old'], 'sent once: never resent after the timeout');
  assert.equal(am.accounts[0].refreshToken, 'rt-granted');
  assert.equal((await read()).refreshToken, 'rt-granted', 'persisted');
});

test('a grant in flight past the drain is waited for by the barrier, persisted, and the stop completes', async (t) => {
  const endpoint = await tokenEndpoint(t);
  const clock = controllableTimeouts(t);
  const { am, persistence, read } = await persistedAccount(t, endpoint.url);
  /** @type {string[]} */
  const log = [];
  const result = await quietly(async () => {
    am.ensureTokenFresh(0);
    await endpoint.holding();
    // The drain window ends with the request still in flight; the barrier then waits.
    const settling = settleTokensForShutdown({
      accountManager: am, writer: persistence.writer, deadline: Date.now() + 600_000,
      drainMs: 20_000, waitForIdle: async () => false, log: (l) => log.push(l),
    });
    clock.elapse(REFRESH_TIMEOUT_MS * 2); // drain 20 s and more pass: the grant is still out
    endpoint.release();
    return settling;
  });
  assert.equal(result.idle, false);
  assert.deepEqual(result.granting, []);
  assert.deepEqual(result.unsaved, []);
  assert.deepEqual(log, []);
  assert.deepEqual(endpoint.seen, ['rt-old']);
  assert.equal((await read()).refreshToken, 'rt-granted', 'persisted before the stop completed');
});

test('a client that goes away mid-grant does not cancel it: the grant completes and is persisted', async (t) => {
  const endpoint = await tokenEndpoint(t);
  const clock = controllableTimeouts(t);
  const { am, persistence, read } = await persistedAccount(t, endpoint.url);
  const upstream = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const { createProxyServer } = await import('../src/server.js');
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${/** @type {any} */ (upstream.address()).port}` });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const client = new AbortController();
  await quietly(async () => {
    const request = fetch(`http://127.0.0.1:${/** @type {any} */ (proxy.address()).port}/v1/messages`, {
      method: 'POST', signal: client.signal,
      headers: { 'x-api-key': 'k', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5', max_tokens: 1, messages: [] }),
    }).catch(() => 'aborted');
    await endpoint.holding();
    client.abort(); // the client goes away while the grant is out
    assert.equal(await request, 'aborted');
    clock.elapse(REFRESH_TIMEOUT_MS);
    endpoint.release();
    await Promise.allSettled(am.pendingRefreshes());
    await persistence.writer.idle();
  });
  assert.deepEqual(endpoint.seen, ['rt-old']);
  assert.equal(am.accounts[0].refreshToken, 'rt-granted');
  assert.equal((await read()).refreshToken, 'rt-granted');
});
