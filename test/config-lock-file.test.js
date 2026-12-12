import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, writeFile, utimes } from 'node:fs/promises';
import { chmodSync, mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The staleness window from src/config.js's documented lock protocol. Restated
// here rather than imported: this file is the protocol's test, so it should
// fail if that constant moves without the contract being reconsidered.
const LOCK_STALE_MS = 10_000;

// The server (token refresh), the CLI (login/import/priority/...) and a GUI
// client all rewrite the config with a temp+rename. Two of them racing keep only
// the later write, and the edit that is lost is as likely as not a freshly
// rotated refresh token — which costs a re-login. Writers therefore hold an
// advisory lock file, `<config>.lock`, across the read-modify-write. These pin
// the protocol other clients interoperate with: an exclusive, whole publish of
// a JSON body of {pid, at, token}, a live holder never broken, a dead one broken
// at once, age only for a pid that cannot be judged, removal only of the file
// judged, and a bounded wait after which the writer writes without the lock,
// with one warning naming the recorded owner.

// `lockWaitMs` is the wait budget for the run, when a test's assertions depend
// on it: a test that must observe a release before the budget runs out gets a
// budget no scheduler stall can exhaust; a test of the budget itself gets a
// short one, so it is fast and its lower bound is the only timing it asserts.
async function withConfigDir(fn, { lockWaitMs = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tc-lock-'));
  const prev = process.env.TEAMCLAUDE_CONFIG;
  const prevWait = process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS;
  const path = join(dir, 'teamclaude.json');
  process.env.TEAMCLAUDE_CONFIG = path;
  if (lockWaitMs != null) process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS = String(lockWaitMs);
  else delete process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS;
  try {
    const cfg = await import('../src/config.js');
    await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [] }));
    await fn({ dir, cfg, path, lockPath: `${path}.lock` });
  } finally {
    if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG;
    else process.env.TEAMCLAUDE_CONFIG = prev;
    if (prevWait === undefined) delete process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS;
    else process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS = prevWait;
  }
}

// The give-up warning is the one observable difference between a write that
// waited for the holder and one that wrote around it.
function captureBypassWarnings() {
  const warnings = [];
  const origError = console.error;
  console.error = (...args) => {
    const line = args.join(' ');
    if (/is still held by another process|Cannot create .*\.lock|was replaced while/.test(line)) warnings.push(line);
    else origError(...args);
  };
  return { warnings, restore: () => { console.error = origError; } };
}

const readJson = async (path) => JSON.parse(await readFile(path, 'utf-8'));

// A pid that no process has: a child that has already exited.
async function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise(resolve => child.on('exit', resolve));
  return child.pid;
}

test('two concurrent atomicConfigUpdate calls both land', async () => {
  await withConfigDir(async ({ dir, cfg, path }) => {
    await Promise.all([
      cfg.atomicConfigUpdate(config => { config.first = 1; }),
      cfg.atomicConfigUpdate(config => { config.second = 2; }),
    ]);
    const on = await readJson(path);
    assert.equal(on.first, 1);
    assert.equal(on.second, 2);
    assert.deepEqual(await readdir(dir), ['teamclaude.json'], 'no lock or temp file remains');
  });
});

test('a live holder is never broken by its age: past the budget the writer writes around it, once, and leaves it', async () => {
  await withConfigDir(async ({ cfg, path, lockPath }) => {
    // Old by a minute, and the pid is alive (ours): a slow holder, not a dead one.
    const body = JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 });
    await writeFile(lockPath, body);
    const { warnings, restore } = captureBypassWarnings();
    try { await cfg.saveConfig({ fresh: true }); } finally { restore(); }
    assert.deepEqual(await readJson(path), { fresh: true }, 'the write still landed');
    assert.equal(warnings.length, 1, 'given up on, not broken: ' + warnings.join('\n'));
    assert.match(warnings[0], new RegExp(`still held by another process after \\d+ms; writing the config without it \\(pid ${process.pid}, recorded in it; check what that process is before deleting the file by hand\\)`));
    assert.equal(await readFile(lockPath, 'utf-8'), body, 'the live holder\'s lock is left alone');
  }, { lockWaitMs: 200 });
});

test('a fresh lock whose pid is dead is broken', async () => {
  await withConfigDir(async ({ dir, cfg, path, lockPath }) => {
    await writeFile(lockPath, JSON.stringify({ pid: await deadPid(), at: Date.now() }));
    const { warnings, restore } = captureBypassWarnings();
    try { await cfg.saveConfig({ fresh: true }); } finally { restore(); }
    assert.deepEqual(warnings, [], 'a dead holder\'s lock is broken, not waited out and bypassed');
    assert.deepEqual(await readJson(path), { fresh: true });
    assert.deepEqual(await readdir(dir), ['teamclaude.json']);
  });
});

/** Reject with `what` if `promise` has not settled within `ms`: a bound on a
 * readiness wait, so a missing signal fails the test instead of hanging it. */
function bounded(promise, ms, what) {
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

test('a live lock held by another process delays the write until it is released', async () => {
  // Event-driven throughout: the holder says when it has the lock, the writer
  // is seen to reach the contention path (its exclusive create answered
  // EEXIST), and only then is the holder told to let go. The budget is far
  // longer than any of that, and short enough that a failure costs seconds.
  await withConfigDir(async ({ dir, cfg, path, lockPath }) => {
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const holder = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const fd = fs.openSync(process.argv[1], 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      process.stdout.write('locked\\n');
      process.stdin.once('data', () => { fs.unlinkSync(process.argv[1]); process.exit(0); });
    `, lockPath], { stdio: ['pipe', 'pipe', 'inherit'] });
    // Registered at spawn, so an early exit or a spawn error is seen at once.
    const exited = new Promise((resolve) => { holder.on('exit', (code) => resolve(code)); });
    const ready = new Promise((resolve, reject) => {
      holder.stdout.once('data', resolve);
      holder.once('error', reject);
      holder.once('exit', (code) => reject(new Error(`holder exited (${code}) before taking the lock`)));
    });
    const realLink = fs.linkSync;
    /** @type {() => void} */
    let onContention = () => {};
    const contended = new Promise((resolve) => { onContention = () => resolve(undefined); });
    const { warnings, restore } = captureBypassWarnings();
    try {
      await bounded(ready, 10_000, 'the holder to take the lock');
      mock.method(fs, 'linkSync', (/** @type {any} */ src, /** @type {any} */ dst) => {
        try {
          return realLink(src, dst);
        } catch (err) {
          if (dst === lockPath && /** @type {any} */ (err).code === 'EEXIST') onContention();
          throw err;
        }
      });
      syncBuiltinESMExports();
      const write = cfg.saveConfig({ fresh: true });
      await bounded(contended, 10_000, 'the writer to meet the held lock');
      // While the holder has the lock, the write has not happened.
      assert.deepEqual(await readJson(path), { proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [] }, 'the write waited for the holder');
      holder.stdin.write('go\n');
      await bounded(write, 10_000, 'the write after the release');
      assert.equal(await bounded(exited, 10_000, 'the holder to exit'), 0, 'the holder unlinked its own lock; nobody removed it from under it');
    } finally {
      restore();
      mock.restoreAll();
      syncBuiltinESMExports();
      // Only a holder still running after a failure is killed; a successful
      // one has already exited above.
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
    }
    assert.deepEqual(warnings, [], 'the write went through on the release, not by giving up on the lock');
    assert.deepEqual(await readJson(path), { fresh: true });
    assert.deepEqual(await readdir(dir), ['teamclaude.json']);
  }, { lockWaitMs: 5_000 });
});
test('the lock is released after a success and after a throwing mutator', async () => {
  await withConfigDir(async ({ dir, cfg, path }) => {
    await cfg.atomicConfigUpdate(config => { config.ok = true; });
    assert.deepEqual(await readdir(dir), ['teamclaude.json'], 'released after success');

    await assert.rejects(cfg.atomicConfigUpdate(() => { throw new Error('boom'); }), /boom/);
    assert.deepEqual(await readdir(dir), ['teamclaude.json'], 'released after a throw');
    assert.equal((await readJson(path)).ok, true, 'the failed update wrote nothing');

    // And the next writer is not held up by anything the failure left behind.
    const { warnings, restore } = captureBypassWarnings();
    try { await cfg.saveConfig({ after: true }); } finally { restore(); }
    assert.deepEqual(warnings, [], 'nothing left behind was waited out');
    assert.deepEqual(await readJson(path), { after: true });
  });
});

test('a lock whose pid cannot be judged is broken by its age, and only then', async () => {
  await withConfigDir(async ({ dir, cfg, path, lockPath }) => {
    // No pid at all: only `at` can say whether the holder is gone.
    await writeFile(lockPath, JSON.stringify({ at: Date.now() - LOCK_STALE_MS - 1_000 }));
    const { warnings, restore } = captureBypassWarnings();
    try { await cfg.saveConfig({ fresh: true }); } finally { restore(); }
    assert.deepEqual(warnings, [], 'broken, not written around');
    assert.deepEqual(await readJson(path), { fresh: true });
    assert.deepEqual(await readdir(dir), ['teamclaude.json'], 'the old unjudgeable lock is gone');

    const young = JSON.stringify({ at: Date.now() });
    await writeFile(lockPath, young);
    const second = captureBypassWarnings();
    try { await cfg.saveConfig({ again: true }); } finally { second.restore(); }
    assert.equal(second.warnings.length, 1, 'a young one is waited on and written around: ' + second.warnings.join('\n'));
    assert.match(second.warnings[0], /no owner pid recorded in it/);
    assert.equal(await readFile(lockPath, 'utf-8'), young, 'and not broken');
  }, { lockWaitMs: 200 });
});

// A lock published by this module never exists without its whole record: it is
// written to a temp file and linked into place. The check runs at the link
// itself, the only moment the lock's name can appear.
test('a lock file appears only with its complete owner record', async () => {
  await withConfigDir(async ({ dir, cfg, path, lockPath }) => {
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const realLink = fs.linkSync;
    /** @type {string[]} */
    const seenAtLink = [];
    mock.method(fs, 'linkSync', (/** @type {string} */ src, /** @type {string} */ dst) => {
      assert.equal(fs.existsSync(dst), false, 'the name does not exist before the link');
      seenAtLink.push(fs.readFileSync(src, 'utf8'));
      return realLink(src, dst);
    });
    syncBuiltinESMExports();
    /** @type {string|undefined} */
    let lockDuringUpdate;
    try {
      await cfg.atomicConfigUpdate(async () => { lockDuringUpdate = await readFile(lockPath, 'utf-8'); });
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(seenAtLink.length, 1);
    const record = JSON.parse(seenAtLink[0]);
    assert.equal(record.pid, process.pid);
    assert.equal(typeof record.at, 'number');
    assert.match(record.token, /^[0-9a-f]{16}$/);
    assert.equal(lockDuringUpdate, seenAtLink[0], 'the published lock is exactly that record');
    assert.ok((await readJson(path)) && (await readdir(dir)).every(name => name === 'teamclaude.json'), 'no lock or temp file remains');
  });
});

test('publishing a lock that is held fails with EEXIST and leaves the holder and no temp file', async () => {
  await withConfigDir(async ({ dir, cfg, lockPath }) => {
    const body = JSON.stringify({ pid: process.pid, at: Date.now() });
    writeFileSync(lockPath, body);
    assert.throws(() => cfg.publishLockFile(lockPath, '{"pid":1}'), (/** @type {any} */ err) => err.code === 'EEXIST');
    assert.equal(await readFile(lockPath, 'utf-8'), body);
    assert.deepEqual((await readdir(dir)).sort(), ['teamclaude.json', 'teamclaude.json.lock']);
  });
});

test('on a filesystem without hard links the lock falls back to an exclusive create', async () => {
  await withConfigDir(async ({ dir, cfg, lockPath }) => {
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); });
    syncBuiltinESMExports();
    try {
      cfg.publishLockFile(lockPath, '{"pid":1,"at":2,"token":"t"}');
      assert.equal(await readFile(lockPath, 'utf-8'), '{"pid":1,"at":2,"token":"t"}');
      assert.throws(() => cfg.publishLockFile(lockPath, 'x'), (/** @type {any} */ err) => err.code === 'EEXIST');
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual((await readdir(dir)).sort(), ['teamclaude.json', 'teamclaude.json.lock'], 'no temp file remains');
  });
});

test('release leaves a successor\'s lock in place', async () => {
  await withConfigDir(async ({ cfg, lockPath }) => {
    const successor = JSON.stringify({ pid: process.pid, at: Date.now(), token: 'successor' });
    const lines = [];
    const origError = console.error;
    console.error = (...args) => { lines.push(args.join(' ')); };
    try {
      await cfg.atomicConfigUpdate(() => {
        unlinkSync(lockPath);
        writeFileSync(lockPath, successor, { flag: 'wx' });
      });
    } finally {
      console.error = origError;
    }
    assert.equal(await readFile(lockPath, 'utf-8'), successor, 'the successor\'s lock survives our release');
    assert.ok(lines.some(line => /was replaced while this process held it/.test(line)), lines.join('\n'));
  });
});

test('a lock that stays held past the wait budget is written around with one warning, and left in place', async () => {
  // A short budget: what is asserted is that the writer waited at least that
  // long and then gave up with one warning. How much later it actually ran is
  // the scheduler's, not the code's, so no upper bound.
  await withConfigDir(async ({ cfg, path, lockPath }) => {
    const body = JSON.stringify({ pid: process.pid, at: Date.now() });
    await writeFile(lockPath, body);
    const { warnings, restore } = captureBypassWarnings();
    try {
      const started = Date.now();
      await cfg.saveConfig({ fresh: true });
      const waited = Date.now() - started;
      assert.ok(waited >= 200, `gave up no sooner than the budget (waited ${waited}ms)`);
    } finally {
      restore();
    }
    assert.deepEqual(await readJson(path), { fresh: true }, 'the write still landed');
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings[0], /teamclaude\.json\.lock is still held by another process after \d+ms; writing the config without it/);
    assert.equal(await readFile(lockPath, 'utf-8'), body, 'the other holder\'s lock was not touched');
  }, { lockWaitMs: 200 });
});

test('loadConfigEnsuringIds takes no lock on a file that carries every id', async () => {
  await withConfigDir(async ({ cfg, path, lockPath }) => {
    await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [{ id: 'a-id', name: 'a', type: 'apikey', apiKey: 'k' }] }));
    const body = { pid: process.pid, at: Date.now() };
    await writeFile(lockPath, JSON.stringify(body));
    const { warnings, restore } = captureBypassWarnings();
    let config;
    try { config = await cfg.loadConfigEnsuringIds(); } finally { restore(); }
    assert.deepEqual(warnings, []);
    assert.deepEqual(config.accounts.map((/** @type {any} */ a) => a.id), ['a-id']);
    assert.deepEqual(await readJson(lockPath), body, 'the other holder\'s lock was not touched');
  }, { lockWaitMs: 200 });
});

test('a waiter that judged a lock stale does not remove the fresh lock a faster waiter has since taken', async () => {
  // Two waiters find a dead holder's lock. A breaks it and takes the lock; B,
  // which had already judged the old lock stale, must not then unlink A's. The
  // interleaving is forced at the one point where B has read the stale lock but
  // not yet acted: B's liveness probe of the dead pid. There, this test plays
  // out all of A (break the stale lock, take a fresh one) before B resumes.
  await withConfigDir(async ({ cfg, lockPath }) => {
    const dead = await deadPid();
    writeFileSync(lockPath, JSON.stringify({ pid: dead, at: Date.now() }));
    // A is a live process that holds the lock and never lets go within the test.
    const holder = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'inherit'] });
    const aBody = { pid: holder.pid, at: Date.now() };
    let lockAfter;
    const realKill = process.kill;
    let interleaved = false;
    mock.method(process, 'kill', (pid, signal) => {
      if (pid === dead && !interleaved) {
        interleaved = true;
        unlinkSync(lockPath);
        writeFileSync(lockPath, JSON.stringify(aBody), { flag: 'wx' });
      }
      return realKill(pid, signal);
    });
    let lockDuringUpdate;
    const { warnings, restore } = captureBypassWarnings();
    try {
      await cfg.atomicConfigUpdate(async () => {
        lockDuringUpdate = await readFile(lockPath, 'utf-8').catch(err => err.code);
      });
      // Read before A goes away: once its pid is dead the lock is fair game.
      lockAfter = await readFile(lockPath, 'utf-8');
    } finally {
      restore();
      mock.restoreAll();
      holder.kill();
      await new Promise(resolve => holder.on('exit', resolve));
    }
    assert.ok(interleaved, 'the interleaving point was reached');
    assert.equal(lockDuringUpdate, JSON.stringify(aBody), 'A\'s fresh lock was left standing, not unlinked by B');
    assert.equal(lockAfter, JSON.stringify(aBody));
    assert.equal(warnings.length, 1, 'B waited out the live holder and gave up once: ' + warnings.join('\n'));
  }, { lockWaitMs: 200 });
});

test('a steal guard left by a crashed waiter does not block breaking a stale lock', async () => {
  await withConfigDir(async ({ dir, cfg, path, lockPath }) => {
    writeFileSync(lockPath, JSON.stringify({ pid: await deadPid(), at: Date.now() }));
    const guardPath = `${lockPath}.steal`;
    writeFileSync(guardPath, '');
    const old = new Date(Date.now() - 60_000);
    await utimes(guardPath, old, old);
    const { warnings, restore } = captureBypassWarnings();
    try { await cfg.saveConfig({ fresh: true }); } finally { restore(); }
    assert.deepEqual(warnings, [], 'recovered without bypassing the lock');
    assert.deepEqual(await readJson(path), { fresh: true });
    assert.deepEqual(await readdir(dir), ['teamclaude.json'], 'neither lock nor guard remains');
  }, { lockWaitMs: 5_000 });
});

test('a stale lock that cannot be removed falls back to the wait budget instead of spinning', async () => {
  // A non-empty directory at the lock path reads as garbled and old (stale) but
  // unlink refuses it, as it would a stale lock owned by another user in a
  // sticky directory. The waiter must give up at the budget, not retry forever.
  await withConfigDir(async ({ cfg, path, lockPath }) => {
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'keep'), '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const { warnings, restore } = captureBypassWarnings();
    try { await cfg.saveConfig({ fresh: true }); } finally { restore(); }
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.deepEqual(await readJson(path), { fresh: true }, 'the write still landed');
    assert.deepEqual(await readdir(lockPath), ['keep'], 'the unremovable lock was left alone');
  }, { lockWaitMs: 200 });
});

test('a waiter does not break a stale lock while another waiter holds the break guard', async () => {
  // The other breaker appears at the moment this waiter has judged the lock
  // stale: the guard, not the re-judge, is what must keep this waiter's hands off.
  await withConfigDir(async ({ cfg, lockPath }) => {
    const dead = await deadPid();
    const body = { pid: dead, at: Date.now() };
    writeFileSync(lockPath, JSON.stringify(body));
    const realKill = process.kill;
    let interleaved = false;
    mock.method(process, 'kill', (pid, signal) => {
      if (pid === dead && !interleaved) {
        interleaved = true;
        writeFileSync(`${lockPath}.steal`, '', { flag: 'wx' });
      }
      return realKill(pid, signal);
    });
    const { warnings, restore } = captureBypassWarnings();
    try { await cfg.saveConfig({ fresh: true }); } finally { restore(); mock.restoreAll(); }
    assert.ok(interleaved, 'the interleaving point was reached');
    assert.deepEqual(await readJson(lockPath), body, 'the lock was not broken under the other breaker');
    assert.equal(warnings.length, 1, warnings.join('\n'));
  }, { lockWaitMs: 200 });
});

// Two waiters find the same abandoned guard. One removes it and a breaker takes
// a fresh guard; the other, which judged the abandoned one, must not then remove
// the fresh one. Forced at the point where the second waiter has read the
// abandoned guard but not acted: its liveness probe of the guard's dead pid.
test('a waiter that judged a guard abandoned does not remove the fresh guard another breaker has since taken', async () => {
  await withConfigDir(async ({ cfg, lockPath }) => {
    const guardPath = `${lockPath}.steal`;
    const lockBody = JSON.stringify({ pid: await deadPid(), at: Date.now() });
    writeFileSync(lockPath, lockBody);
    const deadGuard = await deadPid();
    writeFileSync(guardPath, JSON.stringify({ pid: deadGuard, at: Date.now() }));
    const fresh = JSON.stringify({ pid: process.pid, at: Date.now(), token: 'other-breaker' });
    const realKill = process.kill;
    let interleaved = false;
    mock.method(process, 'kill', (pid, signal) => {
      if (pid === deadGuard && !interleaved) {
        interleaved = true;
        unlinkSync(guardPath);
        writeFileSync(guardPath, fresh, { flag: 'wx' });
      }
      return realKill(pid, signal);
    });
    const { warnings, restore } = captureBypassWarnings();
    try { await cfg.saveConfig({ fresh: true }); } finally { restore(); mock.restoreAll(); }
    assert.ok(interleaved, 'the interleaving point was reached');
    assert.equal(warnings.length, 1, 'written around after the budget, not by removing the guard: ' + warnings.join('\n'));
    assert.equal(await readFile(guardPath, 'utf-8'), fresh, 'the other breaker\'s guard survives');
    assert.equal(await readFile(lockPath, 'utf-8'), lockBody, 'and nobody broke the lock without the guard');
  }, { lockWaitMs: 200 });
});

// The server's token writes: a write that fails (an I/O error; the lock itself
// no longer refuses) keeps the value and lands it on a retry.
test('a retrying writer keeps a value whose write failed and lands it on a retry', { skip: process.getuid?.() === 0 }, async () => {
  await withConfigDir(async ({ dir, cfg, path }) => {
    chmodSync(dir, 0o500); // the write (and the lock) cannot be created: EACCES
    const log = [];
    let retries = 0;
    const writer = cfg.createRetryingWriter(
      (/** @type {string} */ key, /** @type {string} */ token) => cfg.atomicConfigUpdate(config => { config[key] = token; }),
      {
        log: line => log.push(line),
        // The retry is the mechanism under test, not its pacing: the directory
        // becomes writable at the first retry.
        sleep: async () => { retries += 1; chmodSync(dir, 0o700); },
      },
    );
    const { restore } = captureBypassWarnings();
    try {
      await writer.write('refreshToken', 'rt-2');
    } finally {
      restore();
      chmodSync(dir, 0o700);
    }
    assert.equal(retries, 1);
    assert.equal((await readJson(path)).refreshToken, 'rt-2');
    assert.equal(log.length, 2, log.join('\n'));
    assert.match(log[0], /Could not save refreshToken yet .*kept in memory, retrying/);
    assert.match(log[1], /Saved refreshToken after 1 failed attempt/);
  });
});

// A retry that wakes after the account was signed in again must not put the
// older rotation over the newer credential: under the lock it writes only onto
// a row that still holds the token it rotated from (or one it produced).
for (const relogin of [false, true]) {
  test(`a retried token write ${relogin ? 'skips a row signed in again meanwhile' : 'lands on a row that still holds its baseline'}`, { skip: process.getuid?.() === 0 }, async () => {
    await withConfigDir(async ({ dir, cfg, path }) => {
      const { applyRefreshedTokens } = await import('../src/account-pairing.js');
      const row = { id: 'acc', name: 'a', type: 'oauth', accessToken: 'at-0', refreshToken: 'rt-0', expiresAt: 1 };
      await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [row] }));
      chmodSync(dir, 0o500);
      const writer = cfg.createRetryingWriter(
        (/** @type {string} */ id, /** @type {any} */ pending) => cfg.atomicConfigUpdate(config => {
          const target = config.accounts.find((/** @type {any} */ r) => r.id === id);
          return applyRefreshedTokens(target, pending) ? undefined : cfg.SKIP_WRITE;
        }),
        {
          log: () => {},
          sleep: async () => {
            chmodSync(dir, 0o700);
            // `teamclaude login` commits a new credential under the same id.
            if (relogin) await writeFile(path, JSON.stringify({ proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [{ ...row, accessToken: 'at-new', refreshToken: 'rt-relogin' }] }));
          },
        },
      );
      const { restore } = captureBypassWarnings();
      try {
        await writer.write('acc', { tokens: { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: 2 }, accept: new Set(['rt-0', 'rt-1']), noInline: null });
      } finally {
        restore();
        chmodSync(dir, 0o700);
      }
      const onDisk = (await readJson(path)).accounts[0];
      assert.equal(onDisk.refreshToken, relogin ? 'rt-relogin' : 'rt-1');
      assert.equal(onDisk.accessToken, relogin ? 'at-new' : 'at-1');
    });
  });
}

test('applyRefreshedTokens writes only onto a row descended from the rotation', async () => {
  const { applyRefreshedTokens } = await import('../src/account-pairing.js');
  const tokens = { accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: 3 };
  const accept = new Set(['rt-0', 'rt-1', 'rt-2']);
  for (const held of ['rt-0', 'rt-1', 'rt-2']) {
    const row = { refreshToken: held };
    assert.equal(applyRefreshedTokens(row, { tokens, accept }), true, held);
    assert.equal(row.refreshToken, 'rt-2');
  }
  const newer = { refreshToken: 'rt-relogin', accessToken: 'at-relogin' };
  assert.equal(applyRefreshedTokens(newer, { tokens, accept }), false);
  assert.deepEqual(newer, { refreshToken: 'rt-relogin', accessToken: 'at-relogin' });
  // A rotation that started from a row with no inline token (importFrom) goes
  // only onto a row that still has none and the same source mode.
  const noInline = { importFrom: '~/.claude/.credentials.json', longLived: false };
  const delegated = { importFrom: '~/.claude/.credentials.json' };
  assert.equal(applyRefreshedTokens(delegated, { tokens, accept: new Set(['rt-2']), noInline }), true);
  assert.equal(delegated.refreshToken, 'rt-2');
  const signedIn = { refreshToken: 'rt-relogin' };
  assert.equal(applyRefreshedTokens(signedIn, { tokens, accept: new Set(['rt-2']), noInline }), false);
  const longLived = { accessToken: 'year-token', longLived: true };
  assert.equal(applyRefreshedTokens(longLived, { tokens, accept: new Set(['rt-2']), noInline }), false);
  assert.deepEqual(longLived, { accessToken: 'year-token', longLived: true }, 'a long-lived sign-in is kept');
});

test('a retrying writer drops a pending value its key no longer wants', async () => {
  const cfg = await import('../src/config.js');
  const log = [];
  let wanted = true;
  let attempts = 0;
  const writer = cfg.createRetryingWriter(
    async () => { attempts += 1; throw new Error('EIO'); },
    { log: line => log.push(line), keep: () => wanted, sleep: async () => { wanted = false; } },
  );
  await writer.write('acct', 'tokens');
  assert.equal(attempts, 1, 'no attempt after the key was dropped');
  assert.match(log.at(-1) ?? '', /Dropped the unsaved acct: no longer configured/);
  assert.deepEqual(await writer.flush(100), [], 'nothing left pending');
});

test('flush makes one immediate attempt per pending value and names what it could not save', async () => {
  const cfg = await import('../src/config.js');
  /** @type {Record<string, 'fail'|'ok'|'hang'>} */
  const mode = { a: 'fail', b: 'fail' };
  /** @type {string[]} */
  const saved = [];
  const writer = cfg.createRetryingWriter(
    async (/** @type {string} */ key) => {
      if (mode[key] === 'fail') throw new Error('EIO');
      if (mode[key] === 'hang') return new Promise(() => {});
      saved.push(key);
    },
    // The loops sleep forever: only flush can make the next attempt.
    { log: () => {}, sleep: () => new Promise(() => {}) },
  );
  writer.write('a', 1);
  writer.write('b', 2);
  await new Promise(resolve => setImmediate(resolve));
  mode.a = 'ok';
  mode.b = 'hang';
  const left = await writer.flush(50);
  assert.deepEqual(saved, ['a']);
  assert.deepEqual(left, ['b'], 'a stuck write is reported, and does not hold the flush past its cap');
});

test('a retrying writer writes the newest value last, whatever arrives mid-write', async () => {
  /** @type {string[]} */
  const persisted = [];
  /** @type {(() => void)[]} */
  const gates = [];
  let failNext = true;
  const writer = (await import('../src/config.js')).createRetryingWriter(
    async (/** @type {string} */ _key, /** @type {string} */ value) => {
      await new Promise(resolve => gates.push(() => resolve(undefined)));
      if (failNext) { failNext = false; throw new Error('busy'); }
      persisted.push(value);
    },
    { log: () => {}, sleep: async () => {} },
  );
  const done = writer.write('a', 'v1');
  writer.write('a', 'v2'); // during the first, failing attempt
  gates.shift()?.();
  await new Promise(resolve => setImmediate(resolve));
  writer.write('a', 'v3'); // during the retry
  while (gates.length || persisted.at(-1) !== 'v3') {
    gates.shift()?.();
    await new Promise(resolve => setImmediate(resolve));
  }
  await done;
  assert.equal(persisted.at(-1), 'v3');
  assert.ok(!persisted.includes('v1'), `a superseded value was written: ${persisted.join(',')}`);
});

// The updater is told whether its write goes out under the lock, so a token
// save written around a stuck holder can be reported as such.
test('an updater learns whether it runs under the lock', async () => {
  await withConfigDir(async ({ cfg, lockPath }) => {
    /** @type {boolean[]} */
    const seen = [];
    await cfg.atomicConfigUpdate((_config, info) => { seen.push(info.locked); });
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const { restore } = captureBypassWarnings();
    try {
      await cfg.atomicConfigUpdate((_config, info) => { seen.push(info.locked); });
    } finally { restore(); }
    assert.deepEqual(seen, [true, false]);
  }, { lockWaitMs: 100 });
});

// T1-R3-1: a lock record whose write fails after the temp file was created
// (a full disk, a quota) leaves no temp file, and no lock, behind.
test('a failed owner-record write leaves neither temp file nor lock', async () => {
  await withConfigDir(async ({ dir, cfg, lockPath }) => {
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const realWrite = fs.writeFileSync;
    mock.method(fs, 'writeFileSync', (/** @type {any} */ target, /** @type {any} */ data, /** @type {any} */ opts) => {
      // The file exists by now (created, then the write ran out of space),
      // whether it is written through its descriptor or by name.
      if (typeof target === 'string' && target.endsWith('.tmp')) realWrite(target, '', opts);
      if (typeof target === 'number' || target.endsWith('.tmp')) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      return realWrite(target, data, opts);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => cfg.publishLockFile(lockPath, '{"pid":1}'), (/** @type {any} */ err) => err.code === 'ENOSPC');
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await readdir(dir), ['teamclaude.json']);
  });
});

// CR-7: a dangling symlink at the lock path exists as an entry, but reading it
// says ENOENT. Taken for "released", that sent the acquirer straight back into
// the collision: a synchronous loop that never yielded and never reached the
// budget. It is waited on like any holder that cannot be judged, polled with a
// yield, and written around once the budget runs out.
test('a dangling symlink at the lock path is waited on with a yield, then written around', async () => {
  await withConfigDir(async ({ dir, cfg, path, lockPath }) => {
    const { symlinkSync, readlinkSync } = await import('node:fs');
    symlinkSync(join(dir, 'gone-target'), lockPath);
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const realLink = fs.linkSync;
    let attempts = 0;
    mock.method(fs, 'linkSync', (/** @type {any} */ src, /** @type {any} */ dst) => {
      attempts += 1;
      // A spin would never return to the event loop; cut it off so the test fails instead of hanging.
      if (attempts > 200) throw Object.assign(new Error('spinning'), { code: 'ESPIN' });
      return realLink(src, dst);
    });
    syncBuiltinESMExports();
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 1);
    const { warnings, restore } = captureBypassWarnings();
    try {
      await cfg.saveConfig({ fresh: true });
    } finally {
      clearInterval(ticker);
      restore();
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.ok(attempts < 50, `polled, not spun (${attempts} attempts)`);
    assert.ok(ticks > 0, 'the event loop ran while it waited');
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings[0], /is still held by another process after \d+ms; writing the config without it \(no owner pid recorded in it\)/);
    assert.deepEqual(await readJson(path), { fresh: true });
    assert.equal(readlinkSync(lockPath), join(dir, 'gone-target'), 'the entry was left alone');
  }, { lockWaitMs: 100 });
});
