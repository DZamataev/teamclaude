import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager, settleTokensForShutdown, gracefulStop } from '../src/account-manager.js';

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
     *
     * The milestone the clock advances on: the code under test runs on promise
     * jobs and these fake timers only (no I/O, no real timers), and Node drains
     * every promise job before it runs a setImmediate callback. So once one
     * setImmediate has run after a step, nothing can happen until the next fake
     * timer fires; that is when the clock moves, not after a guessed count.
     * @template T @param {Promise<T>} work @returns {Promise<T>} */
    async run(work) {
      let done = false;
      /** @type {T} */
      let value;
      work.then((v) => { done = true; value = v; });
      for (let guard = 0; guard < 10_000; guard++) {
        await new Promise((r) => setImmediate(r));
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
  assert.deepEqual(log, ['[TeamClaude] ERROR: the token renewal for "a" (its grant or its save) was still in progress when the shutdown budget ran out; its rotation may be lost. If the account cannot renew after the restart, run: teamclaude login']);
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
    assert.equal(log.filter(l => /^\[TeamClaude\] ERROR: the token renewal for "a" \(its grant or its save\) was still in progress/.test(l)).length, finishes ? 0 : 1, log.join('\n'));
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

/**
 * Loopback egress for a test, whatever proxy the environment names: no
 * TeamClaude upstream proxy, and loopback in NO_PROXY for Node's own env proxy
 * (NODE_USE_ENV_PROXY), which undici re-reads per request. Restored afterwards.
 */
async function loopbackEgress(t) {
  const { getUpstreamProxy, setUpstreamProxy } = await import('../src/upstream-proxy.js');
  const prevProxy = getUpstreamProxy();
  setUpstreamProxy(null);
  const prev = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
  const loopback = ['127.0.0.1', 'localhost', '::1', prev.NO_PROXY || prev.no_proxy].filter(Boolean).join(',');
  process.env.NO_PROXY = loopback;
  process.env.no_proxy = loopback;
  t.after(() => {
    setUpstreamProxy(prevProxy);
    for (const [name, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** Reject with `what` if `promise` has not settled within `ms` (a bound, not a schedule). */
function bounded(promise, ms, what) {
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** A token endpoint that holds every grant until released, and refuses a reused refresh token. */
async function tokenEndpoint(t, { script = /** @type {string[]} */ ([]), redirectTo = '' } = {}) {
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
      // A scripted answer for this request, by its position: a redirect or a 504.
      const scripted = script[seen.length - 1];
      if (scripted === 'redirect') {
        res.writeHead(307, { location: redirectTo });
        res.end();
        onRequest?.();
        return;
      }
      if (scripted === '504') {
        res.writeHead(504, { 'content-type': 'text/plain' });
        res.end('gateway timeout');
        onRequest?.();
        return;
      }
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
  // Whatever happens in the test, nothing is left held and the server closes.
  t.after(() => { for (const answer of held.splice(0)) answer(); server.closeAllConnections(); server.close(); });
  return {
    url: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/v1/oauth/token`,
    seen,
    /** Resolves once a grant is being held; bounded, so a grant never sent fails the test. */
    holding() {
      const arrived = (async () => { while (!held.length) await new Promise((r) => { onRequest = () => r(undefined); }); })();
      return bounded(arrived, 10_000, 'the grant to reach the token endpoint');
    },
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
  // Loopback egress, whatever proxy the environment names: the grant goes
  // straight to the fake endpoint.
  await loopbackEgress(t);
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
    await bounded(renewal, 10_000, 'the renewal');
    await bounded(persistence.writer.idle(), 10_000, 'the save to settle');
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
      accountManager: am, writer: persistence.writer, deadline: Date.now() + 60_000,
      drainMs: 20_000, waitForIdle: async () => false, log: (l) => log.push(l),
    });
    clock.elapse(REFRESH_TIMEOUT_MS * 2); // drain 20 s and more pass: the grant is still out
    endpoint.release();
    return bounded(settling, 10_000, 'the barrier');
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
    await bounded(Promise.allSettled(am.pendingRefreshes()), 10_000, 'the grant to finish');
    await bounded(persistence.writer.idle(), 10_000, 'the save to settle');
  });
  assert.deepEqual(endpoint.seen, ['rt-old']);
  assert.equal(am.accounts[0].refreshToken, 'rt-granted');
  assert.equal((await read()).refreshToken, 'rt-granted');
});

// GR-2: the grant never follows a redirect. A second exchange would make any
// error after it ambiguous about the first, which already carried the token.
test('a redirect on the grant is a failure: one POST, not followed, not retried', async (t) => {
  const net = await import('node:net');
  const closed = await new Promise((resolve) => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const port = /** @type {any} */ (srv.address()).port; srv.close(() => resolve(port)); }); });
  const endpoint = await tokenEndpoint(t, { script: ['redirect'], redirectTo: `http://127.0.0.1:${closed}/v1/oauth/token` });
  const { refreshAccessToken } = await import('../src/oauth.js');
  await loopbackEgress(t);
  await assert.rejects(
    bounded(refreshAccessToken('rt-old', endpoint.url), 10_000, 'the refresh'),
    (/** @type {any} */ err) => err.status === 307,
  );
  assert.deepEqual(endpoint.seen, ['rt-old'], 'one POST: the redirect was neither followed nor retried');
});

// GR-3: one budget for the whole call. A 5xx is still retried, but every
// attempt and backoff share three REFRESH_TIMEOUT_MS (here `grantTimeoutMs`),
// so two 5xx answers followed by a slow third cannot stretch the call.
test('504, 504, then a slow answer: every attempt gets only what is left of one total budget', async (t) => {
  const endpoint = await tokenEndpoint(t, { script: ['504', '504'] });
  /** @type {number[]} */
  const asked = [];
  /** @type {AbortController[]} */
  const controllers = [];
  t.mock.method(AbortSignal, 'timeout', (/** @type {number} */ ms) => {
    const controller = new AbortController();
    asked.push(ms);
    controllers.push(controller);
    return controller.signal;
  });
  const { refreshAccessToken } = await import('../src/oauth.js');
  await loopbackEgress(t);
  const total = 10_000;
  const refresh = refreshAccessToken('rt-old', endpoint.url, null, { grantTimeoutMs: total });
  refresh.catch(() => {});
  // The third attempt is held: the first two answered 504.
  await endpoint.holding();
  assert.deepEqual(endpoint.seen, ['rt-old', 'rt-old', 'rt-old']);
  assert.equal(asked.length, 3);
  assert.ok(asked[0] <= total, `first attempt: ${asked[0]}`);
  // The backoff (0.5 s, then 1 s) was spent out of the same budget.
  assert.ok(asked[1] <= total - 500, `second attempt: ${asked[1]}`);
  assert.ok(asked[2] <= total - 1_500, `third attempt: ${asked[2]}`);
  // The budget runs out on the third: the call ends, it does not start over.
  for (const c of controllers) c.abort(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
  await assert.rejects(bounded(refresh, 10_000, 'the refresh'), (/** @type {any} */ err) => err.name === 'TimeoutError');
  assert.equal(endpoint.seen.length, 3, 'no attempt after the budget');
});

// GR-1 (ruled inherent), pinned: when a sent grant's attempt times out, the
// outcome is unknown; the token is kept, and the next renewal sends it again.
// If the endpoint had rotated it, that renewal is refused, and the account
// needs a sign-in: the documented remedy.
test('after an attempt timeout, the next renewal resends the token; a rotation the first one made sends the account to re-login', async (t) => {
  const endpoint = await tokenEndpoint(t);
  const clock = controllableTimeouts(t);
  const { am } = await persistedAccount(t, endpoint.url);
  await quietly(async () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      const first = am.ensureTokenFresh(0);
      await endpoint.holding();
      clock.elapse(Number.MAX_SAFE_INTEGER); // the whole attempt budget passes
      await bounded(first, 10_000, 'the first renewal');
      assert.equal(am.accounts[0].refreshToken, 'rt-old', 'the old token is kept');
      assert.equal(am.accounts[0].status, 'active', 'an uncertain failure is not a rejection');
      endpoint.release(); // the endpoint had in fact rotated it
      await bounded(am.ensureTokenFresh(0), 10_000, 'the next renewal');
    } finally {
      console.error = quiet;
    }
  });
  assert.deepEqual(endpoint.seen, ['rt-old', 'rt-old'], 'the next renewal sent the same token again');
  assert.equal(am.accounts[0].status, 'error');
  assert.equal(am.accounts[0].errorReason?.code, 'refresh_rejected');
});

// GR-5: a graceful stop closes admissions before it awaits anything, so a
// reverse proxy in front cannot hand the process new work while the saves run;
// and a quota save that hangs costs that step at most 5 s of the budget.
for (const hangs of [false, true]) {
  test(`a graceful stop closes admissions before it awaits the quota save${hangs ? ', and a hung save costs at most 5 s' : ''}`, async () => {
    const clock = fakeClock();
    const m = manager(clock, 0);
    /** @type {string[]} */
    const order = [];
    /** @type {(v?: unknown) => void} */
    let releaseQuota = () => {};
    let quotaCalls = 0;
    const stop = gracefulStop({
      drainSeconds: null,
      closeAdmissions: () => { order.push('close admissions'); },
      cutConnections: () => { order.push('cut connections'); },
      persistQuota: () => {
        quotaCalls += 1;
        order.push(`quota save ${quotaCalls}`);
        return quotaCalls === 1 ? new Promise((resolve) => { releaseQuota = resolve; }) : Promise.resolve();
      },
      stopServices: async () => { order.push('stop services'); },
      closeStores: () => { order.push('close stores'); },
      waitForIdle: async () => true,
      accountManager: m, writer: idleWriter, now: clock.now, sleep: clock.sleep, log: () => {},
    });
    // Nothing has been awaited yet, and admissions are already closed.
    assert.deepEqual(order, ['close admissions', 'quota save 1']);
    if (!hangs) releaseQuota();
    await clock.run(stop);
    assert.deepEqual(order, ['close admissions', 'quota save 1', 'cut connections', 'quota save 2', 'stop services', 'close stores']);
    if (hangs) assert.equal(clock.now(), 5_000, 'the hung save was given 5 s, then the stop went on');
  });
}

// GF-1: the drain is counted from the moment admissions close. A slow first
// quota save spends part of it instead of pushing it later, and a drain that
// ends with requests in flight says how many at that moment.
test('a slow first quota save shortens the drain wait, and the drain-end line counts what was in flight then', async () => {
  const clock = fakeClock();
  const m = manager(clock, 0);
  let inFlight = 2;
  /** @type {number[]} */
  const askedToWait = [];
  /** @type {{ at: number, line: string }[]} */
  const said = [];
  let quotaCalls = 0;
  const result = await clock.run(gracefulStop({
    drainSeconds: 20,
    closeAdmissions: () => {},
    cutConnections: () => {},
    persistQuota: () => { quotaCalls += 1; return quotaCalls === 1 ? clock.sleep(3_000) : Promise.resolve(); },
    // The requests in flight finish only after the drain: the cleanup sees none.
    stopServices: async () => { inFlight = 0; },
    closeStores: () => {},
    waitForIdle: (ms) => { askedToWait.push(ms); return clock.sleep(ms).then(() => false); },
    inFlight: () => inFlight,
    accountManager: m, writer: idleWriter, now: clock.now, sleep: clock.sleep, log: () => {},
    info: (line) => said.push({ at: clock.now(), line }),
  }));
  assert.equal(result.idle, false);
  assert.deepEqual(askedToWait, [17_000], 'the 3 s save came out of the 20 s drain');
  assert.deepEqual(said, [{ at: 20_000, line: '[TeamClaude] Drain deadline reached with 2 request(s) still in flight; going on with the shutdown' }]);
});

// GF-2: no backoff past the total budget. A 504 that leaves less time than the
// next pause ends the call there, instead of sleeping through the rest.
test('a retry pause that would outlast the budget ends the call instead of sleeping', async (t) => {
  const endpoint = await tokenEndpoint(t, { script: ['504'] });
  await loopbackEgress(t);
  const { refreshAccessToken } = await import('../src/oauth.js');
  /** @type {number[]} */
  const pauses = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (/** @type {any} */ fn, /** @type {any} */ ms, /** @type {any[]} */ ...rest) => {
    if (ms === 500 || ms === 1_000) pauses.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  });
  await assert.rejects(
    bounded(refreshAccessToken('rt-old', endpoint.url, null, { grantTimeoutMs: 400 }), 10_000, 'the refresh'),
    /ran out of time/,
  );
  assert.deepEqual(endpoint.seen, ['rt-old']);
  assert.deepEqual(pauses, [], 'the 500 ms pause was never started: 400 ms was the whole budget');
});
