import { readFile, open, mkdir, chmod, rename, unlink, realpath } from 'node:fs/promises';
import { openSync, writeSync, closeSync, readFileSync, statSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { resolveUpstreamProxy, setUpstreamProxy } from './upstream-proxy.js';
import { ensureAccountIds, accountIdsComplete } from './account-id.js';
import { envVar, NAME, LEGACY_NAME } from './brand.js';

export function getConfigPath() {
  const fromEnv = envVar('CONFIG');
  if (fromEnv) return fromEnv;
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  // The renamed file is used when it exists; until then, and for a fresh
  // install, the file keeps its current name (issue #72, phase 1). The state
  // file, crash log and certificates sit beside whichever one this returns.
  const renamed = join(configDir, `${NAME}.json`);
  if (existsSync(renamed)) return renamed;
  return join(configDir, `${LEGACY_NAME}.json`);
}

/**
 * Path to the runtime state file (a sibling of the config). This holds volatile
 * data learned at runtime — e.g. quota utilization observed passively from
 * traffic — kept out of the hand-editable config so config stays clean and
 * isn't rewritten on every state save.
 */
export function getStatePath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.state.json') : cfg + '.state';
}

/**
 * Path to the quota series behind the fleet forecast (a sibling of the state
 * file, see quota-series.js). Kept out of the state file: it is the one piece
 * of runtime state that grows with time, so it carries bounds of its own.
 */
export function getQuotaSeriesPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.quota-series.json') : cfg + '.quota-series';
}

/**
 * Path to the usage history (a sibling of the config, see usage/db.js), named
 * after it so two configs in one directory keep separate histories.
 */
export function getUsageDbPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.usage.db') : cfg + '.usage.db';
}

/**
 * Path to the crash log (a sibling of the config), where a fatal error is
 * recorded before the process exits.
 */
export function getCrashLogPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '-crash.log') : cfg + '-crash.log';
}

export async function loadState() {
  try {
    return JSON.parse(await readFile(getStatePath(), 'utf-8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function saveState(state) {
  await writeJsonAtomic(getStatePath(), state);
}

/**
 * One writer and at most one pending snapshot, read only when its write starts.
 * Each caller waits for the batch containing its request, including final saves.
 * @param {() => any} readState
 * @param {{save?: (state: any) => Promise<void>, onError?: (err: any) => void}} [opts]
 */
export function createStatePersister(readState, { save = saveState, onError = () => {} } = {}) {
  /** @typedef {{promise: Promise<void>, resolve: () => void}} Batch */
  /** @type {Batch|null} */
  let active = null;
  /** @type {Batch|null} */
  let pending = null;
  /** @returns {Batch} */
  const batch = () => {
    let resolve = () => {};
    /** @type {Promise<void>} */
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  /** @param {Batch} current */
  const start = async current => {
    active = current;
    try { await save(readState()); }
    catch (err) { onError(err); }
    finally {
      active = null;
      current.resolve();
      if (pending) {
        const next = pending;
        pending = null;
        void start(next);
      }
    }
  };
  return () => {
    if (active) return (pending ??= batch()).promise;
    const current = batch();
    void start(current);
    return current.promise;
  };
}

/**
 * Write a JSON document so that the file at `path` is, at every instant, either
 * the previous complete document or the new one.
 *
 * A plain writeFile truncates first and fills in afterwards. The config holds
 * every account's OAuth tokens and the proxy key; a crash or power loss in that
 * gap left an empty or half-written file, and the next start threw on
 * JSON.parse with the credentials gone. So the document goes to a sibling
 * temp file, is fsynced so it is on disk before it is named, and is renamed
 * over the target — rename replaces atomically on POSIX and, in Node, on
 * Windows too (same scheme mitm.js uses for the leaf key).
 *
 * The temp file is created 0600 and chmod'ed before the rename, so the
 * "enforce 0600 on every save" behaviour of the old code holds: a config that
 * was once world-readable becomes 0600 on the next save, and the tokens are
 * never on disk under a looser mode even for an instant.
 *
 * `space` is JSON.stringify's indent: 2 for the hand-readable files, 0 for
 * the quota series, whose thousands of rows would otherwise take a line per
 * number.
 */
export async function writeJsonAtomic(path, value, { space = 2 } = {}) {
  // A rename replaces the NAME, so a config that is a symlink (a dotfiles
  // checkout, say) would silently become a regular file where the old in-place
  // write followed the link. Resolve it first; a dangling or absent path is
  // written where it is.
  path = await realpath(path).catch(() => path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fh = await open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(JSON.stringify(value, null, space) + '\n');
      await fh.sync();
    } finally {
      await fh.close();
    }
    // `open`'s mode is masked by the umask; make the mode exact regardless.
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, path);
  } catch (err) {
    // Never leave a half-written copy of the credentials lying beside the config.
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export function createDefaultConfig() {
  return {
    proxy: {
      port: 3456,
      apiKey: 'tc-' + randomBytes(24).toString('base64url'),
    },
    upstream: 'https://api.anthropic.com',
    switchThreshold: 0.98,
    holdSeconds: 0,
    distributeSessions: false,
    persistSessionAffinity: false,
    sessionTitles: { enabled: false, width: 18 },
    quotaBarPercent: false,
    quotaBarStretch: true,
    probeDisabledAccounts: false,
    accountSort: 'arranged',
    eventLogging: 'hide',
    defaultClientMode: 'mitm',
    // Written out rather than left absent, so a fresh config states the one
    // setting whose default matters most: a redemption cannot be undone and the
    // credits are scarce, so nothing spends one until this is switched on.
    autoRedeemResets: false,
    blockedModels: [],
    stripOverageHeaders: false,
    synthesizeQuotaHeaders: false,
    poolQuotaHeaders: false,
    accounts: [],
  };
}

/**
 * The config file, or null when there is none. `applyProxy: false` skips the
 * egress proxy, for a command that only talks to the local server.
 * @param {{ applyProxy?: boolean }} [opts]
 */
export async function loadConfig({ applyProxy = true } = {}) {
  const path = getConfigPath();
  try {
    return configFromFile(JSON.parse(await readFile(path, 'utf-8')), { applyProxy });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** The config loadConfig hands out, made from the file's parsed contents.
 * @param {any} config
 * @param {{ applyProxy?: boolean }} [opts] */
function configFromFile(config, { applyProxy = true } = {}) {
  // A file with no `accounts` key is what an empty or hand-trimmed config
  // looks like. Every reader treats the list as always present, and the first
  // one to trip was the save path — so the failure arrived while writing,
  // long after the read that could have explained it (#330). A missing list
  // is an empty one.
  if (!Array.isArray(config.accounts)) config.accounts = [];
  // Everything downstream pairs config entries to running accounts by entry id,
  // so a config written before the field existed — or edited by hand — is given
  // ids here, before anything can read one. The next save persists them.
  ensureAccountIds(config.accounts);
  if (applyProxy) applyUpstreamProxy(config);
  return config;
}

/**
 * Publish the config's egress proxy to the process-wide setting.
 *
 * Done here, in the one place every command loads its config, rather than at
 * each of the sixteen call sites: `login`, `import`, `accounts`, `probe` and the
 * server all reach the network, and a proxy that applied to only some of them
 * would be worse than none — the account list would refresh while logging in
 * failed, or vice versa.
 *
 * A bad value is fatal on purpose. Falling back to a direct connection on a host
 * that has no route to the internet would turn one clear error into a pile of
 * ETIMEDOUTs pointing nowhere near the typo that caused them.
 */
function applyUpstreamProxy(config) {
  try {
    setUpstreamProxy(resolveUpstreamProxy(config));
  } catch (err) {
    console.error(`[TeamClaude] Bad proxy setting in ${getConfigPath()}: ${err.message}`);
    process.exit(1);
  }
}

export async function loadOrCreateConfig() {
  let config = await loadConfig();
  if (!config) {
    config = createDefaultConfig();
    await saveConfig(config);
    console.log(`Created config at ${getConfigPath()}`);
    // loadConfig applies this only when a file already existed — it returns
    // early on ENOENT. Without it here, the FIRST run of a network command
    // (`login` on a fresh install) leaves the process-wide setting unset, and
    // the lazy fallback resolves it from the environment against an EMPTY
    // config. That fallback has no listener to compare against, so the
    // self-proxy guard cannot fire: an operator whose HTTPS_PROXY points at
    // their own TeamClaude gets a CONNECT back into the proxy and a timeout,
    // on the one run where there is no config to explain it.
    applyUpstreamProxy(config);
  }
  return config;
}

// Every writer of the config — the server rotating a refresh token, a CLI
// command, a GUI client — does its own read-modify-write with a temp+rename.
// Two of them racing keep only the later write, and the edit that is lost is
// as likely as not a freshly rotated refresh token, which costs a re-login.
// The lock below is the coordination point. It is advisory and file-based so
// that clients outside this package can honour it with no shared code:
//
//   path     <configPath>.lock
//   acquire  open(O_CREAT|O_EXCL, 0600), then write {"pid":<pid>,"at":<ms epoch>,
//            "token":<random hex>}. The exact text is the holder's identity.
//   live     the pid answers kill(pid, 0) on this host (or EPERM: it exists and
//            is another user's). A live holder is never broken, however old.
//   stale    the pid is gone (ESRCH): broken on the next poll. Only a lock whose
//            pid cannot be judged — no valid pid, an empty or garbled file, a
//            kill() error other than ESRCH/EPERM — is judged by age instead
//            (`at`, else the file's mtime, older than 10 s).
//   break    serialised by a second exclusive file, `<lock>.steal`, written the
//            same way. Under it the breaker re-reads the lock and removes it
//            only if it is still the exact text it judged stale. A guard is
//            itself abandoned by the same rule (dead pid, or unjudgeable and
//            old) and is then removed only if it is still the text judged.
//   busy     poll every 25 ms. Any change of holder restarts the wait; one
//            holder unchanged for 20 s (TEAMCLAUDE_CONFIG_LOCK_WAIT_MS) fails
//            the write with an error naming the lock — never a write without
//            the lock. A stale lock that cannot be removed (EPERM, a read-only
//            mount) is waited on the same way, never spun on.
//   release  unlink, only if the lock still holds this writer's own text.
//
// Failing to create the lock for any reason other than contention (EACCES,
// EROFS, ENOSPC) fails the write too. A CLI command therefore exits with the
// error and the config untouched; the server's token writes keep the rotated
// credential in memory and retry until one lands (createRetryingWriter).
//
// Every "remove only if still the same" is a read followed by an unlink, two
// system calls with nothing atomic between them, so it narrows races rather
// than closing them. What remains: a process can remove an abandoned guard,
// and another create a fresh one, between a third process's read and unlink
// of that guard; two breakers can then run at once, and a successor's lock
// is lost only if, in addition, it is created inside one breaker's own
// read-then-unlink of the dead lock. A pid that crashed and was reused by an
// unrelated process looks live, so its lock is waited out and the writers
// fail until the file is deleted by hand. A pid recorded on another host (a
// shared or network filesystem) is judged against this host's processes,
// which is meaningless: concurrent writers on several hosts are unsupported.
// Writers that ignore the protocol are not excluded at all.
//
// The budget is per HOLDER, not for the whole wait: N writers of one file take
// N turns by construction, so a fixed total pushes the writers at the back of a
// queue that is working perfectly past it. Measured on a queue of eight short
// holders under the old flat 2 s cap, seven updates were dropped.
const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 25;

/** The `code` of the error a write fails with when one holder kept the lock
 * past the per-holder budget. */
export const CONFIG_LOCK_BUSY = 'ECONFIGLOCKED';

/** The per-holder wait budget, read per acquisition: TEAMCLAUDE_CONFIG_LOCK_WAIT_MS
 * overrides twice the staleness window for a deployment whose writers are known
 * to hold the lock longer (and lets a test pick a budget its assertions do not
 * race). It bounds how long ONE holder is waited on, never the queue. */
function lockWaitMs() {
  const env = Number(envVar('CONFIG_LOCK_WAIT_MS'));
  return env > 0 ? env : LOCK_STALE_MS * 2;
}

/** A fresh lock or guard body: its text is the writer's identity. */
function lockRecord() {
  return JSON.stringify({ pid: process.pid, at: Date.now(), token: randomBytes(8).toString('hex') });
}

/**
 * Create `path` exclusively with `text`. A failed write removes the file it
 * created, so no empty lock is left behind for others to age out.
 * @param {string} path
 * @param {string} text
 */
function createExclusive(path, text) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, text);
  } catch (err) {
    closeSync(fd);
    try { unlinkSync(path); } catch { /* best effort */ }
    throw err;
  }
  closeSync(fd);
}

/**
 * Judge a lock or guard file. null when it is gone. `text` is null when the
 * file exists but cannot be read, which is never judged stale.
 * @param {string} path
 * @returns {{ text: string|null, stale: boolean, pid: number|null } | null}
 */
function judgeLockFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return null;
    // A directory or a file we may not read cannot be judged; a lock path that
    // is a non-empty directory reads as garbled below, so try its age.
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EISDIR') return { text: null, stale: false, pid: null };
    text = '';
  }
  /** @type {any} */
  let record = null;
  try { record = JSON.parse(text); } catch { /* empty or garbled */ }
  const pid = record?.pid;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return { text, stale: false, pid };
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code === 'ESRCH') return { text, stale: true, pid };
      if (code === 'EPERM') return { text, stale: false, pid };
    }
  }
  // No pid this host can judge: the holder is between its open and its write,
  // died there, or wrote something else. Only the age can tell.
  let at = typeof record?.at === 'number' ? record.at : null;
  if (at == null) {
    try { at = statSync(path).mtimeMs; } catch { return null; }
  }
  return { text, stale: Date.now() - at > LOCK_STALE_MS, pid: null };
}

/**
 * Remove `path` only if it still holds `text`. Synchronous so nothing of this
 * process runs between the read and the unlink (see the protocol comment for
 * what other processes still can do there).
 * @param {string} path
 * @param {string} text
 * @returns {'removed'|'gone'|'changed'|'failed'}
 */
function removeIfSame(path, text) {
  let now;
  try {
    now = readFileSync(path, 'utf8');
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === 'ENOENT') return 'gone';
    if (code !== 'EISDIR') return 'failed';
    now = '';
  }
  if (now !== text) return 'changed';
  try {
    unlinkSync(path);
    return 'removed';
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT' ? 'gone' : 'failed';
  }
}

/** Break a stale lock whose text was `judged`. True when the lock is gone and
 * the caller should retry the acquire at once; false when another breaker holds
 * the guard, the lock changed or turned out live, or it cannot be removed, so
 * the caller polls as for a busy lock.
 * @param {string} lockPath
 * @param {string} judged
 * @returns {boolean} */
function breakStaleLock(lockPath, judged) {
  const guardPath = `${lockPath}.steal`;
  const guardText = lockRecord();
  try {
    createExclusive(guardPath, guardText);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err;
    // Another breaker holds it for microseconds; one that died holding it left
    // it behind, and its own record says so.
    const guard = judgeLockFile(guardPath);
    if (guard?.stale && guard.text != null) removeIfSame(guardPath, guard.text);
    return false;
  }
  try {
    // Re-judge under the guard: the lock we saw may have been replaced since.
    const lock = judgeLockFile(lockPath);
    if (!lock) return true;
    if (lock.text !== judged || !lock.stale) return false;
    const removed = removeIfSame(lockPath, judged);
    return removed === 'removed' || removed === 'gone';
  } finally {
    removeIfSame(guardPath, guardText);
  }
}

/**
 * @param {string} message
 * @param {string} code
 * @param {unknown} [cause]
 */
function configLockError(message, code, cause) {
  const err = /** @type {NodeJS.ErrnoException & { configLock: true }} */ (new Error(message, cause ? { cause } : undefined));
  err.code = code;
  err.configLock = true;
  return err;
}

/** Take the lock; resolves with this writer's lock text, or rejects — busy past
 * the budget, or the lock cannot be created at all. Never proceeds without it.
 * @param {string} lockPath
 * @returns {Promise<string>} */
async function acquireConfigLock(lockPath) {
  const waitMs = lockWaitMs();
  /** @type {string|null|undefined} */
  let heldBy;
  let heldSince = Date.now();
  for (;;) {
    const text = lockRecord();
    try {
      createExclusive(lockPath, text);
      return text;
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code !== 'EEXIST') {
        throw configLockError(`Cannot create ${lockPath} (${code || /** @type {Error} */ (err).message}); the config was not written`, code || 'EIO', err);
      }
    }
    const lock = judgeLockFile(lockPath);
    if (!lock) continue; // released between our create and our read
    if (lock.stale && lock.text != null) {
      try {
        if (breakStaleLock(lockPath, lock.text)) continue;
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        throw configLockError(`Cannot create ${lockPath}.steal (${code || /** @type {Error} */ (err).message}); the config was not written`, code || 'EIO', err);
      }
    }
    if (lock.text !== heldBy) {
      // The queue advanced: a new holder gets its own budget.
      heldBy = lock.text;
      heldSince = Date.now();
    } else if (Date.now() - heldSince > waitMs) {
      const who = lock.pid ? `process ${lock.pid}` : 'another process';
      throw configLockError(
        `${lockPath} has been held by ${who} for ${Date.now() - heldSince}ms; the config was not written. `
        + 'If no teamclaude command is running, delete that file and try again.',
        CONFIG_LOCK_BUSY,
      );
    }
    await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS));
  }
}

// One queue per lock path inside this process: same-process callers (the TUI
// saving while a token refresh runs) would otherwise wait on their own live
// lock file for the whole per-holder budget, and then fail.
const lockQueues = new Map();

/**
 * Run `fn` while holding the advisory lock for `configPath` (protocol above).
 * Same-process callers are queued; other processes are held off by the file.
 * `fn` never runs without the lock: a lock that cannot be had rejects instead.
 * The lock is released whether `fn` resolves or throws.
 * @template T
 * @param {string} configPath
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withConfigLock(configPath, fn) {
  const lockPath = `${configPath}.lock`;
  const run = async () => {
    await mkdir(dirname(lockPath), { recursive: true });
    const ours = await acquireConfigLock(lockPath);
    try {
      return await fn();
    } finally {
      const released = removeIfSame(lockPath, ours);
      if (released === 'changed') console.error(`[TeamClaude] ${lockPath} was replaced while this process held it; left the newer lock in place`);
    }
  };
  const prev = lockQueues.get(lockPath) || Promise.resolve();
  const result = prev.then(run, run);
  lockQueues.set(lockPath, result.then(() => {}, () => {}));
  return result;
}

/**
 * A writer for values that must reach the config eventually — a rotated
 * refresh token above all, which upstream has already invalidated the old one
 * for. `write(key, value)` records `value` as the latest for `key` and makes
 * sure one loop per key persists it with `persist(key, value)`. A failure (the
 * lock busy past its budget, an unwritable file) is retried with backoff
 * rather than dropping the value, with one warning per episode and a line when
 * it lands. A newer value replaces a pending one, so an older value never lands
 * after a newer. Resolves when the latest value for the key has been written.
 * @template K, V
 * @param {(key: K, value: V) => Promise<unknown>} persist
 * @param {{ delaysMs?: number[], sleep?: (ms: number) => Promise<unknown>, log?: (line: string) => void, describe?: (key: K) => string }} [options]
 */
export function createRetryingWriter(persist, {
  delaysMs = [1_000, 2_000, 5_000, 10_000, 30_000],
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log = line => console.error(line),
  describe = key => String(key),
} = {}) {
  /** @type {Map<K, V>} */
  const latest = new Map();
  /** @type {Map<K, Promise<void>>} */
  const running = new Map();
  /** @param {K} key */
  async function loop(key) {
    let failures = 0;
    for (;;) {
      const value = /** @type {V} */ (latest.get(key));
      try {
        await persist(key, value);
        if (latest.get(key) === value) {
          // Both in the same tick as the check, so a write() arriving after
          // this point starts a loop of its own.
          latest.delete(key);
          running.delete(key);
          if (failures) log(`[TeamClaude] Saved ${describe(key)} after ${failures} failed ${failures === 1 ? 'attempt' : 'attempts'}`);
          return;
        }
        // A newer value arrived during the write: write that one too, at once.
      } catch (err) {
        if (failures === 0) log(`[TeamClaude] Could not save ${describe(key)} yet (${/** @type {Error} */ (err).message}); kept in memory, retrying`);
        failures += 1;
        await sleep(delaysMs[Math.min(failures - 1, delaysMs.length - 1)]);
      }
    }
  }
  return {
    /**
     * @param {K} key
     * @param {V} value
     * @returns {Promise<void>}
     */
    write(key, value) {
      latest.set(key, value);
      let pending = running.get(key);
      if (!pending) {
        // loop() yields at its first await, before it can delete this entry.
        pending = loop(key);
        running.set(key, pending);
      }
      return pending;
    },
  };
}

export async function saveConfig(config) {
  const path = getConfigPath();
  // Every row leaves with an id; see atomicConfigUpdate.
  ensureAccountIds(config.accounts);
  // The proxy apiKey and every account's tokens live here: see writeJsonAtomic
  // for why this is not a plain writeFile.
  await withConfigLock(path, () => writeJsonAtomic(path, config));
}

/**
 * Atomically update the config: re-reads from disk, calls updater(config),
 * then saves. Returns the updated config. This prevents overwriting changes
 * made by other processes (e.g. `teamclaude import` while the server runs), and
 * holds the config lock across the read and the write so a concurrent writer —
 * in this process or another — waits its turn instead of clobbering the update.
 */
export function atomicConfigUpdate(updater) {
  const path = getConfigPath();
  return withConfigLock(path, async () => {
    const config = await loadConfig() || createDefaultConfig();
    await updater(config);
    // A row the updater added (a login, an API key, an import) is written with
    // its id, minted here rather than by every reader. A row written without
    // one is given a fresh id by each read: the running server pairs its token
    // writes by id, so the id it minted on reload matched no row on disk, and
    // the account's refreshed tokens were never saved (#564).
    ensureAccountIds(config.accounts);
    await writeJsonAtomic(path, config);
    return config;
  });
}

/**
 * loadConfig, with any entry id it had to mint written back to the file before
 * the config is handed out. null when there is no file.
 *
 * For a reader that builds running accounts from what it loads: a running
 * account keeps its entry's id, and every token write pairs it with its row by
 * that id. A row the file holds without one (a hand edit, an older CLI) would
 * get a different id on each read, and the account built from it would find no
 * row to save to. Under the config lock, so no writer lands between the read
 * and the write; a file that already carries every id is not rewritten.
 */
export function loadConfigPersistingIds() {
  const path = getConfigPath();
  return withConfigLock(path, async () => {
    let raw;
    try {
      raw = JSON.parse(await readFile(path, 'utf-8'));
    } catch (err) {
      if (/** @type {any} */ (err).code === 'ENOENT') return null;
      throw err;
    }
    const config = await loadConfig();
    if (config && !accountIdsComplete(raw?.accounts)) await writeJsonAtomic(path, config);
    return config;
  });
}

/**
 * loadConfigPersistingIds for a reader that usually has nothing to write. The
 * file is read without the lock, and a read that carries every id is the copy
 * handed out; only one that lacks an id goes to loadConfigPersistingIds, which
 * reads again and writes the ids under the lock. Loading through
 * loadConfigPersistingIds alone would take the lock on every run, and a command
 * that writes nothing would wait out another writer's hold on it (the
 * per-holder budget, and then fail). null when there is no file.
 */
export async function loadConfigEnsuringIds() {
  let raw;
  try {
    raw = JSON.parse(await readFile(getConfigPath(), 'utf-8'));
  } catch (err) {
    if (/** @type {any} */ (err).code === 'ENOENT') return null;
    throw err;
  }
  if (accountIdsComplete(raw?.accounts)) return configFromFile(raw);
  return loadConfigPersistingIds();
}
