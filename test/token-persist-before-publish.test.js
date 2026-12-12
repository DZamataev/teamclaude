import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { chmodSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AccountManager } from '../src/account-manager.js';
import { createRetryingWriter } from '../src/config.js';
import { pendingRotation, rotationBaseline } from '../src/account-pairing.js';

// Persist before publish (R1). A refresh rotates the refresh token: upstream
// retires the one sent the moment it answers. So the new pair is written to the
// config before the account starts using it, and what the account publishes,
// logs and tells its listeners depends on how that write went: committed,
// still pending (an I/O error, or slower than the publish wait), or superseded
// by a different credential that was installed meanwhile.

const NEW = { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: Date.now() + 3_600_000 };

/** An account whose token is expiring, so ensureTokenFresh renews it. */
function manager({ refreshFn = async () => ({ ...NEW }), ...opts } = {}) {
  return new AccountManager([{
    id: 'a-id', name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000,
  }], 0.98, { refreshFn, ...opts });
}

/** A persister answering from the test: `first` and `final` settle when told. */
function scriptedPersister() {
  /** @type {any[]} */
  const calls = [];
  /** @type {{ n: number, resolve: (call: any) => void }[]} */
  const waiting = [];
  let gen = 0;
  const persister = (/** @type {any} */ account, /** @type {any} */ tokens, /** @type {any} */ info) => {
    /** @type {(o: string) => void} */ let first = () => {};
    /** @type {(o: string) => void} */ let final = () => {};
    const call = {
      gen: ++gen, account, tokens, info,
      // What the account held when the write was asked for: not yet published.
      heldAtCall: account.refreshToken,
      first: new Promise((r) => { first = r; }),
      final: new Promise((r) => { final = r; }),
      settleFirst: (/** @type {string} */ o) => first(o),
      settleFinal: (/** @type {string} */ o) => { first(o); final(o); },
    };
    calls.push(call);
    for (const w of waiting.splice(0)) {
      if (calls.length >= w.n) w.resolve(calls[w.n - 1]);
      else waiting.push(w);
    }
    return { gen: call.gen, first: call.first, final: call.final };
  };
  /** Resolves with the n-th call (1-based) once it has been made: the persister's own signal. */
  const call = (/** @type {number} */ n) => (calls.length >= n
    ? Promise.resolve(calls[n - 1])
    : new Promise((resolve) => waiting.push({ n, resolve })));
  return { calls, persister, call };
}

/** console.log lines while `fn` runs. */
async function logged(fn) {
  /** @type {string[]} */
  const lines = [];
  const orig = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try { await fn(); } finally { console.log = orig; }
  return lines;
}


test('a committed save publishes the pair, logs it persisted, and tells the listener it is saved', async () => {
  const m = manager();
  const { calls, persister, call } = scriptedPersister();
  m.setTokenPersister(persister);
  /** @type {any[]} */
  const heard = [];
  m.onTokenRefresh((idx, tokens, info) => heard.push({ idx, tokens, info }));
  const lines = await logged(async () => {
    const done = m.ensureTokenFresh(0);
    await call(1);
    assert.equal(calls[0].heldAtCall, 'rt-old', 'the save is asked for before the pair is published');
    assert.equal(calls[0].info.sent, 'rt-old');
    assert.equal(m.accounts[0].credential, 'at-old', 'nothing uses the new pair while it is being saved');
    calls[0].settleFinal('committed');
    await done;
  });
  assert.equal(m.accounts[0].credential, 'at-new');
  assert.equal(m.accounts[0].refreshToken, 'rt-new');
  assert.equal(m.accounts[0]._persistPending ?? null, null);
  assert.deepEqual(heard.map(h => h.info), [{ persisted: true }]);
  assert.ok(lines.includes('[TeamClaude] Token refreshed for account "a"'), lines.join('\n'));
  assert.ok(lines.includes('[TeamClaude] Token persisted for "a"'), lines.join('\n'));
});

test('a save written around a stuck lock holder is reported as such', async () => {
  const m = manager();
  const { calls, persister, call } = scriptedPersister();
  m.setTokenPersister(persister);
  const lines = await logged(async () => {
    const done = m.ensureTokenFresh(0);
    await call(1);
    calls[0].settleFinal('committed-unlocked');
    await done;
  });
  assert.equal(m.accounts[0].refreshToken, 'rt-new');
  assert.ok(lines.includes('[TeamClaude] Token persisted for "a" (written without the config lock)'), lines.join('\n'));
});

test('a first attempt that fails publishes for availability, pending; the marker clears when the save lands', async () => {
  const m = manager();
  const { calls, persister, call } = scriptedPersister();
  m.setTokenPersister(persister);
  /** @type {any[]} */
  const heard = [];
  m.onTokenRefresh((_idx, _tokens, info) => heard.push(info));
  const lines = await logged(async () => {
    const done = m.ensureTokenFresh(0);
    await call(1);
    calls[0].settleFirst('pending');
    await done;
    assert.equal(m.accounts[0].refreshToken, 'rt-new', 'published while the save is pending');
    assert.equal(m.accounts[0]._persistPending?.gen, calls[0].gen);
    // A persist failure is not a grant failure.
    assert.equal(m.accounts[0]._deadRefreshToken, null);
    assert.equal(m.accounts[0]._lastRefreshFailure, null);
    assert.equal(m.accounts[0].status, 'active');
    calls[0].settleFinal('committed');
    // The manager's own reaction to `final` was registered first, so it has run.
    await calls[0].final;
    assert.equal(m.accounts[0]._persistPending, null);
  });
  assert.deepEqual(heard, [{ persisted: false }]);
  assert.ok(lines.includes('[TeamClaude] Token refreshed for account "a" (persistence pending)'), lines.join('\n'));
  assert.ok(lines.includes('[TeamClaude] Token persisted for "a"'), lines.join('\n'));
});

test('a first attempt slower than the publish wait publishes, pending', async () => {
  // A zero wait: the mechanism, not the five seconds.
  const m = manager({ tokenPublishWaitMs: 0 });
  const { calls, persister } = scriptedPersister();
  m.setTokenPersister(persister);
  await logged(() => m.ensureTokenFresh(0));
  assert.equal(calls.length, 1);
  assert.equal(m.accounts[0].refreshToken, 'rt-new');
  assert.equal(m.accounts[0]._persistPending?.gen, calls[0].gen);
});

test('a superseded save publishes nothing, tells no listener, and asks for a reload', async () => {
  const m = manager();
  const { calls, persister, call } = scriptedPersister();
  m.setTokenPersister(persister);
  let heard = 0;
  m.onTokenRefresh(() => { heard += 1; });
  /** @type {any[]} */
  const superseded = [];
  m.onTokenSuperseded((account) => superseded.push(account));
  const lines = await logged(async () => {
    const done = m.ensureTokenFresh(0);
    await call(1);
    calls[0].settleFinal('superseded');
    await done;
  });
  assert.equal(m.accounts[0].refreshToken, 'rt-old', 'the minted pair is dropped');
  assert.equal(heard, 0);
  assert.deepEqual(superseded, [m.accounts[0]]);
  assert.ok(lines.includes('[TeamClaude] Discarding refresh result for "a" — the config holds a different credential'), lines.join('\n'));
});

test('tokens replaced during the save are not overwritten by the result, and no listener hears of it', async () => {
  const m = manager();
  const { calls, persister, call } = scriptedPersister();
  m.setTokenPersister(persister);
  /** @type {any[]} */
  const heard = [];
  m.onTokenRefresh((_idx, tokens, info) => heard.push({ refreshToken: tokens.refreshToken, info }));
  const lines = await logged(async () => {
    const done = m.ensureTokenFresh(0);
    await call(1);
    // A reload installs a sign-in made meanwhile.
    m.updateAccountTokens(0, { accessToken: 'at-signin', refreshToken: 'rt-signin', expiresAt: Date.now() + 3_600_000 });
    calls[0].settleFinal('committed');
    await done;
  });
  assert.equal(m.accounts[0].refreshToken, 'rt-signin');
  assert.deepEqual(heard, [{ refreshToken: 'rt-signin', info: undefined }], 'only the reload was announced');
  assert.ok(lines.includes('[TeamClaude] Discarding refresh result for "a" — replaced while it was being saved'), lines.join('\n'));
});

test('an account removed during the save is not published to', async () => {
  const m = new AccountManager([
    { id: 'z-id', name: 'z', type: 'apikey', apiKey: 'sk-z' },
    { id: 'a-id', name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000 },
  ], 0.98, { refreshFn: async () => ({ ...NEW }) });
  const { calls, persister, call } = scriptedPersister();
  m.setTokenPersister(persister);
  let heard = 0;
  m.onTokenRefresh(() => { heard += 1; });
  const account = m.accounts[1];
  await logged(async () => {
    const done = m.ensureTokenFresh(1);
    await call(1);
    m.removeAccount(0); // renumbers: index 0 is now the refreshed account
    m.removeAccount(0);
    calls[0].settleFinal('committed');
    await done;
  });
  assert.equal(account.refreshToken, 'rt-old');
  assert.equal(heard, 0);
});

test('while a save is pending, a routine renewal waits and a forced one goes ahead', async () => {
  let grants = 0;
  // No floor on forced renewals: the token just minted is what a 401 here is about.
  const m = manager({ forcedRefreshFloorMs: 0, refreshFn: async () => { grants += 1; return { ...NEW, refreshToken: `rt-${grants}`, expiresAt: Date.now() + 60_000 }; } });
  const { calls, persister, call } = scriptedPersister();
  m.setTokenPersister(persister);
  await logged(async () => {
    const done = m.ensureTokenFresh(0);
    await call(1);
    calls[0].settleFirst('pending');
    await done;
    // A minute left: expiring soon, not expired.
    await m.ensureTokenFresh(0);
    assert.equal(grants, 1, 'no second rotation while the first is unsaved');
    const forced = m.ensureTokenFresh(0, true);
    await call(2);
    assert.equal(grants, 2, 'a 401 still renews');
    calls[1].settleFirst('pending');
    await forced;
  });
  // The marker is the newer generation's: the older one settling does not clear it.
  assert.equal(m.accounts[0]._persistPending?.gen, calls[1].gen);
  calls[0].settleFinal('coalesced');
  await calls[0].final;
  assert.equal(m.accounts[0]._persistPending?.gen, calls[1].gen, 'cleared only by its own generation');
  calls[1].settleFinal('committed');
  await calls[1].final;
  assert.equal(m.accounts[0]._persistPending, null);
});

test('a generation replaced before it was written settles coalesced, and the newer carries its baseline', async () => {
  /** @type {any[]} */
  const written = [];
  let failFirst = true;
  const writer = createRetryingWriter(async (/** @type {string} */ _key, /** @type {any} */ value) => {
    if (failFirst) { failFirst = false; throw new Error('EIO'); }
    written.push(value);
    return 'committed';
  }, { log: () => {}, sleep: () => new Promise(() => {}) });
  const row = { refreshToken: 'rt-0' };
  const one = writer.writeAndReport('a', (p) => pendingRotation(p, rotationBaseline(row), { refreshToken: 'rt-1' }));
  assert.equal(await one.first, 'pending');
  const two = writer.writeAndReport('a', (p) => pendingRotation(p, rotationBaseline({ refreshToken: 'rt-1' }), { refreshToken: 'rt-2' }));
  assert.equal(await one.final, 'coalesced');
  assert.equal(await two.final, 'committed');
  assert.equal(written.length, 1);
  assert.deepEqual([...written[0].accept].sort(), ['rt-0', 'rt-1', 'rt-2'], 'the disk may still hold the first baseline');
});

test('a superseded write is not reported as saved', async () => {
  /** @type {string[]} */
  const log = [];
  let failFirst = true;
  const writer = createRetryingWriter(async () => {
    if (failFirst) { failFirst = false; throw new Error('EIO'); }
    return 'superseded';
  }, { log: (line) => log.push(line), sleep: async () => {} });
  const r = writer.writeAndReport('a', 'v');
  assert.equal(await r.first, 'pending');
  assert.equal(await r.final, 'superseded');
  assert.equal(log.length, 1, log.join('\n'));
  assert.doesNotMatch(log.join('\n'), /Saved/);
});

// ── the rejected-token marker against the file a commit left ──────────────────

test('after a committed rotation, a restart from the file clears a stale rejection marker', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-persist-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'teamclaude.json');
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = path;
  t.after(() => { if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = prev; });
  const row = { id: 'a-id', name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000 };
  await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'k' }, upstreamProxy: false, accounts: [row] }));
  const cfg = await import('../src/config.js');
  const { applyRefreshedTokens } = await import('../src/account-pairing.js');

  // The state file names the old pair as rejected (a previous run's marker).
  const before = new AccountManager([row], 0.98);
  before.accounts[0].status = 'error';
  before.accounts[0].errorReason = { code: 'refresh_rejected', detail: 'old', since: 1, remedy: 'teamclaude login', link: null };
  const state = before.exportQuotaState();
  assert.ok(state[0].rejected, 'the marker exists');

  // A rotation committed to the file through the real config writer.
  const writer = cfg.createRetryingWriter((/** @type {any} */ account, /** @type {any} */ pending) => {
    let outcome = 'superseded';
    return cfg.atomicConfigUpdate((disk, { locked }) => {
      const target = disk.accounts.find((/** @type {any} */ r) => r.id === account.id);
      if (!applyRefreshedTokens(target, pending)) return cfg.SKIP_WRITE;
      outcome = locked ? 'committed' : 'committed-unlocked';
    }).then(() => outcome);
  });
  const m = manager();
  m.setTokenPersister((account, tokens, info) => writer.writeAndReport(account, (p) => pendingRotation(p, rotationBaseline(row, info.sent), tokens)));
  await logged(() => m.ensureTokenFresh(0));
  // However slow the disk, the save has landed before the "restart" reads it.
  await bounded(writer.idle(), 10_000, 'the save to settle');

  // Restart: the account is built from the file, and the state is restored onto it.
  const after = new AccountManager((await cfg.loadConfig()).accounts, 0.98);
  after.restoreQuotaState(state);
  assert.equal(after.accounts[0].refreshToken, 'rt-new');
  assert.equal(after.accounts[0].status, 'active', 'the loaded pair is not the rejected one');

  // And the converse: a file that still holds the old pair keeps the marker.
  await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'k' }, upstreamProxy: false, accounts: [row] }));
  const stale = new AccountManager((await cfg.loadConfig()).accounts, 0.98);
  stale.restoreQuotaState(state);
  assert.equal(stale.accounts[0].status, 'error');
});

// ── a kill on either side of "Token persisted" ───────────────────────────────
//
// A child process renews one account through the real config writer, prints
// READY once ensureTokenFresh has returned, and waits. The parent SIGKILLs it
// there and reads the file. With the save committed, the file holds the new
// pair: nothing is lost. With the first attempt failed (persistence pending,
// its retry never runs), the account was already using the new pair, and the
// file still holds the old, retired one: the documented residual window.

const moduleUrl = (/** @type {string} */ rel) => pathToFileURL(fileURLToPath(new URL(rel, import.meta.url))).href;

const CHILD = `
import { AccountManager } from ${JSON.stringify(moduleUrl('../src/account-manager.js'))};
import { createRetryingWriter, atomicConfigUpdate, SKIP_WRITE, loadConfig } from ${JSON.stringify(moduleUrl('../src/config.js'))};
import { applyRefreshedTokens, pendingRotation, rotationBaseline } from ${JSON.stringify(moduleUrl('../src/account-pairing.js'))};
const failFirst = process.env.TC_TEST_FAIL_FIRST === '1';
let attempts = 0;
const writer = createRetryingWriter((account, pending) => {
  attempts += 1;
  if (failFirst && attempts === 1) return Promise.reject(new Error('EIO'));
  let outcome = 'superseded';
  return atomicConfigUpdate((disk, { locked }) => {
    const target = disk.accounts.find((r) => r.id === account.id);
    if (!applyRefreshedTokens(target, pending)) return SKIP_WRITE;
    outcome = locked ? 'committed' : 'committed-unlocked';
  }).then(() => outcome);
}, { log: () => {}, sleep: () => new Promise(() => {}) });
const config = await loadConfig();
const row = config.accounts[0];
const m = new AccountManager(config.accounts, 0.98, {
  refreshFn: async () => ({ accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: Date.now() + 3600000 }),
  // A slow disk must not turn the committed case into a pending one.
  tokenPublishWaitMs: 600000,
});
m.setTokenPersister((account, tokens, info) => writer.writeAndReport(account, (p) => pendingRotation(p, rotationBaseline(row, info.sent), tokens)));
await m.ensureTokenFresh(0);
process.stdout.write('READY ' + m.accounts[0].refreshToken + '\\n');
setInterval(() => {}, 1 << 30);
`;

for (const failFirst of [false, true]) {
  test(`a kill ${failFirst ? 'between "persistence pending" and "Token persisted" leaves the retired token on disk' : 'after "Token persisted" loses nothing'}`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-kill-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'teamclaude.json');
    await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'k' }, upstreamProxy: false, accounts: [
      { id: 'a-id', name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000 },
    ] }));
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD], {
      env: { ...process.env, TEAMCLAUDE_CONFIG: path, TC_TEST_FAIL_FIRST: failFirst ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr += c; });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    // Whatever fails below, the child does not outlive the test.
    t.after(() => { child.kill('SIGKILL'); });
    // Bounded: a child that never says READY fails here, not at the suite timeout.
    await bounded(new Promise((resolve, reject) => {
      child.stdout.on('data', (c) => { stdout += c; if (/^READY .*\n/m.test(stdout)) resolve(undefined); });
      child.on('exit', () => reject(new Error(`child exited early\n${stdout}\n${stderr}`)));
    }), 20_000, `the child to say READY\n${stdout}\n${stderr}`);
    child.kill('SIGKILL');
    await bounded(exited, 10_000, 'the killed child to exit');
    assert.match(stdout, /^READY rt-new$/m, 'the child was using the new pair');
    // Killed on the near side of the durability line, or the far side of it.
    if (failFirst) {
      assert.match(stdout, /Token refreshed for account "a" \(persistence pending\)/);
      assert.doesNotMatch(stdout, /Token persisted/);
    } else {
      assert.match(stdout, /Token persisted for "a"/);
    }
    const onDisk = JSON.parse(await readFile(path, 'utf8')).accounts[0];
    assert.equal(onDisk.refreshToken, failFirst ? 'rt-old' : 'rt-new');
  });
}

// T1-R2-1: a rotation of an `importFrom` entry (no inline refresh token) has no
// token baseline. Its write goes only onto a row that still has none and the
// same source mode; a sign-in or a long-lived login made meanwhile is kept.
test('a rotation of an importFrom entry never overwrites a credential installed meanwhile', async () => {
  const { applyRefreshedTokens } = await import('../src/account-pairing.js');
  const row = { id: 'a-id', importFrom: '~/.claude/.credentials.json' };
  const pending = pendingRotation(undefined, rotationBaseline(row), { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: 2 });
  assert.deepEqual(pending.noInline, { importFrom: '~/.claude/.credentials.json', longLived: false });
  assert.deepEqual([...pending.accept], ['rt-1']);

  const untouched = { id: 'a-id', importFrom: '~/.claude/.credentials.json' };
  assert.equal(applyRefreshedTokens(untouched, pending), true);
  // Its own earlier write is no obstacle either.
  assert.equal(applyRefreshedTokens({ ...untouched }, pendingRotation(pending, rotationBaseline(row), { refreshToken: 'rt-2' })), true);

  const longLived = { id: 'a-id', accessToken: 'year', longLived: true };
  assert.equal(applyRefreshedTokens(longLived, pending), false);
  assert.deepEqual(longLived, { id: 'a-id', accessToken: 'year', longLived: true });
  const signedIn = { id: 'a-id', importFrom: '~/.claude/.credentials.json', refreshToken: 'rt-signin' };
  assert.equal(applyRefreshedTokens(signedIn, pending), false);
  const delegatedElsewhere = { id: 'a-id', importFrom: '/other/file.json' };
  assert.equal(applyRefreshedTokens(delegatedElsewhere, pending), false);
});

// ── the server's token persistence (createTokenPersistence) on a real file ────

/** A config file with `accounts`, TEAMCLAUDE_CONFIG pointing at it for the test. */
async function configFile(t, accounts) {
  const dir = await mkdtemp(join(tmpdir(), 'tc-persistence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'teamclaude.json');
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = path;
  t.after(() => { if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = prev; });
  await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'k' }, upstreamProxy: false, accounts }));
  return { path, read: async () => JSON.parse(await readFile(path, 'utf8')) };
}

/** Wait on the writer's own signal until nothing is pending, including a write
 * that settling one save started (an adoption writes the adopted row back). */
async function writerSettled(/** @type {any} */ writer) {
  const settled = (async () => { while (writer.pendingKeys().length > 0) await writer.idle(); })();
  await bounded(settled, 10_000, 'the writer to settle');
}

/** Reject with `what` if `promise` has not settled within `ms` (a bound, not a schedule). */
function bounded(/** @type {Promise<any>} */ promise, /** @type {number} */ ms, /** @type {string} */ what) {
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** A retry sleep the test releases: `parked()` resolves with the release of the
 * next retry once the writer has gone to sleep for it (no clock involved). */
function retryGate() {
  /** @type {(() => void)[]} */
  const parked = [];
  /** @type {(() => void)|null} */
  let notify = null;
  return {
    sleep: () => new Promise((resolve) => { parked.push(() => resolve(undefined)); notify?.(); notify = null; }),
    async parked() {
      const next = (async () => { while (!parked.length) await new Promise((resolve) => { notify = () => resolve(undefined); }); })();
      await bounded(next, 10_000, 'the writer to park a retry');
      return /** @type {() => void} */ (parked.shift());
    },
    /** Cleanup: let every parked retry go, so nothing is left waiting. */
    releaseAll() { for (const release of parked.splice(0)) release(); },
  };
}

/** A server-shaped setup: in-memory config rows, a manager built from them, the persistence. */
async function persistenceFor(rows, { reload = async () => {}, log = () => {}, writerOptions = {} } = {}) {
  const { createTokenPersistence } = await import('../src/account-pairing.js');
  const config = { accounts: rows.map(r => ({ ...r })) };
  // Outcomes decided by the save, never by a slow disk outlasting the publish wait.
  const am = new AccountManager(config.accounts, 0.98, { refreshFn: async () => ({ ...NEW }), tokenPublishWaitMs: 600_000 });
  const persistence = createTokenPersistence({ accountManager: am, config, reload, log, writerOptions });
  am.setTokenPersister((account, tokens, info) => persistence.persist(account, tokens, info));
  am.onTokenSuperseded((account) => persistence.superseded(account));
  am.onTokenRefresh((idx, tokens, info) => { if (!info) persistence.installed(idx, tokens); });
  return { am, config, persistence };
}

const OLD_ROW = { id: 'a-id', name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-old', expiresAt: Date.now() - 1000 };

// T2-R1-1: tokens installed outside a grant (the store, a reload) used to be
// written against their own value as baseline, so the disk row holding the old
// token refused them and they were never saved.
test('tokens installed through the listener are saved over the row that holds the old token', async (t) => {
  const file = await configFile(t, [OLD_ROW]);
  const { am, persistence } = await persistenceFor([OLD_ROW]);
  am.updateAccountTokens(0, { accessToken: 'at-S', refreshToken: 'rt-S', expiresAt: Date.now() + 3_600_000 });
  await writerSettled(persistence.writer);
  const row = (await file.read()).accounts[0];
  assert.equal(row.refreshToken, 'rt-S', 'the write landed');
  assert.equal(row.accessToken, 'at-S');
});

test('the baseline is copied when the rotation begins, not read off a row that has moved on', () => {
  const row = { refreshToken: 'rt-0' };
  const baseline = rotationBaseline(row);
  row.refreshToken = 'rt-S'; // syncRefreshedTokens, before the writer asks for the value
  const pending = pendingRotation(undefined, baseline, { refreshToken: 'rt-S' });
  assert.deepEqual([...pending.accept].sort(), ['rt-0', 'rt-S']);
  // With no row at all, the token the grant was sent with is the baseline.
  assert.deepEqual(rotationBaseline(null, 'rt-sent'), { from: ['rt-sent'], noInline: null });
});

// T2-R1-2: a superseded rotation drops the minted pair; the account takes the
// disk row's credential directly, even one that expires sooner than the pair it
// held (a reload's staleness rule would have kept the retired pair).
test('after a superseded save the account holds the disk row\'s credential, not the retired pair', async (t) => {
  const signedIn = { ...OLD_ROW, accessToken: 'at-signin', refreshToken: 'rt-signin', expiresAt: Date.now() + 60_000 };
  await configFile(t, [signedIn]);
  let reloads = 0;
  const { am, persistence } = await persistenceFor([{ ...OLD_ROW, expiresAt: Date.now() + 120_000 }], { reload: async () => { reloads += 1; } });
  am.accounts[0].expiresAt = Date.now() - 1000; // due for renewal now
  await logged(() => am.ensureTokenFresh(0));
  // The adopted credential is written back onto its own row: let that settle.
  await writerSettled(persistence.writer);
  assert.equal(am.accounts[0].refreshToken, 'rt-signin');
  assert.equal(am.accounts[0].credential, 'at-signin');
  assert.equal(reloads, 0, 'taken by entry id, not through a reload');
});

// Lead ruling: no disk row of the id while the account is still in the fleet
// does not drop the pair. It is published with the save pending, said once,
// and retried; an account removed from the fleet is dropped.
test('no disk row for an account still in the fleet: published pending, said once, retried until it leaves', async (t) => {
  await configFile(t, [{ ...OLD_ROW, id: 'other-id', name: 'other' }]);
  /** @type {string[]} */
  const errors = [];
  const gate = retryGate();
  t.after(() => gate.releaseAll());
  const { am, persistence } = await persistenceFor([OLD_ROW], {
    log: (line) => errors.push(line),
    writerOptions: { log: () => {}, sleep: gate.sleep },
  });
  await logged(() => am.ensureTokenFresh(0));
  assert.equal(am.accounts[0].refreshToken, 'rt-new', 'the minted pair is kept');
  assert.ok(am.accounts[0]._persistPending, 'its save is pending');
  (await gate.parked())();
  const releaseNext = await gate.parked();
  assert.deepEqual(persistence.writer.pendingKeys(), [am.accounts[0]], 'still being retried');
  assert.equal(errors.filter(l => /ERROR: the refreshed token of "a" cannot be saved: no row/.test(l)).length, 1, errors.join('\n'));
  // Removed from the fleet: the next attempt drops it.
  const account = am.accounts[0];
  am.removeAccount(0);
  releaseNext();
  await writerSettled(persistence.writer);
  assert.equal(account._persistPending ?? null, null);
});

// T2-R1-5: the directory fsync after a landed rename is best effort.
test('a directory that cannot be synced warns once and the write still counts as committed', async (t) => {
  const file = await configFile(t, [OLD_ROW]);
  const fsp = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { stat } = await import('node:fs/promises');
  const realOpen = fsp.open;
  t.mock.method(fsp, 'open', async (/** @type {any} */ target, /** @type {any} */ flags, /** @type {any} */ mode) => {
    const handle = await realOpen(target, flags, mode);
    if (flags === 'r' && (await stat(target)).isDirectory()) {
      return { sync: async () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); }, close: () => handle.close() };
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  /** @type {string[]} */
  const warnings = [];
  const orig = console.error;
  console.error = (...args) => { warnings.push(args.join(' ')); };
  try {
    const cfg = await import('../src/config.js');
    const outcomes = [];
    for (const token of ['rt-1', 'rt-2']) {
      outcomes.push(await cfg.atomicConfigUpdate((config) => { config.accounts[0].refreshToken = token; }).then(() => 'committed', (err) => `failed: ${err.message}`));
    }
    assert.deepEqual(outcomes, ['committed', 'committed']);
  } finally {
    console.error = orig;
  }
  assert.equal((await file.read()).accounts[0].refreshToken, 'rt-2');
  const syncWarnings = warnings.filter(l => /Could not sync the directory .* \(ENOTSUP\)/.test(l));
  assert.equal(syncWarnings.length, 1, warnings.join('\n'));
});

/** A server-shaped setup whose writer retries only when the test says so. The
 * lock wait stays short: a holder the test forgets to release costs seconds. */
async function latePersistence(t, { publishWaitMs }) {
  const { createTokenPersistence } = await import('../src/account-pairing.js');
  const config = { accounts: [{ ...OLD_ROW }] };
  const am = new AccountManager(config.accounts, 0.98, { refreshFn: async () => ({ ...NEW }), tokenPublishWaitMs: publishWaitMs });
  const gate = retryGate();
  t.after(() => gate.releaseAll());
  const state = { reloads: 0 };
  const persistence = createTokenPersistence({
    accountManager: am, config, log: () => {}, reload: async () => { state.reloads += 1; },
    writerOptions: { log: () => {}, sleep: gate.sleep },
  });
  am.setTokenPersister((account, tokens, info) => persistence.persist(account, tokens, info));
  am.onTokenSuperseded((account) => persistence.superseded(account));
  am.onTokenRefresh((idx, tokens, info) => { if (!info) persistence.installed(idx, tokens); });
  const prevWait = process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS;
  process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS = '3000';
  t.after(() => { if (prevWait === undefined) delete process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS; else process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS = prevWait; });
  return { am, persistence, gate, state };
}

/** Hold the config lock as another live process would; released by the test or, whatever happens, after it. */
function holdLock(t, /** @type {string} */ path) {
  const lockPath = `${path}.lock`;
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
  const release = () => { try { unlinkSync(lockPath); } catch { /* released already */ } };
  t.after(release);
  return release;
}

const SIGNED_IN = { ...OLD_ROW, accessToken: 'at-signin', refreshToken: 'rt-signin', expiresAt: Date.now() + 60_000 };
const configWith = (/** @type {any[]} */ accounts) => JSON.stringify({ proxy: { port: 1, apiKey: 'k' }, upstreamProxy: false, accounts });

test('a save queued behind the config lock past the publish wait that finds a sign-in hands the account the winning credential', async (t) => {
  const file = await configFile(t, [OLD_ROW]);
  const { am, persistence, state } = await latePersistence(t, { publishWaitMs: 0 });
  // Another process holds the config lock: the save waits behind it. The
  // sign-in is on disk before the save gets there (if the short lock wait ran
  // out first, the save would still meet it).
  const release = holdLock(t, file.path);
  await writeFile(file.path, configWith([SIGNED_IN]));
  await logged(() => am.ensureTokenFresh(0));
  assert.equal(am.accounts[0].refreshToken, 'rt-new', 'published past the wait, its save still queued');
  const marker = am.accounts[0]._persistPending;
  assert.ok(marker);
  const lines = await logged(async () => {
    release();
    // The manager's reaction to `final` (the adoption) was registered first.
    await bounded(marker.final, 10_000, 'the save to settle');
    await writerSettled(persistence.writer);
  });
  assert.equal(am.accounts[0].refreshToken, 'rt-signin');
  assert.equal(am.accounts[0].credential, 'at-signin', 'the winning credential, though it expires sooner');
  assert.equal(am.accounts[0]._persistPending ?? null, null);
  assert.equal(state.reloads, 0);
  assert.ok(lines.some(l => /Discarding refresh result for "a" — the config holds a different credential \(found after it was published\)/.test(l)), lines.join('\n'));
  assert.equal((await file.read()).accounts[0].refreshToken, 'rt-signin', 'the sign-in is kept on disk');
});

test('a save retried after a failed first attempt that finds a sign-in hands the account the winning credential', { skip: process.getuid?.() === 0 }, async (t) => {
  const file = await configFile(t, [OLD_ROW]);
  const { dirname } = await import('node:path');
  const dir = dirname(file.path);
  const { am, persistence, gate } = await latePersistence(t, { publishWaitMs: 600_000 });
  chmodSync(dir, 0o500); // the first attempt cannot write: EACCES
  t.after(() => { try { chmodSync(dir, 0o700); } catch { /* removed already */ } });
  const quiet = console.error;
  console.error = () => {};
  try {
    await logged(() => am.ensureTokenFresh(0));
  } finally {
    console.error = quiet;
    chmodSync(dir, 0o700);
  }
  assert.equal(am.accounts[0].refreshToken, 'rt-new', 'published, its save pending');
  const marker = am.accounts[0]._persistPending;
  assert.ok(marker);
  await writeFile(file.path, configWith([SIGNED_IN]));
  await logged(async () => {
    (await gate.parked())();
    await bounded(marker.final, 10_000, 'the save to settle');
    await writerSettled(persistence.writer);
  });
  assert.equal(am.accounts[0].refreshToken, 'rt-signin');
  assert.equal(am.accounts[0].credential, 'at-signin');
  assert.equal((await file.read()).accounts[0].refreshToken, 'rt-signin');
});

test('a late superseded save leaves memory alone once the account has moved on', async (t) => {
  const file = await configFile(t, [OLD_ROW]);
  const { am, persistence } = await latePersistence(t, { publishWaitMs: 0 });
  const release = holdLock(t, file.path);
  await writeFile(file.path, configWith([SIGNED_IN]));
  await logged(() => am.ensureTokenFresh(0));
  const marker = am.accounts[0]._persistPending;
  assert.ok(marker);
  // Memory moves on before the save lands (the credential store, say).
  am.updateAccountTokens(0, { accessToken: 'at-store', refreshToken: 'rt-store', expiresAt: Date.now() + 3_600_000 });
  const lines = await logged(async () => {
    release();
    await bounded(marker.final, 10_000, 'the save to settle');
    await writerSettled(persistence.writer);
  });
  assert.equal(am.accounts[0].refreshToken, 'rt-store', 'memory keeps what it moved on to');
  assert.ok(lines.some(l => /A late save for "a" found a different credential in the config; the account has moved on since/.test(l)), lines.join('\n'));
});
