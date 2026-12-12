// Claude Code reads subscription usage from `GET {ANTHROPIC_BASE_URL}/api/oauth/usage`
// rather than from the rate-limit headers on a completion. The proxy models
// quota internally, so it has to answer that endpoint in the client's shape:
// percentages USED, 0..100 (the quota model keeps fractions 0..1) and ISO-8601
// reset times (the model keeps epoch milliseconds).
//
// Anthropic's answer also carries `limits[]`, the per-model weekly caps Claude
// Code projects into `model_scoped` after filtering them by its overage
// allowlist. The fleet rows below are effective pool capacity, not only the
// accounts that meter the family: family spend also counts against the shared
// weekly window, so that window bounds a family even where it has no meter.

/** A family row's own bucket and the source tag that marks it as its own meter. */
const FAMILIES = {
  sonnet: { bucket: 'weeklySonnet', source: 'unified7dSonnet', name: 'Sonnet' },
  fable: { bucket: 'weeklyFable', source: 'unified7dFable', name: 'Fable' },
};

/** @param {unknown} value */
function clamp01(value) {
  return Math.max(0, Math.min(1, Number(value)));
}

/**
 * The client shows one decimal and treats 100 as exhausted, so a fraction just
 * short of full must not round into it. The epsilon only absorbs binary noise
 * (0.0003 * 10000 is just below 3), and the cap keeps it from crossing 100.
 * @param {unknown} value
 * @returns {number|null}
 */
function percentUsed(value) {
  const u = Number(value);
  if (!Number.isFinite(u)) return null;
  if (u >= 1) return 100;
  return Math.min(99.99, Math.floor(clamp01(u) * 10000 + 1e-7) / 100);
}

/**
 * A reset the client can carry. The pool accepts finite numeric readings
 * outside JavaScript's Date range, so an unrepresentable one is unknown
 * (`null`), never an exception that costs the whole response.
 * @param {unknown} ms
 */
function isoReset(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** @param {any} bucket */
function windowValue(bucket) {
  if (bucket == null) return undefined;
  const utilization = percentUsed(bucket.utilization);
  if (utilization == null) return undefined;
  return { utilization, resets_at: isoReset(bucket.nextResetAt) };
}

/**
 * A window the aggregates leave out is `null` only when the pool knows every
 * account meters none of it; nothing known means the window is simply omitted.
 * @param {any} bucket
 * @param {'sessionWindow'|'weeklyWindow'} flag
 * @param {any[]} accounts
 */
function statedWindow(bucket, flag, accounts) {
  const value = windowValue(bucket);
  if (value) return value;
  if (accounts.length > 0 && accounts.every(account => account[flag] === false)) return null;
  return undefined;
}

// Backend windows carry the provider's own units, so they never join a fleet
// aggregate; the same exclusion the account aggregates apply by source.
// Readings stay raw above 1 (overage is real, and it must win the comparison
// and the weighting before the wire conversion caps the pool value), but a
// negative reading is floored at 0: no reading can mean negative spend.
/** @param {any} bucket */
function reading(bucket) {
  if (bucket == null || String(bucket.source).startsWith('backend')) return null;
  const utilization = Number(bucket.utilization);
  if (!Number.isFinite(utilization)) return null;
  const resetAt = Number(bucket.resetAt);
  return {
    utilization: Math.max(0, utilization),
    resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null,
  };
}

/** The earlier of two known resets; an unknown one does not win a tie.
 * @param {number|null} a
 * @param {number|null} b
 */
function earlier(a, b) {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return Math.min(a, b);
}

/**
 * Effective pool capacity of one family: per known-weight account the larger
 * of its own family reading and its shared weekly reading, compared raw and
 * weighted by tier after capping that contribution at a full allowance.
 * `percentUsed` caps the final pool value.
 * A row exists only when at least one account has its own meter; the accounts
 * without one still contribute their shared reading.
 * @param {any[]} accounts
 * @param {{bucket: string, source: string, name: string}} family
 * @returns {{utilization: number|null, resets_at: string|null}|null}
 */
function familyRow(accounts, family) {
  let capacityWeight = 0;
  let usedWeight = 0;
  let nextResetAt = null;
  let ownMeter = false;
  for (const account of accounts) {
    const weight = account?.tier?.weight;
    if (weight == null) continue;
    const ownBucket = account.buckets?.[family.bucket];
    const own = ownBucket?.source === family.source ? reading(ownBucket) : null;
    const shared = reading(account.buckets?.weeklyShared);
    if (own) ownMeter = true;
    let effective;
    let resetAt;
    if (own && (shared == null || own.utilization > shared.utilization)) {
      effective = own.utilization;
      resetAt = own.resetAt;
    } else if (shared && (own == null || shared.utilization > own.utilization)) {
      effective = shared.utilization;
      resetAt = shared.resetAt;
    } else if (own && shared) {
      effective = own.utilization;
      resetAt = earlier(own.resetAt, shared.resetAt);
    } else {
      continue;
    }
    capacityWeight += weight;
    // Compare raw so overage picks the tighter window, but count at most a
    // full allowance per account: one account's paid overage must not erase
    // another account's remaining included capacity (as the shared aggregate
    // measures it).
    usedWeight += weight * Math.min(1, effective);
    if (resetAt != null && (nextResetAt == null || resetAt < nextResetAt)) nextResetAt = resetAt;
  }
  if (!ownMeter || capacityWeight === 0) return null;
  return { utilization: percentUsed(usedWeight / capacityWeight), resets_at: isoReset(nextResetAt) };
}

/**
 * Append one `weekly_scoped` entry for a family row.
 * @param {any[]} limits
 * @param {{utilization: number|null, resets_at: string|null}|null} row
 * @param {string} name
 */
function pushLimit(limits, row, name) {
  if (!row) return;
  limits.push({
    kind: 'weekly_scoped',
    group: 'weekly',
    percent: row.utilization,
    resets_at: row.resets_at,
    scope: { model: { display_name: name } },
  });
}

/**
 * Translate an AccountManager#getQuotaSummary() payload into /api/oauth/usage.
 * @param {any} summary
 * @returns {Record<string, any>}
 */
export function oauthUsage(summary) {
  const aggregate = summary?.aggregate ?? {};
  const accounts = Array.isArray(summary?.accounts) ? summary.accounts : [];
  /** @type {any[]} */
  const weighted = [];
  for (const account of accounts) {
    if (account?.tier?.weight != null) weighted.push(account);
  }
  /** @type {Record<string, any>} */
  const usage = {};

  const fiveHour = statedWindow(aggregate.fiveHour, 'sessionWindow', weighted);
  if (fiveHour !== undefined) usage.five_hour = fiveHour;
  const sevenDay = statedWindow(aggregate.weeklyShared, 'weeklyWindow', weighted);
  if (sevenDay !== undefined) usage.seven_day = sevenDay;

  const sonnet = familyRow(accounts, FAMILIES.sonnet);
  const fable = familyRow(accounts, FAMILIES.fable);
  // The CLI still reads the legacy key; it means the Sonnet row, not the
  // shared week repeated (which a plan with no Sonnet meter would make it).
  usage.seven_day_sonnet = sonnet;
  // Opus has no fleet bucket; saying null is "unknown", an object would invent it.
  usage.seven_day_opus = null;

  /** @type {any[]} */
  const limits = [];
  pushLimit(limits, fable, FAMILIES.fable.name);
  pushLimit(limits, sonnet, FAMILIES.sonnet.name);
  // An omitted list is "unknown"; an empty one would claim no family window.
  if (limits.length > 0) usage.limits = limits;
  return usage;
}
