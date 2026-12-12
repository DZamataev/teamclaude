import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, writeFile, utimes } from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The staleness window from src/config.js's documented lock protocol. Restated
// here rather than imported: this file is the protocol's test, so it should
// fail if that constant moves without the contract being reconsidered.
const LOCK_STALE_MS = 10_000;

// The server (token refresh), the CLI (login/import/priority/...) and a GUI
// client all rewrite the config with a temp+rename. Two of them racing keep only
// the later write, and the edit that is lost is as likely as not a freshly
// rotated refresh token — which costs a re-login. Writers therefore hold an
// advisory lock file, `<config>.lock`, across the read-modify-write. These pin
// the protocol other clients interoperate with: exclusive create, a JSON body
// of {pid, at, token}, a live holder never broken, a dead one broken at once,
// age only for a pid that cannot be judged, removal only of the file judged,
// and a bounded wait that fails the write rather than writing without the lock.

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

// Anything the lock code says about the lock file (a replaced lock, say): a
// write that went through cleanly says nothing.
function captureBypassWarnings() {
  const warnings = [];
  const origError = console.error;
  console.error = (...args) => {
    const line = args.join(' ');
    if (/\.lock\b/.test(line)) warnings.push(line);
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

test('a live holder is never broken by its age: the write fails at the budget and leaves everything as it was', async () => {
  await withConfigDir(async ({ cfg, path, lockPath }) => {
    // Old by a minute, and the pid is alive (ours): a slow holder, not a dead one.
    const body = JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 });
    await writeFile(lockPath, body);
    const before = await readFile(path, 'utf-8');
    let ran = false;
    await assert.rejects(
      cfg.atomicConfigUpdate(() => { ran = true; }),
      (/** @type {any} */ err) => err.code === cfg.CONFIG_LOCK_BUSY && /held by process \d+ .*the config was not written/.test(err.message),
    );
    assert.equal(ran, false, 'the mutator never ran without the lock');
    assert.equal(await readFile(path, 'utf-8'), before, 'the config is untouched');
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

test('a live lock held by another process delays the write until it is released', async () => {
  // A budget no stall of this process can run out: the write below must be
  // seen to wait for the release, never to give up on it.
  await withConfigDir(async ({ dir, cfg, path, lockPath }) => {
    // The other writer: takes the lock exactly as we do, holds it until told
    // to let go (a byte on stdin), and releases. Event-driven rather than
    // timed, so what the test observes is ordering, not the scheduler.
    const holder = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const fd = fs.openSync(process.argv[1], 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      process.stdout.write('locked\\n');
      process.stdin.once('data', () => { fs.unlinkSync(process.argv[1]); process.exit(0); });
    `, lockPath], { stdio: ['pipe', 'pipe', 'inherit'] });
    const exited = new Promise(resolve => holder.on('exit', resolve));
    await new Promise((resolve, reject) => {
      holder.stdout.once('data', resolve);
      holder.once('error', reject);
    });

    const { warnings, restore } = captureBypassWarnings();
    try {
      const write = cfg.saveConfig({ fresh: true });
      // While the holder has the lock, the write has not happened: the file
      // still carries what withConfigDir put there.
      await new Promise(r => setTimeout(r, 100));
      assert.deepEqual(await readJson(path), { proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [] }, 'the write waited for the holder');
      holder.stdin.write('go\n');
      await write;
    } finally {
      restore();
    }
    assert.deepEqual(warnings, [], 'the write went through on the release, not by giving up on the lock');
    assert.deepEqual(await readJson(path), { fresh: true });
    assert.equal(await exited, 0, 'the holder unlinked its own lock; nobody removed it from under it');
    assert.deepEqual(await readdir(dir), ['teamclaude.json']);
  }, { lockWaitMs: 600_000 });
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
    await cfg.saveConfig({ fresh: true });
    assert.deepEqual(await readJson(path), { fresh: true });
    assert.deepEqual(await readdir(dir), ['teamclaude.json'], 'the old unjudgeable lock is gone');

    const young = JSON.stringify({ at: Date.now() });
    await writeFile(lockPath, young);
    await assert.rejects(cfg.saveConfig({ again: true }), (/** @type {any} */ err) => err.code === cfg.CONFIG_LOCK_BUSY);
    assert.equal(await readFile(lockPath, 'utf-8'), young, 'a young one is waited on, not broken');
    assert.deepEqual(await readJson(path), { fresh: true });
  }, { lockWaitMs: 200 });
});

// A writer releases only its own lock. If the file at the lock path is not the
// one it created by then, a later holder's lock is standing there, and removing
// it would let a third writer in beside that holder.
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

test('a lock that stays held past the wait budget fails the write; nothing is written beside it', async () => {
  // A short budget: what is asserted is that the writer waited at least that
  // long and then refused. How much later it actually returned is the
  // scheduler's, not the code's, so no upper bound.
  await withConfigDir(async ({ cfg, path, lockPath }) => {
    const body = JSON.stringify({ pid: process.pid, at: Date.now() });
    await writeFile(lockPath, body);
    const started = Date.now();
    await assert.rejects(cfg.saveConfig({ fresh: true }), (/** @type {any} */ err) => err.code === cfg.CONFIG_LOCK_BUSY && err.configLock === true);
    const waited = Date.now() - started;
    assert.ok(waited >= 200, `gave up no sooner than the budget (waited ${waited}ms)`);
    assert.deepEqual(await readJson(path), { proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [] }, 'nothing was written');
    assert.equal(await readFile(lockPath, 'utf-8'), body, 'the other holder\'s lock was not touched');
  }, { lockWaitMs: 200 });
});

test('a lock that cannot be created for any reason but contention fails the write', { skip: process.getuid?.() === 0 }, async () => {
  await withConfigDir(async ({ dir, cfg, path }) => {
    const before = await readFile(path, 'utf-8');
    chmodSync(dir, 0o500);
    try {
      let ran = false;
      await assert.rejects(
        cfg.atomicConfigUpdate(() => { ran = true; }),
        (/** @type {any} */ err) => err.code === 'EACCES' && err.configLock === true && /the config was not written/.test(err.message),
      );
      assert.equal(ran, false, 'the mutator never ran without the lock');
    } finally {
      chmodSync(dir, 0o700);
    }
    assert.equal(await readFile(path, 'utf-8'), before);
  });
});

// The CLI's side of a busy lock: one line naming the lock, exit 1, config untouched.
test('a CLI write behind a lock held past the budget exits 1 with the lock named, and writes nothing', async () => {
  await withConfigDir(async ({ path, lockPath }) => {
    const body = JSON.stringify({ pid: process.pid, at: Date.now() });
    await writeFile(lockPath, body);
    const before = await readFile(path, 'utf-8');
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url)), 'client', 'add', 'laptop'], {
      env: { ...process.env, TEAMCLAUDE_CONFIG: path, TEAMCLAUDE_CONFIG_LOCK_WAIT_MS: '200' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdout.resume();
    const [code] = await once(child, 'exit');
    assert.equal(code, 1, stderr);
    assert.match(stderr, /^Error: .*teamclaude\.json\.lock has been held by process \d+ .*the config was not written/m);
    assert.doesNotMatch(stderr, /^\s+at /m, 'a refusal, not a stack trace');
    assert.equal(await readFile(path, 'utf-8'), before);
    assert.equal(await readFile(lockPath, 'utf-8'), body);
  });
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
    let outcome;
    try {
      outcome = await cfg.atomicConfigUpdate(async () => {
        lockDuringUpdate = await readFile(lockPath, 'utf-8').catch(err => err.code);
      }).then(() => 'written', (/** @type {any} */ err) => err.code);
      // Read before A goes away: once its pid is dead the lock is fair game.
      lockAfter = await readFile(lockPath, 'utf-8');
    } finally {
      mock.restoreAll();
      holder.kill();
      await new Promise(resolve => holder.on('exit', resolve));
    }
    assert.ok(interleaved, 'the interleaving point was reached');
    assert.equal(outcome, cfg.CONFIG_LOCK_BUSY, 'B waited out the live holder and refused');
    assert.equal(lockDuringUpdate, undefined, 'B never ran its update beside A');
    assert.equal(lockAfter, JSON.stringify(aBody), 'A\'s fresh lock was left standing, not unlinked by B');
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
  }, { lockWaitMs: 600_000 });
});

test('a stale lock that cannot be removed fails the write at the budget instead of spinning', async () => {
  // A non-empty directory at the lock path reads as garbled and old (stale) but
  // unlink refuses it, as it would a stale lock owned by another user in a
  // sticky directory. The waiter must give up at the budget, not retry forever,
  // and must not write beside it.
  await withConfigDir(async ({ cfg, path, lockPath }) => {
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, 'keep'), '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    await assert.rejects(cfg.saveConfig({ fresh: true }), (/** @type {any} */ err) => err.code === cfg.CONFIG_LOCK_BUSY);
    assert.deepEqual(await readJson(path), { proxy: { port: 1, apiKey: 'tc-test' }, upstreamProxy: false, accounts: [] }, 'nothing was written');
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
    try {
      await assert.rejects(cfg.saveConfig({ fresh: true }), (/** @type {any} */ err) => err.code === cfg.CONFIG_LOCK_BUSY);
    } finally { mock.restoreAll(); }
    assert.ok(interleaved, 'the interleaving point was reached');
    assert.deepEqual(await readJson(lockPath), body, 'the lock was not broken under the other breaker');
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
    try {
      await assert.rejects(cfg.saveConfig({ fresh: true }), (/** @type {any} */ err) => err.code === cfg.CONFIG_LOCK_BUSY);
    } finally { mock.restoreAll(); }
    assert.ok(interleaved, 'the interleaving point was reached');
    assert.equal(await readFile(guardPath, 'utf-8'), fresh, 'the other breaker\'s guard survives');
    assert.equal(await readFile(lockPath, 'utf-8'), lockBody, 'and nobody broke the lock without the guard');
  }, { lockWaitMs: 200 });
});

// The server's token writes: a write the lock refuses keeps the value and lands
// once the lock is free, never an older value after a newer one.
test('a retrying writer keeps a refused value and lands it once the lock is free', async () => {
  await withConfigDir(async ({ cfg, path, lockPath }) => {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const log = [];
    let retries = 0;
    const writer = cfg.createRetryingWriter(
      (/** @type {string} */ key, /** @type {string} */ token) => cfg.atomicConfigUpdate(config => { config[key] = token; }),
      {
        log: line => log.push(line),
        // The retry is the mechanism under test, not its pacing: the holder
        // lets go at the first retry.
        sleep: async () => { retries += 1; unlinkSync(lockPath); },
      },
    );
    await writer.write('refreshToken', 'rt-2');
    assert.equal(retries, 1);
    assert.equal((await readJson(path)).refreshToken, 'rt-2');
    assert.equal(existsSync(lockPath), false);
    assert.equal(log.length, 2, log.join('\n'));
    assert.match(log[0], /Could not save refreshToken yet .*kept in memory, retrying/);
    assert.match(log[1], /Saved refreshToken after 1 failed attempt/);
  }, { lockWaitMs: 100 });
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
