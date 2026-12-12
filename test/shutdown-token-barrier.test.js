import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  const result = await clock.run(settleTokensForShutdown({ accountManager: m, writer: idleWriter, deadline: 30_000, now: clock.now, sleep: clock.sleep }));
  assert.equal(clock.now(), 30_000, 'held exactly to the budget');
  assert.deepEqual(result.granting.map(a => a.name), ['a']);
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
    const result = await clock.run(settleTokensForShutdown({
      accountManager: m, writer: idleWriter, deadline: 50_000, drainMs: 20_000, waitForIdle, now: clock.now, sleep: clock.sleep,
    }));
    assert.equal(result.idle, false);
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
