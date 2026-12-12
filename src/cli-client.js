// `teamclaude client` — the lifecycle of per-client proxy keys:
// proxy.clientKeys entries in the config file, mutated under the config lock
// and applied to a running server with a reload. Kept out of index.js so the
// command and its output format have one home.

import { randomBytes } from 'node:crypto';
import { loadOrCreateConfig, atomicConfigUpdate } from './config.js';
import { resolveClientAuth } from './server.js';
import { sanitizeText } from './safe-text.js';
import { weeklyLimitFor } from './usage/limits.js';

const CLIENT_USAGE = [
  'Usage: teamclaude client add <name> [--scope full|inference] [--weekly-usd <n>] [--note <text>]',
  '       teamclaude client list [--json]',
  '       teamclaude client rotate <name>',
  '       teamclaude client set <name> [--scope full|inference] [--weekly-usd <n> | --no-limit] [--note <text> | --no-note]',
  '       teamclaude client remove <name>',
  '',
  'add defaults to an inference-scoped key: model API only, no control plane.',
  'Set --scope full only for a key that should read status and reload too.',
].join('\n');

const STATUS_TIMEOUT_MS = 1000;
const MAX_WEEKLY_USD = 9e9;
const MAX_NOTE_CHARS = 120;

/**
 * @param {string[]} argv  args after `client`
 * @param {{ notifyRunningServer: (config: any, options?: { strict?: boolean, apiKey?: string }) => Promise<void> }} deps
 */
export async function clientCommand(argv, { notifyRunningServer }) {
  const subcommand = argv[0];
  if (subcommand === 'list') {
    const { options, positionals } = parseArgs(argv.slice(1), { booleans: ['json', 'show-keys'] });
    if (positionals.length) clientUsageError();
    if (options['show-keys'] === true) {
      console.error('Keys are shown once; use: teamclaude client rotate <name>');
      process.exit(2);
    }
    const config = await loadOrCreateConfig();
    const entries = usableConfiguredClients(config.proxy?.clientKeys);
    if (!entries.length) {
      if (options.json === true) {
        await writeStdout('[]\n');
        return;
      }
      // Said plainly when the config HAS entries but none of them are usable:
      // an empty key, a non-string, a blank name. The server ignores those
      // too, so an operator reading "none configured" over a config file
      // that visibly lists clients would go looking in the wrong place.
      const present = Array.isArray(config.proxy?.clientKeys) ? config.proxy.clientKeys.length : 0;
      console.log(present
        ? `No usable client keys configured (${present} malformed ${present === 1 ? 'entry' : 'entries'} ignored).`
        : 'No client keys configured.');
      return;
    }
    const status = await readStatus(config);
    const rows = entries.map(entry => clientRow(entry, status, config.proxy?.apiKey));
    if (options.json === true) {
      await writeStdout(`${JSON.stringify(rows.map(row => {
        const out = /** @type {any} */ ({ ...row });
        delete out.display;
        return out;
      }), null, 2)}\n`);
      return;
    }
    printTable(rows.map(row => row.display));
    console.log('Spend resets at server restart unless proxy.usageHistory is on.');
    return;
  }

  if (subcommand === 'add') {
    const { options, positionals } = parseArgs(argv.slice(1), { values: ['scope', 'weekly-usd', 'note'] });
    if (positionals.length !== 1) clientUsageError();
    const name = normalizeClientName(positionals[0]);
    if (!name) clientUsageError('Expected a valid client name without control characters.');
    const edits = parseEdits(options, { requireOne: false });
    let key;
    let config;
    /** @type {string|null} */
    let reloadKey = '';
    try {
      config = await atomicConfigUpdate((/** @type {any} */ disk) => {
        disk.proxy ||= {};
        reloadKey = reloadCredential(disk);
        /** @type {any[]} */
        const entries = Array.isArray(disk.proxy.clientKeys) ? disk.proxy.clientKeys : [];
        if (entries.some(entry => normalizeClientName(entry?.name) === name)) {
          throw clientCommandError(`Client "${sanitizeText(name)}" already exists.`);
        }
        const existingKeys = new Set(entries.map((/** @type {any} */ entry) => entry?.key).filter(Boolean));
        do key = `tc-${randomBytes(32).toString('base64url')}`;
        while (existingKeys.has(key) || key === disk.proxy.apiKey);
        /** @type {any} */
        const entry = { name, key, scope: edits.scope ?? 'inference' };
        if (edits.weeklyUsd !== undefined) entry.weeklyUsd = edits.weeklyUsd;
        if (edits.note !== undefined) entry.note = edits.note;
        entry.createdAt = new Date().toISOString();
        disk.proxy.clientKeys = [...entries, entry];
      });
    } catch (/** @type {any} */ err) {
      if (err?.clientCommand) clientUsageError(err.message);
      throw err;
    }
    console.log(`Added client "${sanitizeText(name)}".`);
    console.log(`Key (shown once): ${key}`);
    await notifyClientMutation(config, reloadKey, notifyRunningServer);
    return;
  }

  if (subcommand === 'rotate') {
    const { positionals } = parseArgs(argv.slice(1), {});
    if (positionals.length !== 1) clientUsageError();
    const name = configuredClientName(positionals[0]);
    if (!name) clientUsageError('Expected a non-empty client name.');
    let config;
    let key;
    /** @type {string|null} */
    let reloadKey = '';
    try {
      config = await atomicConfigUpdate((/** @type {any} */ disk) => {
        reloadKey = reloadCredential(disk);
        const entries = Array.isArray(disk.proxy?.clientKeys) ? disk.proxy.clientKeys : [];
        const found = findOne(entries, name);
        const oldKey = typeof found.key === 'string' && found.key ? found.key : null;
        if (oldKey && oldKey === disk.proxy?.apiKey) {
          throw clientCommandError(`Client "${sanitizeText(name)}" uses proxy.apiKey; rotating it would leave that shared key valid and unattributed. Rotate or remove proxy.apiKey first.`);
        }
        const holder = oldKey
          ? entries.find((/** @type {any} */ other) => other !== found && other?.key === oldKey)
          : undefined;
        if (holder) {
          throw clientCommandError(`Client "${sanitizeText(name)}" shares its key with "${sanitizeText(configuredClientName(holder?.name))}"; that key would remain valid. Remove both, or rotate the other entry first.`);
        }
        const existingKeys = new Set(entries.map((/** @type {any} */ entry) => entry?.key).filter(Boolean));
        do key = `tc-${randomBytes(32).toString('base64url')}`;
        while (existingKeys.has(key) || key === disk.proxy?.apiKey);
        found.key = key;
        found.rotatedAt = new Date().toISOString();
      });
    } catch (/** @type {any} */ err) {
      if (err?.clientCommand) clientUsageError(err.message);
      throw err;
    }
    console.log(`Rotated client "${sanitizeText(name)}".`);
    console.log(`Key (shown once): ${key}`);
    await notifyClientMutation(config, reloadKey, notifyRunningServer, { rotated: true });
    return;
  }

  if (subcommand === 'set') {
    const { options, positionals } = parseArgs(argv.slice(1), {
      values: ['scope', 'weekly-usd', 'note'],
      booleans: ['no-limit', 'no-note'],
    });
    if (positionals.length !== 1) clientUsageError();
    const name = configuredClientName(positionals[0]);
    if (!name) clientUsageError('Expected a non-empty client name.');
    const edits = parseEdits(options, { requireOne: true });
    let config;
    /** @type {string|null} */
    let reloadKey = '';
    try {
      config = await atomicConfigUpdate((/** @type {any} */ disk) => {
        reloadKey = reloadCredential(disk);
        const entries = Array.isArray(disk.proxy?.clientKeys) ? disk.proxy.clientKeys : [];
        const entry = findOne(entries, name);
        if (edits.scope !== undefined) entry.scope = edits.scope;
        if (options['no-limit'] === true) delete entry.weeklyUsd;
        else if (edits.weeklyUsd !== undefined) entry.weeklyUsd = edits.weeklyUsd;
        if (options['no-note'] === true) delete entry.note;
        else if (edits.note !== undefined) entry.note = edits.note;
      });
    } catch (/** @type {any} */ err) {
      if (err?.clientCommand) clientUsageError(err.message);
      throw err;
    }
    console.log(`Updated client "${sanitizeText(name)}".`);
    await notifyClientMutation(config, reloadKey, notifyRunningServer);
    return;
  }

  if (subcommand === 'remove') {
    const { positionals } = parseArgs(argv.slice(1), {});
    if (positionals.length !== 1) clientUsageError();
    const name = configuredClientName(positionals[0]);
    if (!name) clientUsageError('Expected a non-empty client name.');
    let removed = 0;
    let config;
    /** @type {string|null} */
    let reloadKey = '';
    try {
      config = await atomicConfigUpdate((/** @type {any} */ disk) => {
        reloadKey = reloadCredential(disk);
        /** @type {any[]} */
        const entries = Array.isArray(disk.proxy?.clientKeys) ? disk.proxy.clientKeys : [];
        const matches = entries.filter(entry => configuredClientName(entry?.name) === name);
        if (!matches.length) throw clientCommandError(`Unknown client "${sanitizeText(name)}".`);
        if (matches.some(entry => entry?.key === disk.proxy?.apiKey)) {
          throw clientCommandError(`Client "${sanitizeText(name)}" uses proxy.apiKey; that key would remain valid and become unattributed. Rotate or remove proxy.apiKey first.`);
        }
        // The same reasoning one step further: a key this client shares with
        // ANOTHER entry also survives the removal, so reporting a revocation
        // would be just as untrue — the credential keeps working, merely
        // attributed to the other name from now on. Refuse and say which name
        // holds it, rather than leaving the operator believing a key they
        // handed out has been withdrawn.
        const survivors = entries.filter(entry => configuredClientName(entry?.name) !== name);
        const shared = matches.find(entry => survivors.some(other => other?.key === entry?.key));
        if (shared) {
          const holder = survivors.find(other => other?.key === shared.key);
          throw clientCommandError(`Client "${sanitizeText(name)}" shares its key with "${sanitizeText(configuredClientName(holder?.name))}"; that key would remain valid. Remove both, or rotate this client's key first.`);
        }
        // No key at all is not "locked": resolveClientAuth reads it as open
        // access, whatever trustLoopback says. Revoking the last credential
        // must not hand the pool to every caller.
        if (!disk.proxy?.apiKey && usableConfiguredClients(survivors).length === 0) {
          throw clientCommandError(`Refusing to remove the last client key: proxy.apiKey is unset, so the proxy would accept every caller without a key. Set proxy.apiKey first, or add another client key.`);
        }
        removed = matches.length;
        disk.proxy.clientKeys = survivors;
      });
    } catch (/** @type {any} */ err) {
      if (err?.clientCommand) clientUsageError(err.message);
      throw err;
    }
    console.log(`Removed ${removed} ${removed === 1 ? 'key' : 'keys'} for client "${sanitizeText(name)}".`);
    await notifyClientMutation(config, reloadKey, notifyRunningServer);
    return;
  }

  clientUsageError();
}

/**
 * Parse the flags one subcommand accepts. An unknown flag, a missing value or
 * a repeated one is a usage error; the caller's own positional count is
 * checked separately.
 * @param {string[]} argv
 * @param {{ values?: string[], booleans?: string[] }} spec
 */
function parseArgs(argv, { values = [], booleans = [] } = {}) {
  /** @type {Record<string, any>} */
  const options = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const [flag, inline] = splitFlag(arg);
    if (flag in options) clientUsageError(`--${flag} was given more than once.`);
    if (booleans.includes(flag)) {
      if (inline !== undefined) clientUsageError(`--${flag} takes no value.`);
      options[flag] = true;
      continue;
    }
    if (!values.includes(flag)) clientUsageError(`Unknown option --${flag}.`);
    const value = inline !== undefined ? inline : argv[++i];
    if (value === undefined) clientUsageError(`--${flag} needs a value.`);
    options[flag] = value;
  }
  return { options, positionals };
}

/** @param {string} arg  `--flag` or `--flag=value`
 * @returns {[string, string|undefined]} */
function splitFlag(arg) {
  const body = arg.slice(2);
  const at = body.indexOf('=');
  return at === -1 ? [body, undefined] : [body.slice(0, at), body.slice(at + 1)];
}

/**
 * Validate the edits every mutation shares. `--scope` is always optional;
 * weeklyUsd and note are validated when present.
 * @param {Record<string, any>} options
 * @param {{ requireOne: boolean }} opts
 */
function parseEdits(options, { requireOne }) {
  if (options['weekly-usd'] !== undefined && options['no-limit'] === true) {
    clientUsageError('Choose one of --weekly-usd and --no-limit.');
  }
  if (options.note !== undefined && options['no-note'] === true) {
    clientUsageError('Choose one of --note and --no-note.');
  }
  if (requireOne && options.scope === undefined && options['weekly-usd'] === undefined
      && options['no-limit'] !== true && options.note === undefined && options['no-note'] !== true) {
    clientUsageError('Nothing to change: pass --scope, --weekly-usd, --no-limit, --note or --no-note.');
  }
  /** @type {{ scope?: string, weeklyUsd?: number, note?: string }} */
  const edits = {};
  if (options.scope !== undefined) {
    if (options.scope !== 'full' && options.scope !== 'inference') {
      clientUsageError('--scope takes full or inference.');
    }
    edits.scope = options.scope;
  }
  if (options['weekly-usd'] !== undefined) {
    const weeklyUsd = parseWeeklyUsd(options['weekly-usd']);
    if (weeklyUsd === null) {
      clientUsageError('--weekly-usd takes a number from 0.01 to 9000000000 with at most 2 decimals.');
    }
    edits.weeklyUsd = weeklyUsd;
  }
  if (options.note !== undefined) {
    const note = parseNote(options.note);
    if (note === null) {
      clientUsageError('--note takes at most 120 characters without control characters.');
    }
    edits.note = note;
  }
  return edits;
}

/** @param {string} raw */
function parseWeeklyUsd(raw) {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 0.01 && value <= MAX_WEEKLY_USD ? value : null;
}

/** @param {string} raw */
function parseNote(raw) {
  return [...raw].length <= MAX_NOTE_CHARS && !/\p{Cc}/u.test(raw) ? raw : null;
}

/**
 * The single entry a name names. More than one is as ambiguous as none:
 * both leave the operator unsure which credential is being rewritten.
 * @param {any[]} entries
 * @param {string} name
 */
function findOne(entries, name) {
  const matches = entries.filter(entry => configuredClientName(entry?.name) === name);
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw clientCommandError(`Unknown client "${sanitizeText(name)}".`);
  throw clientCommandError(`Client "${sanitizeText(name)}" is ambiguous: ${matches.length} entries share that name; remove the duplicates first.`);
}

/**
 * One list row: the cells printed in the table and the object --json emits.
 * @param {{ name: string, key: string, scope: unknown, weeklyUsd?: unknown, note?: unknown, createdAt?: unknown }} entry
 * @param {any|null} status
 * @param {unknown} [apiKey]
 */
function clientRow(entry, status, apiKey) {
  const name = configuredClientName(entry.name) ?? '';
  const scope = entry.scope === undefined || entry.scope === 'full' ? 'full' : 'inference';
  const limitMicro = weeklyLimitFor(entry);
  // weeklyLimitFor answers in micro-dollars; the table and JSON show dollars.
  const limit = typeof limitMicro === 'number' ? limitMicro / 1_000_000 : limitMicro;
  const limitInfo = Array.isArray(status?.clientLimits)
    ? status.clientLimits.find((/** @type {any} */ row) => row?.name === name)
    : undefined;
  const refused = limitMicro === 'invalid' && limitInfo?.invalid === true;
  const spentUsd = limit !== null && !refused && typeof limitInfo?.spentUsd === 'number' && Number.isFinite(limitInfo.spentUsd)
    ? limitInfo.spentUsd
    : null;
  const lastUsed = typeof status?.clients?.[name]?.lastUsed === 'string' ? status.clients[name].lastUsed : null;
  const createdAt = typeof entry.createdAt === 'string' && entry.createdAt ? entry.createdAt : null;
  const note = typeof entry.note === 'string' ? entry.note : null;
  const sharedApiKey = typeof apiKey === 'string' && entry.key === apiKey;

  const spendCell = limit === null
    ? '—'
    : status == null
      ? '?'
      : refused
        ? 'refused'
        : spentUsd == null
          ? '?'
          : `$${spentUsd.toFixed(2)}`;
  const weeklyCell = limit === null ? '—' : limit === 'invalid' ? 'invalid' : `$${limit.toFixed(2)}`;
  const lastCell = status == null ? '?' : lastUsed ?? '—';

  return {
    name,
    keyMasked: maskClientKey(entry.key),
    scope,
    weeklyUsd: typeof limit === 'number' ? limit : null,
    spentUsd,
    lastUsed,
    createdAt,
    note,
    sharedApiKey,
    limitRefused: refused,
    display: [
      sanitizeText(name),
      `${maskClientKey(entry.key)}${sharedApiKey ? '  (shared apiKey)' : ''}`,
      scope,
      weeklyCell,
      spendCell,
      lastCell === '—' || lastCell === '?' ? lastCell : sanitizeText(lastCell),
      createdAt == null ? '—' : sanitizeText(createdAt),
    ],
  };
}

/**
 * Today's per-entry limit comes from the server's own `weeklyLimitFor`, so the
 * table and the refusal it describes cannot disagree at the edges.
 */

/** @param {string[][]} rows */
function printTable(rows) {
  const headers = ['NAME', 'KEY', 'SCOPE', 'WEEKLY_USD', 'SPENT_THIS_WEEK', 'LAST_USED', 'CREATED'];
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map(row => row[i].length)));
  console.log(`  ${headers.map((header, i) => header.padEnd(widths[i])).join('  ').trimEnd()}`);
  for (const row of rows) {
    console.log(`  ${row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()}`);
  }
}

/**
 * One status read with the credential that may reach the control plane: the
 * same selection the reload path uses, so an inference-scoped entry is never
 * chosen. `null` means no configured key is full-scope; like the reload path,
 * the request then goes keyless (''), which a default `trustLoopback` server
 * accepts from this machine. Only a server that refuses keyless loopback (or
 * does not answer within 1s) leaves the values unknown.
 * @param {any} config
 */
async function readStatus(config) {
  const port = config?.proxy?.port;
  if (!port) return null;
  const apiKey = reloadCredential(config);
  try {
    const res = await fetch(`http://localhost:${port}/teamclaude/status`, {
      headers: { 'x-api-key': apiKey ?? '' },
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.arrayBuffer().catch(() => {});
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * @param {unknown} entries  proxy.clientKeys as the file holds it
 * @returns {{ name: string, key: string, scope: unknown, weeklyUsd?: unknown, note?: unknown, createdAt?: unknown }[]}
 */
function usableConfiguredClients(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .map((/** @type {any} */ entry) => ({ ...entry, name: configuredClientName(entry?.name), key: entry?.key }))
    .filter(/** @returns {entry is { name: string, key: string, scope: unknown }} */ (entry) => !!entry.name && typeof entry.key === 'string' && !!entry.key);
}

/** @param {unknown} value */
function configuredClientName(value) {
  if (typeof value !== 'string') return null;
  return value.trim() || null;
}

/** @param {unknown} value */
function normalizeClientName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && !/\p{C}/u.test(name) ? name : null;
}

/** @param {string} key */
function maskClientKey(key) {
  if (key.length <= 12) return '*'.repeat(key.length);
  return `${key.slice(0, 5)}…${key.slice(-4)}`;
}

/**
 * The key to authenticate POST /teamclaude/reload with, judged the way the
 * running server judges it (resolveClientAuth: a clientKeys entry wins over the
 * shared key and the first match wins), so a value that resolves to an
 * inference-scoped entry is never chosen, even when it is also proxy.apiKey.
 * '' when no key is configured (the gate is open); null when keys are
 * configured but none of them reaches the control plane.
 * @param {any} config
 * @returns {string|null}
 */
function reloadCredential(config) {
  const proxy = config.proxy;
  if (resolveClientAuth(proxy, undefined).ok) return '';
  const candidates = [proxy?.apiKey, ...usableConfiguredClients(proxy?.clientKeys).map(entry => entry.key)];
  for (const key of candidates) {
    if (typeof key !== 'string' || !key) continue;
    const auth = resolveClientAuth(proxy, key);
    if (auth.ok && auth.scope !== 'inference') return key;
  }
  return null;
}

/**
 * @param {any} config
 * @param {string|null} apiKey  reloadCredential's answer
 * @param {(config: any, options?: { strict?: boolean, apiKey?: string }) => Promise<void>} notifyRunningServer
 * @param {{ rotated?: boolean }} [opts]
 */
async function notifyClientMutation(config, apiKey, notifyRunningServer, { rotated = false } = {}) {
  try {
    // With no full key the request goes keyless: a server that trusts loopback
    // (the default) still takes it from this machine as the operator's.
    await notifyRunningServer(config, { strict: true, apiKey: apiKey ?? '' });
  } catch (/** @type {any} */ err) {
    // Only an authentication or authorization answer is about the missing key;
    // a 5xx, a timeout or a dropped connection is reported as what it is.
    const refused = err?.status === 401 || err?.status === 403;
    const why = apiKey === null && refused
      ? `the server refused a keyless reload (${err.message}): no configured key may reach the control plane (proxy.apiKey is unset or itself a client key scoped to inference, and every client key is scoped to inference). Restart the server, or add a full-scope key`
      : err.message;
    console.error(`Client configuration was saved, but the running server was not reloaded: ${why}`);
    console.error(`The running server still uses the old keys and settings until a reload or restart succeeds${rotated ? '; the old key stays accepted until then' : ''}.`);
    process.exit(1);
  }
}

/** @param {string} message */
function clientCommandError(message) {
  const error = /** @type {any} */ (new Error(message));
  error.clientCommand = true;
  return error;
}

/** @param {string|null} [message]
 * @returns {never} */
function clientUsageError(message = null) {
  if (message) console.error(message);
  console.error(CLIENT_USAGE);
  process.exit(2);
}

/** @param {string} value */
async function writeStdout(value) {
  await new Promise((resolve, reject) => {
    process.stdout.write(value, err => (err ? reject(err) : resolve(undefined)));
  });
}
