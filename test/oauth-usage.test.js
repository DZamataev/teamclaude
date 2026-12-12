import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createProxyServer } from '../src/server.js';
import { oauthUsage } from '../src/oauth-usage.js';

// Claude Code reads subscription usage from `GET {ANTHROPIC_BASE_URL}/api/oauth/usage`,
// so the proxy has to answer it from its own quota model. These pin the two
// unit changes (fraction → percent, epoch ms → ISO), the per-model rows Claude
// Code projects into `model_scoped`, the null/omit rules a client needs to tell
// "this plan has no window" from "not read yet", and that the route wins over
// the forwarder for every query spelling.

// Taken from the live fleet aggregate.
const RESET = 1793667600493;
const SUMMARY = {
  aggregate: {
    fiveHour: null,
    weeklyShared: { capacityWeight: 20, utilization: 1, remaining: 0, nextResetAt: RESET },
    weeklySonnet: { capacityWeight: 20, utilization: 1, remaining: 0, nextResetAt: RESET },
    weeklyFable: { capacityWeight: 20, utilization: 0.02, remaining: 0.98, nextResetAt: RESET },
  },
};

const FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/oauth-usage-consumers.json', import.meta.url), 'utf8'),
);

/** @param {string} name */
function fixture(name) {
  const found = FIXTURE.cases.find((entry) => entry.name === name);
  assert.ok(found, `fixture ${name}`);
  return found;
}

// --- A faithful port of the two consumers of this payload -----------------
//
// Claude Code 2.1.337's usage command reads the endpoint's `limits[]` and
// projects it onto `rate_limits.model_scoped`, filtered by its
// overage-included-models allowlist (`zuo` in the installed 2.1.337 bundle);
// T3 Code then parses `rate_limits` in
// apps/server/src/provider/claudeUsageLimits.ts:195-241. The fixture below is
// checked through both, so a shape only this proxy likes fails here.

/** @param {any} entry */
function isScopedEntry(entry) {
  return entry !== null && typeof entry === 'object' && entry.kind === 'weekly_scoped'
    && typeof entry.scope?.model?.display_name === 'string';
}

/**
 * `zuo(limits, allowlist)`: rows kept in response order after filtering, the
 * percent passed through unchanged (the endpoint's 0-100 scale).
 * @param {any} limits
 * @param {string[]} allowlist
 */
function claudeCodeModelScoped(limits, allowlist) {
  const names = allowlist.map((name) => name.toLowerCase());
  if (names.length === 0 || !Array.isArray(limits)) return [];
  return limits
    .filter(isScopedEntry)
    .filter((entry) => names.includes(entry.scope.model.display_name.toLowerCase()))
    .map((entry) => ({
      display_name: entry.scope.model.display_name,
      utilization: entry.percent,
      ...(entry.percent_precise === undefined ? {} : { utilization_precise: entry.percent_precise }),
      resets_at: entry.resets_at,
    }));
}

/**
 * The `rate_limits` T3 receives for a live answer: the endpoint's body with
 * `model_scoped` added, an empty array only when the endpoint answered with a
 * basic window and named no model scope at all (`wyd` in 2.1.337). On a live
 * answer `limits` itself rides along; T3 ignores fields it does not read.
 * @param {any} usage
 * @param {string[]} [allowlist]
 */
function claudeCodeRateLimits(usage, allowlist = FIXTURE.claudeCodeAllowlist) {
  const scoped = claudeCodeModelScoped(usage.limits, allowlist);
  if (scoped.length > 0) return { ...usage, model_scoped: scoped };
  const namesModels = Array.isArray(usage.limits)
    && usage.limits.some((entry) => typeof entry !== 'object' || entry === null || entry.scope?.model != null);
  const answered = Array.isArray(usage.limits)
    && (usage.five_hour != null || usage.seven_day != null)
    && !namesModels;
  return answered ? { ...usage, model_scoped: [] } : usage;
}

const SCOPED_PREFIX = 'seven_day_';
/** @param {string} name */
const scopeToken = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
/** @param {number} value */
const clampPercent = (value) => (Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0);

/** @param {string|null|undefined} value */
function isoFromString(value) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** T3's `claudeUsageResponseToLimits` for the parts this endpoint feeds. */
function t3Windows(rateLimits) {
  if (!rateLimits) return [];
  const windows = [];
  for (const [id, kind, label] of [['five_hour', 'session', 'Session'], ['seven_day', 'weekly', 'Weekly']]) {
    const window = rateLimits[id];
    if (!window || typeof window.utilization !== 'number') continue;
    const resetsAt = isoFromString(window.resets_at);
    windows.push({ id, kind, label, usedPercent: clampPercent(window.utilization), ...(resetsAt ? { resetsAt } : {}) });
  }
  const scoped = Array.isArray(rateLimits.model_scoped) ? rateLimits.model_scoped : [];
  for (const entry of scoped) {
    if (typeof entry?.display_name !== 'string' || typeof entry.utilization !== 'number') continue;
    const resetsAt = isoFromString(entry.resets_at);
    windows.push({
      id: `${SCOPED_PREFIX}${scopeToken(entry.display_name)}`,
      kind: 'weekly',
      label: `Weekly · ${entry.display_name}`,
      usedPercent: clampPercent(entry.utilization),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return windows;
}

test('the aggregate becomes percent used and ISO reset times', () => {
  const out = oauthUsage({
    aggregate: {
      fiveHour: { utilization: 0.26, nextResetAt: Date.UTC(2026, 10, 2, 17, 20) },
      weeklyShared: { utilization: 1, nextResetAt: RESET },
      weeklySonnet: { utilization: 0.523, nextResetAt: RESET },
      weeklyFable: { utilization: 0.02, nextResetAt: RESET },
    },
  });
  assert.deepEqual(out, {
    five_hour: { utilization: 26, resets_at: '2026-11-02T17:20:00.000Z' },
    seven_day: { utilization: 100, resets_at: '2026-11-03T01:00:00.493Z' },
    seven_day_sonnet: null,
    seven_day_opus: null,
  });
  // No account has its own Sonnet meter, so the shared week is not repeated.
  assert.equal('limits' in out, false);
});

test('a plan that meters no window answers null; an unknown one is omitted', () => {
  const noSession = oauthUsage(fixture('no-session-window').summary);
  assert.equal(noSession.five_hour, null, 'every known plan states no 5-hour window');
  assert.deepEqual(noSession.seven_day, { utilization: 40, resets_at: '2026-11-03T01:00:00.493Z' });

  const noWeekly = oauthUsage(fixture('team-seat-no-weekly-window').summary);
  assert.equal(noWeekly.seven_day, null, 'the only known plan states no weekly window');
  assert.deepEqual(noWeekly.five_hour, { utilization: 38, resets_at: '2026-11-02T21:20:00.000Z' });

  const unknown = oauthUsage(fixture('unknown-windows').summary);
  assert.equal('five_hour' in unknown, false, 'not read yet is not "no window"');
  assert.equal('seven_day' in unknown, false);
  assert.deepEqual(unknown, { seven_day_sonnet: null, seven_day_opus: null });

  // One plan that still meters the window, or no known-tier account at all,
  // leaves it unknown rather than stating null for the fleet.
  assert.equal('five_hour' in oauthUsage({
    accounts: [
      { tier: { weight: 1 }, sessionWindow: true },
      { tier: { weight: 5 }, sessionWindow: false },
    ],
  }), false);
  assert.equal('seven_day' in oauthUsage({
    accounts: [
      { tier: { weight: 1 }, weeklyWindow: true },
      { tier: { weight: 5 }, weeklyWindow: false },
    ],
  }), false);
  assert.equal('five_hour' in oauthUsage({
    accounts: [{ tier: { weight: null }, sessionWindow: false }],
  }), false, 'an empty known-tier set is unknown, not exempt');
});

test('a family row exists only where a known plan meters that family', () => {
  const sharedOnly = oauthUsage(fixture('shared-only-account').summary);
  assert.equal(sharedOnly.seven_day_sonnet, null, 'the shared week must not become Sonnet');
  assert.equal('limits' in sharedOnly, false);

  const own = oauthUsage(fixture('own-fable-meter').summary);
  assert.deepEqual(own.limits, [{
    kind: 'weekly_scoped',
    group: 'weekly',
    percent: 80,
    resets_at: '2026-11-04T01:00:00.000Z',
    scope: { model: { display_name: 'Fable' } },
  }]);
  assert.equal(own.seven_day_sonnet, null);
});

test('a mixed pool combines each plan\'s effective capacity by tier weight', () => {
  const out = oauthUsage(fixture('mixed-pool-sonnet').summary);
  // A (20x) has its own Sonnet meter at 90%, B (5x) only the shared week at 60%.
  assert.deepEqual(out.seven_day_sonnet, {
    utilization: 84,
    resets_at: '2026-11-02T01:00:00.000Z',
  });
  assert.deepEqual(out.limits, [{
    kind: 'weekly_scoped',
    group: 'weekly',
    percent: 84,
    resets_at: '2026-11-02T01:00:00.000Z',
    scope: { model: { display_name: 'Sonnet' } },
  }]);
  // Fable has no owner in the pool, so it gets no row at all.
  assert.equal(out.limits.some((entry) => entry.scope.model.display_name === 'Fable'), false);
});

test('a family tie takes the earlier reset of the two terms', () => {
  const out = oauthUsage(fixture('family-tie-earliest-reset').summary);
  assert.deepEqual(out.limits, [{
    kind: 'weekly_scoped',
    group: 'weekly',
    percent: 50,
    resets_at: '2026-11-03T01:00:00.493Z',
    scope: { model: { display_name: 'Fable' } },
  }]);
});

test('overage is compared raw but capped per account before weighting', () => {
  // Equal-weight accounts: A's own Fable is 170% (Wednesday) and beats its
  // shared 100% (Monday), B's shared week is 30% (Thursday). The reset still
  // comes from A's own meter (raw comparison), but A counts as at most a full
  // allowance: (1 + 0.3) / 2 = 0.65, so B's remaining 70% is not erased.
  const MON = 1793581200000;
  const WED = 1793754000000;
  const THU = 1793840400000;
  const shared = (utilization, resetAt) => ({
    fiveHour: null,
    weeklyShared: { utilization, resetAt, source: 'unified7d' },
    weeklySonnet: { utilization, resetAt, source: 'unified7d' },
    weeklyFable: { utilization, resetAt, source: 'unified7d' },
  });
  const out = oauthUsage({
    accounts: [
      {
        tier: { weight: 20 },
        sessionWindow: false,
        weeklyWindow: true,
        buckets: {
          ...shared(1.0, MON),
          weeklyFable: { utilization: 1.7, resetAt: WED, source: 'unified7dFable' },
        },
      },
      { tier: { weight: 20 }, sessionWindow: false, weeklyWindow: true, buckets: shared(0.3, THU) },
    ],
    aggregate: {
      fiveHour: null,
      weeklyShared: { utilization: 0.65, nextResetAt: MON },
      weeklySonnet: { utilization: 0.65, nextResetAt: MON },
      weeklyFable: { utilization: 0.65, nextResetAt: WED },
    },
  });
  assert.deepEqual(out.limits, [{
    kind: 'weekly_scoped',
    group: 'weekly',
    percent: 65,
    resets_at: '2026-11-04T01:00:00.000Z',
    scope: { model: { display_name: 'Fable' } },
  }]);
  assert.deepEqual(out.seven_day, { utilization: 65, resets_at: '2026-11-02T01:00:00.000Z' });
  assert.equal(out.seven_day_sonnet, null, 'no account meters Sonnet itself');
});

test('a negative family reading contributes zero, not negative capacity', () => {
  const RESET_MON = 1793581200000;
  const RESET_THU = 1793840400000;
  const out = oauthUsage({
    accounts: [
      {
        tier: { weight: 20 },
        sessionWindow: false,
        weeklyWindow: true,
        buckets: {
          fiveHour: null,
          weeklyShared: { utilization: 0, resetAt: RESET_MON, source: 'unified7d' },
          weeklySonnet: { utilization: 0, resetAt: RESET_MON, source: 'unified7d' },
          weeklyFable: { utilization: -0.5, resetAt: RESET_MON, source: 'unified7dFable' },
        },
      },
      {
        tier: { weight: 5 },
        sessionWindow: false,
        weeklyWindow: true,
        buckets: {
          fiveHour: null,
          weeklyShared: { utilization: 0.6, resetAt: RESET_THU, source: 'unified7d' },
          weeklySonnet: { utilization: 0.6, resetAt: RESET_THU, source: 'unified7d' },
          weeklyFable: { utilization: 0.6, resetAt: RESET_THU, source: 'unified7d' },
        },
      },
    ],
    aggregate: {
      fiveHour: null,
      weeklyShared: { utilization: 0.12, nextResetAt: RESET_MON },
      weeklySonnet: { utilization: 0.12, nextResetAt: RESET_MON },
      weeklyFable: { utilization: 0.12, nextResetAt: RESET_MON },
    },
  });
  // The 20x account's raw -0.5 is floored to 0: (20*0 + 5*0.6) / 25 = 0.12.
  assert.deepEqual(out.limits, [{
    kind: 'weekly_scoped',
    group: 'weekly',
    percent: 12,
    resets_at: '2026-11-02T01:00:00.000Z',
    scope: { model: { display_name: 'Fable' } },
  }]);
});

test('an unrepresentable reset keeps the row and the rest of the response', () => {
  const sharedReset = 1793667600493;
  for (const reset of [8.64e15 + 1, Number.MAX_SAFE_INTEGER]) {
    const out = oauthUsage({
      accounts: [{
        tier: { weight: 20 },
        sessionWindow: true,
        weeklyWindow: true,
        buckets: {
          fiveHour: { utilization: 0.25, resetAt: 1793654400000, source: 'unified5h' },
          weeklyShared: { utilization: 0.4, resetAt: sharedReset, source: 'unified7d' },
          weeklySonnet: { utilization: 0.4, resetAt: sharedReset, source: 'unified7d' },
          weeklyFable: { utilization: 0.8, resetAt: reset, source: 'unified7dFable' },
        },
      }],
      aggregate: {
        fiveHour: { utilization: 0.25, nextResetAt: 1793654400000 },
        weeklyShared: { utilization: 0.4, nextResetAt: sharedReset },
      },
    });
    assert.equal(out.limits[0].resets_at, null, `${reset} is not an ISO time`);
    assert.equal(out.limits[0].percent, 80);
    assert.deepEqual(out.seven_day, { utilization: 40, resets_at: '2026-11-03T01:00:00.493Z' });
    assert.doesNotThrow(() => JSON.stringify(out));
  }
});

test('percent used floors below 100 and never rounds a near-full window into exhaustion', () => {
  const cases = [
    [0.99996, 99.99],
    [1, 100],
    [0.523, 52.3],
    [0.0003, 0.03],
    [0.999999, 99.99],
    [100.5, 100],
  ];
  for (const [fraction, percent] of cases) {
    const out = oauthUsage({ aggregate: { weeklyShared: { utilization: fraction, nextResetAt: RESET } } });
    assert.equal(out.seven_day.utilization, percent, `${fraction} → ${percent}`);
  }
});

test('the payload carries only the windows and fields the endpoints document', () => {
  const out = oauthUsage(fixture('own-fable-meter').summary);
  assert.deepEqual(Object.keys(out), ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_opus', 'limits']);
  assert.deepEqual(Object.keys(out.limits[0]), ['kind', 'group', 'percent', 'resets_at', 'scope']);
  assert.deepEqual(Object.keys(out.limits[0].scope.model), ['display_name']);
  const body = JSON.stringify(out);
  for (const forbidden of ['extra_usage', 'spend', 'cedar_ember']) {
    assert.equal(body.includes(forbidden), false, `${forbidden} must never be emitted`);
  }
  // The no-family answer omits the list rather than claiming an empty one.
  assert.equal('limits' in oauthUsage(fixture('shared-only-account').summary), false);
});

test('the consumer fixture projects through Claude Code and T3 Code unchanged', () => {
  for (const entry of FIXTURE.cases) {
    const usage = oauthUsage(entry.summary);
    assert.deepEqual(usage, entry.usage, `${entry.name}: /api/oauth/usage`);
    const rateLimits = claudeCodeRateLimits(usage);
    assert.deepEqual(rateLimits, entry.rateLimits, `${entry.name}: Claude Code rate_limits`);
    assert.deepEqual(t3Windows(rateLimits), entry.t3Windows, `${entry.name}: T3 Code windows`);
  }
});

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function upstreamStub() {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    req.resume();
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'x-api-key header is required' } }));
  });
  return { server, hits: () => hits };
}

test('the route answers locally for every query spelling and never forwards', async () => {
  const upstream = upstreamStub();
  const upstreamPort = await listen(upstream.server);
  const am = { getQuotaSummary: () => SUMMARY };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await listen(proxy);
  const origin = `http://127.0.0.1:${port}`;
  try {
    const expected = oauthUsage(SUMMARY);
    for (const qs of ['', '?cedar_ember=1', '?at_wall=1&skip_spend=1', '?at_wall=1&cedar_ember=1&skip_spend=1']) {
      const res = await fetch(`${origin}/api/oauth/usage${qs}`, { headers: { 'x-api-key': 'secret' } });
      assert.equal(res.status, 200, qs);
      assert.equal(res.headers.get('content-type'), 'application/json', qs);
      assert.deepEqual(await res.json(), expected, qs);
    }
    assert.equal(upstream.hits(), 0, 'the usage route must not reach upstream');
  } finally {
    proxy.close();
    upstream.server.close();
  }
});

test('the usage route sits behind the same key gate as /teamclaude/quota', async () => {
  const am = { getQuotaSummary: () => SUMMARY };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: 'http://127.0.0.1:9' });
  const port = await listen(proxy);
  const origin = `http://127.0.0.1:${port}`;
  try {
    // A forwarded loopback request loses the exemption, so the key is the only
    // way in — the same answer the control routes give.
    for (const path of ['/api/oauth/usage?cedar_ember=1', '/teamclaude/quota']) {
      const res = await fetch(`${origin}${path}`, { headers: { 'x-forwarded-for': '203.0.113.7' } });
      assert.equal(res.status, 401, path);
      assert.deepEqual(await res.json(), {
        type: 'error',
        error: { type: 'authentication_error', message: 'Invalid proxy API key' },
      }, path);
    }
  } finally {
    proxy.close();
  }
});

test('a valid key reaches both routes through a forwarding proxy', async () => {
  const am = { getQuotaSummary: () => SUMMARY };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: 'http://127.0.0.1:9' });
  const port = await listen(proxy);
  const origin = `http://127.0.0.1:${port}`;
  try {
    // The success path must not rest on the loopback exemption: valid keys are
    // the only thing a remote deployment has, and they are easy to break.
    const expected = oauthUsage(SUMMARY);
    for (const path of ['/api/oauth/usage?cedar_ember=1', '/teamclaude/quota']) {
      for (const headers of [
        { 'x-forwarded-for': '203.0.113.7', 'x-api-key': 'secret' },
        { 'x-forwarded-for': '203.0.113.7', authorization: 'Bearer secret' },
      ]) {
        const res = await fetch(`${origin}${path}`, { headers });
        assert.equal(res.status, 200, `${path} ${JSON.stringify(Object.keys(headers))}`);
        if (path.startsWith('/api/')) assert.deepEqual(await res.json(), expected, path);
      }
    }
  } finally {
    proxy.close();
  }
});

test('a pinned base URL answers the usage route locally too', async () => {
  const upstream = upstreamStub();
  const upstreamPort = await listen(upstream.server);
  // The deprecated /tc-acct/<pin> base URL reaches /api/oauth/usage only after
  // the pin segment is stripped, so the route has to answer that shape as well.
  const am = {
    accounts: [{ name: 'pinned-account' }],
    getQuotaSummary: () => SUMMARY,
  };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await listen(proxy);
  const origin = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${origin}/tc-acct/pinned-account/api/oauth/usage?at_wall=1`, {
      headers: { 'x-forwarded-for': '203.0.113.7', 'x-api-key': 'secret' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), oauthUsage(SUMMARY));
    assert.equal(upstream.hits(), 0, 'a pinned usage request must not reach upstream');
  } finally {
    proxy.close();
    upstream.server.close();
  }
});
