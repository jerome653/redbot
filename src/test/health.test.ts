import { test } from 'node:test';
import assert from 'node:assert/strict';
import { counters, assess, sameLocalDay, type Observation } from '../health.js';
import { policy } from '../policy.js';
import type { HistoryEntry, HistoryKind } from '../types.js';

const NOW = new Date('2026-07-23T18:00:00.000Z');
const ACC = 'docs-architect';

const at = (isoOffsetMinutes: number): string =>
  new Date(NOW.getTime() - isoOffsetMinutes * 60_000).toISOString();

const h = (kind: HistoryKind, minutesAgo: number, data?: Record<string, unknown>): HistoryEntry => ({
  ts: at(minutesAgo),
  kind,
  account: ACC,
  summary: `${kind} ${minutesAgo}m ago`,
  ...(data ? { data } : {})
});

/* ---- L5: the daily ceiling and quiet hours must agree on where a day ends ---- */

test('sameLocalDay: two instants that are one UTC day but the same Manila day count as one day', async () => {
  // 2026-07-23T18:00Z is 2026-07-24 02:00 in Manila (UTC+8); 2026-07-23T20:00Z is 2026-07-24
  // 04:00 Manila. Same UTC date (the 23rd) — but also the same Manila date (the 24th).
  const a = new Date('2026-07-23T18:00:00Z');
  const b = new Date('2026-07-23T20:00:00Z');
  assert.equal(sameLocalDay(a, b, 'Asia/Manila'), true);
});

test('sameLocalDay: the same UTC day can be two different Manila days', async () => {
  // 2026-07-23T10:00Z is 18:00 on the 23rd in Manila; 2026-07-23T17:00Z is 01:00 on the 24th.
  // Same UTC date, DIFFERENT Manila date — the case the old UTC-only count got wrong, letting
  // replies from the account's previous local evening not count against today's ceiling.
  const a = new Date('2026-07-23T10:00:00Z');
  const b = new Date('2026-07-23T17:00:00Z');
  assert.equal(sameLocalDay(a, b, 'Asia/Manila'), false);
  assert.equal(sameLocalDay(a, b), true, 'without a zone it is still the same UTC day');
});

test('sameLocalDay: an unreadable zone falls back to UTC rather than throwing', async () => {
  const a = new Date('2026-07-23T10:00:00Z');
  const b = new Date('2026-07-23T17:00:00Z');
  assert.equal(sameLocalDay(a, b, 'Nowhere/Nothing'), true);
});

const o = (
  kind: Observation['kind'],
  minutesAgo: number,
  value?: Observation['value']
): Observation => ({
  ts: at(minutesAgo),
  account: ACC,
  kind,
  vector: 'signed-in',
  ...(value !== undefined ? { value } : {})
});

/** A settled account: measured karma, well past the age threshold. */
const SETTLED: Observation[] = [
  o('karma', 60, 500),
  { ts: at(60), account: ACC, kind: 'account-created', vector: 'signed-in', value: '2024-01-01T00:00:00.000Z' }
];

const state = async (history: HistoryEntry[], observations: Observation[] = SETTLED) =>
  assess(await counters(ACC, NOW, { history, observations }), NOW);

test('a quiet, settled account is Healthy and may publish', async () => {
  const v = await state([h('read', 120)]);
  assert.equal(v.state, 'Healthy');
  assert.equal(v.mayPublish, true);
});

test('unmeasured karma is a Caution, not an assumption', async () => {
  const v = await state([], []);
  assert.equal(v.state, 'Caution');
  assert.equal(v.mayPublish, true);
  assert.ok(v.reasons.some((r) => /never been measured/.test(r)));
});

test('single-digit karma is a Caution', async () => {
  const v = await state([], [o('karma', 30, 1)]);
  assert.equal(v.state, 'Caution');
  assert.ok(v.reasons.some((r) => /karma 1 is below/.test(r)));
});

test('a new account is a Caution', async () => {
  const v = await state([], [
    o('karma', 30, 500),
    { ts: at(30), account: ACC, kind: 'account-created', vector: 'signed-in', value: at(60 * 24 * 3) }
  ]);
  assert.equal(v.state, 'Caution');
  assert.ok(v.reasons.some((r) => /days old/.test(r)));
});

test('the daily reply ceiling forces a Cooldown that no clock lifts', async () => {
  /* One publish.ok per allowed reply, generated FROM the policy rather than three literals. The
     assertion below already read `policy.maxRepliesPerDay.value`, so the fixture and the assertion
     disagreed the moment the ceiling moved — the test was pinned to 3 in its data and to the policy
     in its check. */
  const replies = Array.from(
    { length: policy.maxRepliesPerDay.value },
    (_, i) => h('publish.ok', 600 - i * 20)
  );
  const v = await state(replies);
  assert.equal(v.state, 'Cooldown');
  assert.equal(v.mayPublish, false);
  assert.equal(v.resumeAt, null, 'a daily ceiling must not advertise a resume time');
  assert.ok(v.counters.repliesToday === policy.maxRepliesPerDay.value);
});

test('replies are spaced — a Cooldown right after one, with a resume time', async () => {
  // On a WEEKEND the cap is 5, so a single reply is below the daily ceiling and the only cooldown
  // is the spacing one — which is what this pins. (On a weekday the cap is 1, where one reply also
  // trips the ceiling; that no-clock case is the ceiling test above.)
  const WEEKEND = new Date('2026-07-25T04:00:00Z'); // Saturday 12:00 Manila
  const recent = new Date(WEEKEND.getTime() - 10 * 60_000).toISOString();
  const history: HistoryEntry[] = [{ ts: recent, kind: 'publish.ok', account: ACC, summary: 'publish 10m ago' }];
  const v = assess(await counters(ACC, WEEKEND, { history, observations: SETTLED }), WEEKEND);
  assert.equal(v.state, 'Cooldown');
  assert.equal(v.mayPublish, false);
  assert.ok(v.resumeAt, 'spacing cooldown should say when it lifts');
});

test('a PUBLISH-path 429 cools the account off, and the cooldown expires', async () => {
  const hot = await state([h('ratelimit', 5, { stage: 'publish' })]);
  assert.equal(hot.state, 'Cooldown');
  assert.equal(hot.mayPublish, false);

  const cooled = await state([h('ratelimit', 31, { stage: 'publish' })]);
  assert.equal(cooled.state, 'Healthy');
  assert.equal(cooled.mayPublish, true);
});

test('a READ-path 429 is a Caution, not a Cooldown — it must not block publishing', async () => {
  /**
   * THE DEFECT THIS PINS, and it is why this install posted nothing for nine days.
   *
   * `ratelimit` was one kind covering two unrelated facts. src/commands/read.ts writes it from
   * three places (:62, :90, :119) when COLLECTING is throttled; src/commands/reply.ts:126 writes
   * it when the PUBLISH path is. health.ts filtered on the kind alone, so a throttle on reading
   * produced `mayPublish: false`, gates.ts:363 turned that into a `health` block, :415 made it an
   * advisory, and the unattended publish rule refused on it.
   *
   * The loop reads 12 subreddits and 13 searches per cycle, so it rate-limited ITSELF and then
   * declined to post because it was rate-limited. Measured 2026-09-27: 50 `ratelimit` rows, all
   * read-path (43 matching read.ts's two message shapes, 7 matching its third, ZERO carrying a
   * permalink from reply.ts:126) against 0 `publish.attempt` rows ever. A cycle spends ~20
   * minutes collecting and the cooldown is 30, so the window was never open when drafting
   * finished.
   *
   * A read throttle is still worth SAYING — it stays a Caution, visible in the reasons, because
   * losing the signal entirely would be the opposite mistake.
   */
  const v = await state([h('ratelimit', 5, { stage: 'read' })]);
  assert.equal(v.state, 'Caution', 'a read throttle is worth noting');
  assert.equal(v.mayPublish, true, 'but it must NOT stop a publish');
  assert.ok(v.reasons.some((r) => /rate.?limit|throttl/i.test(r)),
    'and the reason must still be reported, or the signal is lost rather than reclassified');
});

test('a legacy 429 with no stage is treated as read-path', async () => {
  /* Every one of the 50 rows already on this install predates the `stage` field, and all 50 were
     proven read-path: 0 carry a permalink (reply.ts:126's only shape) and `publish.attempt` has
     never been written, so the publish path has never run. Defaulting an unstaged row to
     `publish` would keep every one of them blocking forever, on a fact none of them records. */
  const v = await state([h('ratelimit', 5)]);
  assert.equal(v.mayPublish, true, 'an unstaged legacy row must not block publishing');
});

test('one observed removal blocks posting for a day', async () => {
  const v = await state([], [...SETTLED, o('reply-marked-removed', 60)]);
  assert.equal(v.state, 'Cooldown');
  assert.equal(v.mayPublish, false);
});

test('two observed removals is a Stop', async () => {
  const v = await state([], [...SETTLED, o('reply-marked-removed', 60), o('reply-marked-removed', 2000)]);
  assert.equal(v.state, 'Stop');
  assert.equal(v.mayPublish, false);
  assert.ok(v.reasons.some((r) => /pattern, not noise/.test(r)));
});

test('a suspension notice is a Stop, and says why replacing the account is not the answer', async () => {
  const v = await state([], [...SETTLED, o('account-suspended-notice', 30)]);
  assert.equal(v.state, 'Stop');
  assert.ok(v.reasons.some((r) => /ban evasion/.test(r)));
});

test('Stop wins over Cooldown', async () => {
  const v = await state([h('ratelimit', 1)], [...SETTLED, o('account-suspended-notice', 30)]);
  assert.equal(v.state, 'Stop');
});

test('repeated login failure stops rather than probes', async () => {
  const v = await state([h('login.fail', 30), h('login.fail', 20)]);
  assert.equal(v.state, 'Stop');
  assert.equal(v.mayPublish, false);
});

test('a reply invisible to a signed-out browser is reported as an observation, not a cause', async () => {
  const v = await state([], [
    ...SETTLED,
    { ts: at(30), account: ACC, kind: 'reply-absent-signed-out', vector: 'signed-out', value: false }
  ]);
  assert.equal(v.state, 'Caution');
  const reason = v.reasons.find((r) => /signed-out browser/.test(r));
  assert.ok(reason, 'the observation should be surfaced');
  assert.ok(/does not establish/.test(reason!), 'the reason must not claim a cause');
});

/* ---- blind signed-out probe alarm ---- */

/* A publish far enough in the past that neither the 45-min spacing cooldown nor the daily ceiling
   fires (NOW is a Thursday, so the weekday cap applies and one 10-day-old post is well clear). */
const POSTED_10D_AGO = h('publish.ok', 60 * 24 * 10);

test('posts but zero signed-out readings -> BLIND probe Caution, publishing still allowed', async () => {
  const v = await state([POSTED_10D_AGO], SETTLED);
  assert.equal(v.state, 'Caution', 'a blind instrument is a caution, not a stop');
  assert.equal(v.mayPublish, true, 'a blind probe must NOT stop posting');
  assert.ok(v.counters.publishes30d >= 1, 'the post is counted in 30d');
  assert.equal(v.counters.signedOutReadings30d, 0, 'no signed-out reading was recorded');
  assert.ok(v.reasons.some((r) => /SIGNED-OUT PROBE BLIND/.test(r)), 'the blind reason must be surfaced');
});

test('posts WITH at least one signed-out reading -> not flagged blind', async () => {
  const v = await state([POSTED_10D_AGO], [...SETTLED, o('reply-visible-signed-out', 120)]);
  assert.equal(v.counters.signedOutReadings30d, 1, 'the signed-out reading is counted');
  assert.ok(!v.reasons.some((r) => /PROBE BLIND/.test(r)), 'a probe that is reading is not blind');
  assert.equal(v.state, 'Healthy');
});

test('zero posts -> never flagged blind, even with zero signed-out readings', async () => {
  const v = await state([], SETTLED);
  assert.equal(v.counters.publishes30d, 0, 'nothing posted');
  assert.equal(v.counters.signedOutReadings30d, 0, 'nothing read');
  assert.ok(!v.reasons.some((r) => /PROBE BLIND/.test(r)), 'nothing to measure is not blindness');
  assert.equal(v.state, 'Healthy');
});

test('blind AND an existing Stop -> stays Stop, mayPublish false, blind reason does not flip it', async () => {
  const v = await state([POSTED_10D_AGO], [...SETTLED, o('account-suspended-notice', 30)]);
  assert.equal(v.state, 'Stop', 'the Stop trigger wins precedence');
  assert.equal(v.mayPublish, false, 'the blind Caution must not re-open publishing under a Stop');
  assert.ok(v.reasons.some((r) => /SIGNED-OUT PROBE BLIND/.test(r)), 'the blind reason still travels with a Stop');
  assert.ok(v.reasons.some((r) => /ban evasion/.test(r)), 'alongside the suspension Stop reason');
});

test('counters roll up reads, sessions and dwell from the activity log', async () => {
  const c = await counters(ACC, NOW, {
    history: [
      h('read', 100),
      h('read', 90),
      h('search', 80),
      h('session.start', 70),
      h('session.view', 65, { dwellMs: 30_000 }),
      h('session.view', 60, { dwellMs: 50_000 }),
      h('session.end', 55)
    ],
    observations: SETTLED
  });
  assert.equal(c.readsToday, 2);
  assert.equal(c.searchesToday, 1);
  assert.equal(c.avgDwellMs, 40_000);
  assert.equal(c.avgSessionMs, 15 * 60_000);
});

/**
 * OUR OWN CAUTION IS NOT REDDIT'S REFUSAL.
 *
 * src/commands/auto.ts files a `ratelimit` row when it leaves a subreddit alone that recently 429d
 * (src/throttle.ts SOURCE_COOLDOWN_MS) — put there so the decision is visible where the refusals
 * are, which means both read-429 counters have to exclude it. Counted, the figure would rise with
 * every cycle that behaved correctly, and `readRateLimits24h` is the number an operator reads to
 * decide whether collection is being throttled at all.
 */
test('a cooldown skip is not counted as a read rate limit', async () => {
  const refusal = h('ratelimit', 30, { stage: 'read' });
  const ourSkip = h('ratelimit', 20, { stage: 'read', cooldownSkip: true });

  const c = await counters(ACC, NOW, { history: [refusal, ourSkip], observations: [] });
  assert.equal(c.readRateLimits24h, 1, 'one refusal from Reddit, one decision of ours');
  assert.equal(c.lastReadRateLimitAt, refusal.ts,
    'and the last throttle is the 429, not the skip it caused');
});

test('nor in the metrics rate-limit total, which reads the same rows', async () => {
  const { computeMetrics } = await import('../metrics.js');
  const m = await computeMetrics([
    h('ratelimit', 40, { stage: 'read' }),
    h('ratelimit', 30, { stage: 'read', cooldownSkip: true }),
    h('ratelimit', 20, { stage: 'read', cooldownSkip: true })
  ]);
  assert.equal(m.reliability.rateLimitHits, 1,
    'two of those three rows are redbot leaving a source alone, which is not a rate-limit hit');
});
