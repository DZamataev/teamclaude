import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildQuotaSummary } from '../src/quota-summary.js';

// T3 Code's other Claude limit path, kept separate from the Claude Code
// `/api/oauth/usage` one: an API-key session reports `rate_limits_available:
// false`, so T3 reads `GET {origin}/teamclaude/quota` with the client key and
// parses the aggregate itself (claudeUsageLimits.ts:276-362,
// claudeQuotaResponseToWindows). That body is fractions 0..1 with epoch-ms
// resets, and an inference-scoped key gets `{aggregate}` alone. These cases
// pin the inference-key body so a producer-side unit change or a dropped
// bucket fails here rather than in a live T3 session.

const FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/teamclaude-quota-consumers.json', import.meta.url), 'utf8'),
);

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

/** @param {number} value */
function clampPercent(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

/** T3's isoFromEpochMillis: epoch ms in, ISO string only for a Date it can represent. */
function isoFromEpochMillis(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** @param {string} name */
function scopedWindowShape(name) {
  return {
    id: `seven_day_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
    kind: 'weekly',
    label: `Weekly · ${name}`,
    windowDurationMins: WEEK_MINS,
  };
}

/**
 * `quotaWindow`: a fraction plus epoch-ms reset becomes a percent floored to
 * one decimal, with 100 only at or over a full window.
 * @param {any} bucket
 * @param {{id: string, kind: string, label: string, windowDurationMins: number}} window
 */
function quotaWindow(bucket, window) {
  if (!bucket || typeof bucket.utilization !== 'number' || !Number.isFinite(bucket.utilization)) {
    return undefined;
  }
  const resetsAt = isoFromEpochMillis(bucket.nextResetAt);
  const usedPercent = bucket.utilization >= 1
    ? 100
    : clampPercent(Math.floor(bucket.utilization * 1000) / 10);
  return { ...window, usedPercent, ...(resetsAt ? { resetsAt } : {}) };
}

/**
 * `decodeTeamclaudeQuota`: an object with an object `aggregate` whose four
 * window keys are optional and nullable. Any other shape is not a teamclaude
 * quota answer.
 * @param {unknown} body
 */
function decodeQuota(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const aggregate = /** @type {any} */ (body).aggregate;
  if (aggregate === null || typeof aggregate !== 'object' || Array.isArray(aggregate)) return undefined;
  for (const key of ['fiveHour', 'weeklyShared', 'weeklySonnet', 'weeklyFable']) {
    const value = aggregate[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  }
  return aggregate;
}

/** A faithful port of T3's claudeQuotaResponseToWindows. */
function claudeQuotaResponseToWindows(body) {
  const aggregate = decodeQuota(body);
  if (aggregate === undefined) return undefined;
  const known = ['fiveHour', 'weeklyShared', 'weeklySonnet', 'weeklyFable'];
  if (!known.some((bucket) => bucket in aggregate)) return undefined;
  const windows = [];
  const basic = [
    ['fiveHour', { id: 'five_hour', kind: 'session', label: 'Session', windowDurationMins: SESSION_MINS }],
    ['weeklyShared', { id: 'seven_day', kind: 'weekly', label: 'Weekly', windowDurationMins: WEEK_MINS }],
  ];
  for (const [bucket, window] of basic) {
    const mapped = quotaWindow(aggregate[bucket], window);
    if (mapped) windows.push(mapped);
  }
  const sharedPercent = windows.find((window) => window.id === 'seven_day')?.usedPercent;
  for (const [bucket, name] of [['weeklySonnet', 'Sonnet'], ['weeklyFable', 'Fable']]) {
    const mapped = quotaWindow(aggregate[bucket], scopedWindowShape(name));
    // A plan without a bucket of its own reports the shared week here; drawing
    // it would repeat the same bar and hide which limit actually bites.
    if (mapped && mapped.usedPercent !== sharedPercent) windows.push(mapped);
  }
  return windows;
}

test('the inference-key quota body feeds T3 Code\'s fallback parser', () => {
  for (const entry of FIXTURE.cases) {
    const summary = buildQuotaSummary(entry.accounts);
    const body = { aggregate: summary.aggregate };
    assert.deepEqual(Object.keys(body), ['aggregate'], `${entry.name}: inference body is aggregate-only`);
    assert.deepEqual(
      Object.keys(body.aggregate),
      ['fiveHour', 'weeklyShared', 'weeklySonnet', 'weeklyFable'],
      `${entry.name}: aggregate keeps its window buckets`,
    );
    assert.deepEqual(claudeQuotaResponseToWindows(body), entry.windows, entry.name);
    assert.doesNotThrow(() => JSON.stringify(body), `${entry.name}: serializes`);
  }
});
