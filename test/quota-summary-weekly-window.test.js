import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQuotaSummary } from '../src/quota-summary.js';
import { oauthUsage } from '../src/oauth-usage.js';

// `weeklyWindow` is the weekly counterpart of `sessionWindow`: the quota model
// records what a reading said about the plan, and /api/oauth/usage needs it to
// tell "this plan meters no weekly window" (an explicit null) from "not read
// yet" (the window is omitted).
const RESET = Date.now() + 86_400_000;

test('weeklyWindow follows weeklyWindowStated and is null until one has said', () => {
  const summary = buildQuotaSummary([
    { name: 'no-weekly', type: 'oauth', quota: { weeklyWindowStated: false } },
    { name: 'weekly', type: 'oauth', quota: { weeklyWindowStated: true } },
    { name: 'unread', type: 'oauth', quota: {} },
  ]);
  assert.deepEqual(summary.accounts.map(account => account.weeklyWindow), [false, true, null]);
  assert.deepEqual(summary.accounts.map(account => account.sessionWindow), [null, null, null]);
});

test('a fleet where every known plan meters no weekly window answers seven_day null', () => {
  const summary = buildQuotaSummary([
    {
      name: 'team',
      type: 'oauth',
      seatTier: 'team_standard',
      quota: {
        weeklyWindowStated: false,
        unified5h: 0.38,
        unified5hReset: RESET,
        sessionWindowStated: true,
      },
    },
  ]);
  assert.equal(summary.accounts[0].weeklyWindow, false);
  assert.deepEqual(oauthUsage(summary).seven_day, null);
});

test('a fleet where every known plan meters no 5-hour window answers five_hour null', () => {
  const summary = buildQuotaSummary([
    {
      name: 'ultra',
      type: 'oauth',
      rateLimitTier: 'default_claude_max_20x',
      quota: {
        sessionWindowStated: false,
        unified7d: 0.5,
        unified7dReset: RESET,
        weeklyWindowStated: true,
      },
    },
    // A Codex plan has no Claude tier weight, so it neither counts as known
    // nor keeps the 5-hour window from being stated null.
    { name: 'codex', type: 'codex', quota: { sessionWindowStated: false } },
  ]);
  assert.equal(summary.aggregate.fiveHour, null);
  assert.equal(oauthUsage(summary).five_hour, null);
});
