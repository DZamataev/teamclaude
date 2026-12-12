// Pairing between the in-memory config account list and the AccountManager's.
//
// The two lists are NOT positionally aligned. resolveAccounts drops every entry
// without a usable credential, so from the first drop onward a config index and
// a manager index name different accounts — permanently, for the life of the
// process. Indexing one list with the other's index writes one account's
// refreshed OAuth tokens onto another account's config record, and that record
// is what gets persisted to disk. On a fleet holding accounts that belong to
// different people, that is a credential crossing rather than a mix-up.
//
// Each entry carries an id unique within its list (see account-id.js), and
// makeAccount copies it onto the account built from the entry, so an account
// names the entry it came from. Pairing is that lookup, which is why it needs no
// evidence and admits no ambiguity: it survives the refresh that rewrites the
// credential, and it separates two entries that agree on everything else.

import { sameIdentity, sameOrg } from './identity.js';
import { setRefreshTokenExpiry } from './refresh-token-expiry.js';
import { atomicConfigUpdate, createRetryingWriter, getConfigPath, SKIP_WRITE } from './config.js';
import { ensureAccountIds } from './account-id.js';
import { safeLine } from './safe-text.js';

/**
 * The manager account built from config entry `acct`, or null if it has none.
 *
 * An entry without an id is refused rather than searched for. Two records that
 * merely agree on having no id are not the same record, and pairing them would
 * be the guess this module exists to avoid. loadConfig gives every entry it
 * reads an id, so this guards the module's own contract rather than a state the
 * server reaches.
 */
export function managerAccountFor(managerAccounts, acct) {
  if (!acct?.id) return null;
  return managerAccounts.find(m => m?.id === acct.id) || null;
}

/**
 * Index of the config entry that manager account `mgrIdx` was built from, or -1.
 *
 * -1 also covers `mgrIdx` naming no account at all, which is what a caller with
 * no account passes. An account without an id is refused for the same reason
 * managerAccountFor refuses an entry without one.
 */
export function configIndexFor(configAccounts, managerAccounts, mgrIdx) {
  const id = managerAccounts[mgrIdx]?.id;
  if (!id) return -1;
  return configAccounts.findIndex(a => a?.id === id);
}

/**
 * Whether this entry's OAuth token belongs in `config.json` at all.
 *
 * The save used to write `accessToken: am.credential` onto EVERY entry, which
 * is right for an ordinary oauth account and wrong for the other two kinds:
 *
 *   - an API-KEY account's credential is its `apiKey`, so the save mirrored the
 *     same secret into `accessToken` — and makeAccount reads
 *     `acct.accessToken || acct.apiKey`, preferring the mirror. Rotating the key
 *     in config.json was then ignored on the next cold start, while a running
 *     server picked it up, so the failure looked like the provider rejecting a
 *     key that reads correctly in the file (#202).
 *   - an `importFrom` account delegates to a credentials file on purpose. One
 *     save materialised the token into config.json, and from then on the copy
 *     won over re-reading the file, so the entry stopped delegating in practice
 *     (#204).
 *
 * Refreshed tokens for ordinary oauth entries still persist — that is the case
 * this write exists for.
 */
function ownsInlineToken(entry) {
  return entry?.type === 'oauth' && !entry.importFrom;
}

// Entries the operator removed in this process, by id.
//
// The save has to tell two things apart that look identical on disk: a row that
// appeared since the last reload (`teamclaude login` while the server runs —
// keep it) and a row the operator just deleted (drop it). Both are "on disk but
// not in memory", and removal is itself a save, so adopting disk-only rows
// without this would resurrect the account the operator was in the middle of
// deleting.
//
// Held on the config object and non-enumerable, so it never reaches JSON.
const REMOVED = Symbol('removedAccountIds');

/** Record that `id` was deliberately removed, so a save does not adopt it back. */
export function markAccountRemoved(config, id) {
  if (!config || !id) return;
  if (!config[REMOVED]) {
    Object.defineProperty(config, REMOVED, { value: new Set(), enumerable: false, writable: true });
  }
  config[REMOVED].add(id);
}

/** The ids removed so far. */
export function removedAccountIds(config) {
  return config?.[REMOVED] || new Set();
}

/**
 * Forget the removals, once a save has written a list that omits them. After
 * that the rows are gone from disk too, so there is nothing left to re-adopt
 * and keeping the ids would only strand them if the operator re-added the same
 * account later.
 */
export function clearRemovedAccountIds(config) {
  if (config?.[REMOVED]) config[REMOVED].clear();
}

// Entries the operator added in this process, by id — the mirror of REMOVED.
//
// A reload now drops a running account no disk row claims (a `teamclaude
// remove` from another shell). The TUI and the MCP endpoint add an account the
// other way round: into memory first, then a save. A reload that reads the
// file in between sees a running account the file does not describe yet and
// would treat the addition as a removal. An id recorded here names an account
// whose save has not landed, and the reload leaves it alone.
//
// Held on the config object and non-enumerable, like REMOVED, so it never
// reaches JSON.
const ADDED = Symbol('addedAccountIds');

/**
 * Record that `id` was added in memory, so a reload does not drop it before its save lands.
 * @param {any} config
 * @param {string|undefined} id
 */
export function markAccountAdded(config, id) {
  if (!config || !id) return;
  if (!config[ADDED]) {
    Object.defineProperty(config, ADDED, { value: new Set(), enumerable: false, writable: true });
  }
  config[ADDED].add(id);
}

/**
 * The ids added so far whose save has not landed.
 * @param {any} config
 * @returns {Set<string>}
 */
export function addedAccountIds(config) {
  return config?.[ADDED] || new Set();
}

/**
 * Forget the additions, once a save has written a list that carries them. From
 * then on the rows are on disk, so a reload pairs them like any other and the
 * ids have nothing left to protect.
 * @param {any} config
 */
export function clearAddedAccountIds(config) {
  if (config?.[ADDED]) config[ADDED].clear();
}

/**
 * Which disk row each config entry merges over, as a Map of config index to disk
 * index. A row is claimed by at most one entry.
 *
 * Evidence before guesswork, in four passes: an exact id, then an account uuid
 * with an organization both records name, then an account uuid alone, then the
 * display name. `sameIdentity` collapses the last three — it compares uuids
 * only when both sides have one, tolerates an organization either side has not
 * stored, and falls back to the name otherwise — so calling it alone lets an
 * entry holding a uuid settle for a namesake's row, or an entry with no
 * organization settle for the row of the same person in another one (#327).
 * Claiming consumes, so that row is then taken from the entry it belonged to,
 * and `importFrom` on it names the file an entry reads its credential from at
 * the next start. findUpsertTarget in identity.js puts the same questions in
 * this order for the login axis.
 *
 * Ids can disagree with disk — a file written before the field existed, or
 * re-minted by another process — which is why they cannot be the only pass.
 *
 * A row the operator removed is claimed by nobody. Removal consults `removedIds`
 * where rows are carried over, so the removed row is not appended as its own
 * entry; without the same check here, the identity fallback matched that row
 * to a surviving namesake and merged its fields in — including `importFrom`,
 * which names the file an entry reads its credential from at the next start, so
 * the survivor was left pointing at the deleted account's credentials (#329).
 */
function claimDiskRows(configAccounts, diskAccounts, removedIds) {
  const rowFor = new Map();
  const taken = new Set();
  for (const [d, diskAcct] of diskAccounts.entries()) {
    if (diskAcct?.id && removedIds.has(diskAcct.id)) taken.add(d);
  }
  const claim = (i, matches) => {
    for (const [d, diskAcct] of diskAccounts.entries()) {
      if (taken.has(d) || !matches(diskAcct)) continue;
      taken.add(d);
      rowFor.set(i, d);
      return;
    }
  };
  configAccounts.forEach((a, i) => { if (a?.id) claim(i, d => d?.id === a.id); });
  configAccounts.forEach((a, i) => { if (!rowFor.has(i) && a?.accountUuid) claim(i, d => d?.accountUuid === a.accountUuid && sameOrg(d, a) === true); });
  configAccounts.forEach((a, i) => { if (!rowFor.has(i) && a?.accountUuid) claim(i, d => d?.accountUuid && sameIdentity(d, a)); });
  configAccounts.forEach((a, i) => { if (!rowFor.has(i)) claim(i, d => sameIdentity(d, a)); });
  return rowFor;
}

/**
 * The account list to write to disk: in-memory config entries carrying live
 * credentials from the account each was built into, merged over the on-disk
 * entry so disk-only fields (e.g. importFrom) survive. An entry with no account
 * keeps what it has — there is no live credential to write.
 *
 * The config-to-disk lookup is a different axis from the config-to-manager one,
 * and claimDiskRows is where it is decided: one row per entry, one entry per row.
 */
export function mergeAccountsForSave(configAccounts, managerAccounts, diskAccounts, removedIds = new Set()) {
  // loadConfig normalises a missing list, but this is the function that threw
  // on one (#330), so it holds its own contract too: no rows is an empty list.
  if (!Array.isArray(diskAccounts)) diskAccounts = [];
  const rowFor = claimDiskRows(configAccounts, diskAccounts, removedIds);

  const merged = configAccounts.map((a, i) => {
    const am = managerAccountFor(managerAccounts, a);
    const live = am && ownsInlineToken(a) ? {
      ...a,
      accessToken: am.credential,
      refreshToken: am.refreshToken,
      expiresAt: am.expiresAt,
    } : a;
    const diskAcct = diskAccounts[rowFor.get(i)];
    const row = diskAcct ? { ...diskAcct, ...live } : live;
    // The spread cannot delete a key, and an import clears the long-lived mark on
    // the running entry only; left on disk, it would stop the account refreshing.
    if (diskAcct && live.longLived !== true) delete row.longLived;
    // `endsAt` is the one account field nothing in this process edits: it is
    // set by `teamclaude ends` or by hand, on disk, and reaches memory at the
    // next reload. So the row is the authority, in both directions. Without
    // this a token-refresh save landing between that write and the reload
    // would put back the end time just cleared, or drop the one just set.
    if (diskAcct) { if (diskAcct.endsAt != null) row.endsAt = diskAcct.endsAt; else delete row.endsAt; }
    // The date belongs to the live refresh token: none known for it means none
    // is saved, whatever the entry or the disk row said about an earlier token.
    return live === a ? row : setRefreshTokenExpiry(row, am.refreshTokenExpiresAt);
  });

  // Carry over rows that exist on disk and not in memory. The list used to be
  // exactly as long as the in-memory one, so an account added by another
  // process since the last reload — `teamclaude login` or `import` while the
  // server runs — was silently dropped by the next save (#205). The refresh
  // handler already re-reads disk for this reason; the save had no equivalent.
  //
  // A claimed row is one the merge above already folded into an entry, so this
  // loop and the claim have to agree on what counts as already represented. The
  // id alone does not agree: two processes mint different ids for the same
  // pre-id row, so every row would look absent and the whole list would double.
  //
  // Except the ones the operator removed: removal is itself a save, so without
  // that check this would resurrect the account being deleted, on the very
  // write that was meant to delete it.
  const claimed = new Set(rowFor.values());
  const keptIds = new Set(merged.map(a => a?.id).filter(Boolean));
  for (const [d, diskAcct] of diskAccounts.entries()) {
    if (claimed.has(d)) continue;
    if (!diskAcct?.id) continue;                 // nothing for removedIds to match; adopting it could undo a removal
    if (keptIds.has(diskAcct.id)) continue;
    if (removedIds.has(diskAcct.id)) continue;
    merged.push(diskAcct);
  }
  return merged;
}

/**
 * Record freshly refreshed tokens on the config entry that manager account
 * `mgrIdx` was built from. Returns the config index written, or -1 if no entry
 * holds its id, in which case nothing is written: an account the config no
 * longer describes has no row of its own, and any row picked for it would be
 * another account's.
 */
export function syncRefreshedTokens(configAccounts, managerAccounts, mgrIdx, newTokens) {
  const i = configIndexFor(configAccounts, managerAccounts, mgrIdx);
  if (i < 0) return -1;
  configAccounts[i].accessToken = newTokens.accessToken;
  configAccounts[i].refreshToken = newTokens.refreshToken;
  configAccounts[i].expiresAt = newTokens.expiresAt;
  setRefreshTokenExpiry(configAccounts[i], newTokens.refreshTokenExpiresAt);
  return i;
}

/**
 * @typedef {{ tokens: Record<string, any>, accept: Set<string>, noInline: { importFrom: string|null, longLived: boolean } | null }} PendingRotation
 *   `accept`: the inline refresh tokens the disk row may hold for this write to
 *   apply (the one it rotated from, and every one it produced). `noInline`: set
 *   when the rotation started from a row with no inline refresh token (an
 *   `importFrom` entry): the write may then go onto a row that still has none
 *   and still has that source mode.
 */

/**
 * @typedef {{ from: string[], noInline: { importFrom: string|null, longLived: boolean } | null }} RotationBaseline
 *   What the account's config row held when a rotation began, copied then (the
 *   row object itself moves on: syncRefreshedTokens writes the new pair onto it).
 */

/**
 * Snapshot the baseline of a rotation: the inline refresh token of the
 * account's in-memory config row (null when no row pairs with it), and `sent`,
 * the refresh token the grant was made with, when there is one. A row with no
 * inline refresh token (an `importFrom` entry) records its source mode instead.
 * @param {Record<string, any>|null} row
 * @param {string|null} [sent]
 * @returns {RotationBaseline}
 */
export function rotationBaseline(row, sent = null) {
  const inline = typeof row?.refreshToken === 'string' && row.refreshToken ? row.refreshToken : null;
  const from = [inline, typeof sent === 'string' && sent ? sent : null].filter((t) => t !== null);
  return { from: [...new Set(from)], noInline: row && !inline ? sourceMode(row) : null };
}

/**
 * The pending write for a new rotation from `baseline` (rotationBaseline, taken
 * when the rotation began). Coalesced onto a write still pending, it keeps that
 * one's baseline and adds its own token.
 * @param {PendingRotation|undefined} pending
 * @param {RotationBaseline} baseline
 * @param {Record<string, any>} tokens
 * @returns {PendingRotation}
 */
export function pendingRotation(pending, baseline, tokens) {
  const produced = typeof tokens.refreshToken === 'string' && tokens.refreshToken ? [tokens.refreshToken] : [];
  if (pending) return { tokens, accept: new Set([...pending.accept, ...produced]), noInline: pending.noInline };
  return { tokens, accept: new Set([...baseline.from, ...produced]), noInline: baseline.noInline };
}

/** @param {Record<string, any>|null|undefined} row */
function sourceMode(row) {
  return { importFrom: typeof row?.importFrom === 'string' ? row.importFrom : null, longLived: row?.longLived === true };
}

/**
 * Write a pending token rotation onto the disk row of its account, but only
 * while that row still descends from it. A row with an inline refresh token
 * must hold the one the rotation started from, or one it produced. A row with
 * none qualifies only when the rotation also started from none, and the row's
 * source mode (`importFrom`, `longLived`) is unchanged. Anything else is a newer
 * credential (a sign-in, an import, a long-lived login while the write waited)
 * and is kept. True when written.
 * @param {Record<string, any>} row
 * @param {PendingRotation} pending
 */
export function applyRefreshedTokens(row, pending) {
  const inline = typeof row.refreshToken === 'string' && row.refreshToken ? row.refreshToken : null;
  const descends = inline
    ? pending.accept.has(inline)
    : pending.noInline != null
      && sourceMode(row).importFrom === pending.noInline.importFrom
      && sourceMode(row).longLived === pending.noInline.longLived;
  if (!descends) return false;
  row.accessToken = pending.tokens.accessToken;
  row.refreshToken = pending.tokens.refreshToken;
  row.expiresAt = pending.tokens.expiresAt;
  setRefreshTokenExpiry(row, pending.tokens.refreshTokenExpiresAt);
  return true;
}

/**
 * The running server's token persistence: the writer that saves each account's
 * rotated tokens to the config, the AccountManager's persister (persist before
 * publish), what the token listener does with tokens installed any other way,
 * and what happens when a grant's save finds another credential on disk.
 *
 * A save goes onto the account's disk row by entry id, under the config lock,
 * only while that row descends from the rotation's baseline (applyRefreshedTokens),
 * and picks up any account added on disk meanwhile so the fleet serves it.
 * A row holding another credential is kept and the save is superseded. No row
 * of that id while the account is still in the fleet is a fault, not a reason
 * to drop the pair: it is said once and the save stays pending, retried.
 * @param {{
 *   accountManager: any,
 *   config: { accounts: Record<string, any>[] },
 *   reload: () => Promise<unknown>,
 *   log?: (line: string) => void,
 *   writerOptions?: Record<string, any>,
 * }} deps
 */
export function createTokenPersistence({ accountManager, config, reload, log = (line) => console.error(line), writerOptions = {} }) {
  /** The disk row's tokens a superseded save found, for the account to adopt. */
  const supersededBy = new WeakMap();
  /** Accounts already told about a missing row in this episode. */
  const noRowReported = new WeakSet();
  const name = (/** @type {any} */ account) => safeLine(account.name, 64);

  /** @param {any} account @param {string|null} [sent] */
  const baselineOf = (account, sent = null) => {
    const i = configIndexFor(config.accounts, accountManager.accounts, account.index);
    return rotationBaseline(i >= 0 ? config.accounts[i] : null, sent);
  };

  /** @param {Record<string, any>} diskConfig */
  const pickUpDiskAccounts = (diskConfig) => {
    // Only add, don't refresh credentials — the caller is about to write the
    // authoritative tokens. A row the TUI is in the middle of removing is not a
    // new account (#422).
    const removed = removedAccountIds(config);
    for (const diskAcct of diskConfig.accounts) {
      if (diskAcct?.id && removed.has(diskAcct.id)) continue;
      if (config.accounts.some(a => sameIdentity(a, diskAcct))) continue;
      // Same object into both lists, so the account carries its entry's id;
      // ensureAccountIds first, in case the entry brought in one this list
      // already uses. See the matching add in sync-accounts.js.
      config.accounts.push(diskAcct);
      ensureAccountIds(config.accounts);
      accountManager.addAccount(diskAcct);
    }
  };

  const writer = createRetryingWriter((/** @type {any} */ account, /** @type {PendingRotation} */ pending) => {
    /** @type {'committed'|'committed-unlocked'|'superseded'} */
    let outcome = 'superseded';
    return atomicConfigUpdate((/** @type {any} */ diskConfig, /** @type {{ locked: boolean }} */ { locked }) => {
      pickUpDiskAccounts(diskConfig);
      const i = account?.id ? diskConfig.accounts.findIndex((/** @type {any} */ a) => a?.id === account.id) : -1;
      if (i < 0) {
        if (!noRowReported.has(account)) {
          noRowReported.add(account);
          log(`[TeamClaude] ERROR: the refreshed token of "${name(account)}" cannot be saved: no row in ${getConfigPath()} carries its entry id. The account keeps serving on it; a restart loads the old token, which is already retired. Sign it in again (teamclaude login) to give it a row.`);
        }
        // Retried like a failed write: the pair is kept, the save stays pending.
        throw new Error('no config row carries its entry id');
      }
      noRowReported.delete(account);
      const row = diskConfig.accounts[i];
      if (!applyRefreshedTokens(row, pending)) {
        log(`[TeamClaude] Refreshed token for "${name(account)}" not saved: its row in ${getConfigPath()} now holds a different credential (signed in or imported again?), which is kept`);
        supersededBy.set(account, { accessToken: row.accessToken, refreshToken: row.refreshToken, expiresAt: row.expiresAt, refreshTokenExpiresAt: row.refreshTokenExpiresAt ?? null });
        return SKIP_WRITE;
      }
      outcome = locked ? 'committed' : 'committed-unlocked';
    }).then(() => outcome);
  }, {
    describe: (/** @type {any} */ account) => `refreshed token of "${name(account)}"`,
    // An account removed from the fleet has no row left to write to.
    keep: (/** @type {any} */ account) => accountManager.accounts.includes(account),
    ...writerOptions,
  });

  return {
    writer,
    /** The AccountManager's token persister: the baseline is the row now, and `sent`.
     * @param {any} account @param {Record<string, any>} tokens @param {{ sent: string }} info */
    persist(account, tokens, { sent }) {
      const baseline = baselineOf(account, sent);
      return writer.writeAndReport(account, (/** @type {PendingRotation|undefined} */ p) => pendingRotation(p, baseline, tokens));
    },
    /**
     * Tokens installed outside a grant (updateAccountTokens: a reload, the
     * credential store): the baseline is taken from the row before the row is
     * moved on to them, then they are saved.
     * Resolves with the save's final outcome (null when no account is at idx).
     * @param {number} idx @param {Record<string, any>} tokens
     */
    installed(idx, tokens) {
      const account = accountManager.accounts[idx];
      if (!account) return Promise.resolve(null);
      const baseline = baselineOf(account);
      syncRefreshedTokens(config.accounts, accountManager.accounts, idx, tokens);
      return writer.write(account, (/** @type {PendingRotation|undefined} */ p) => pendingRotation(p, baseline, tokens));
    },
    /**
     * A grant whose save found another credential on disk: the account takes
     * that row's tokens by entry id, whatever their expiry (a reload's staleness
     * rule would keep the retired pair), or reloads when the row holds no
     * refresh token of its own (an importFrom file, a long-lived login).
     * @param {any} account
     */
    superseded(account) {
      const disk = supersededBy.get(account);
      supersededBy.delete(account);
      if (disk?.refreshToken && accountManager.accounts[account.index] === account) {
        accountManager.updateAccountTokens(account.index, disk);
        return;
      }
      reload().catch((/** @type {any} */ err) => log(`[TeamClaude] Reload after a superseded refresh failed: ${err.message}`));
    },
  };
}
