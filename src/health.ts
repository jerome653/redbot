/**
 * Part B — account health.
 *
 * One question, answered from recorded facts only: **is this account in a state where
 * posting is defensible right now?**
 *
 * Two sources, both append-only:
 *   data/history.jsonl        what redbot did          (reads, searches, publishes, 429s)
 *   data/observations.jsonl   what was observed after  (karma, visibility, removals)
 *
 * Nothing here infers a hidden platform state. "Not visible signed out" is recorded as
 * exactly that — an observation about what a logged-out browser rendered — and never
 * upgraded into a claim about shadowbanning, filtering or moderator intent, because those
 * are not observable from outside. The health state reacts to the observation; the report
 * repeats the observation.
 *
 * Thresholds live in src/policy.ts with their provenance. Most are `declared` — chosen, not
 * measured — because this account has published nothing yet.
 */
import { policy } from './policy.js';
import { isCooldownSkip } from './throttle.js';
import { effectiveMaxRepliesPerDay } from './weekend.js';
import { loadHistory } from './store.js';
import { getPool } from './db.js';
import { insertObservation, selectObservations } from './db/logs.js';
import { countAccounts } from './db/accounts.js';
import type { HistoryEntry } from './types.js';

/**
 * An observed fact. `kind` names what was seen, never what it implies.
 */
export type ObservationKind =
  | 'karma'
  | 'comment-karma'
  | 'post-karma'
  | 'account-created'
  | 'reply-visible-signed-in'
  | 'reply-visible-signed-out'
  | 'reply-absent-signed-out'
  | 'reply-absent-signed-in'
  | 'reply-marked-removed'
  | 'reply-marked-deleted'
  | 'reply-vote-count'
  | 'reply-child-count'
  | 'login-refused'
  | 'account-suspended-notice';

export type Checkpoint = 'immediate' | '1h' | '24h' | '7d';

export interface Observation {
  ts: string;
  account: string | null;
  kind: ObservationKind;
  /** How it was seen. A signed-out reading is a different fact from a signed-in one. */
  vector: 'signed-in' | 'signed-out' | 'unauthenticated-http';
  permalink?: string | null;
  checkpoint?: Checkpoint;
  value?: number | string | boolean | null;
  note?: string;
}

export async function recordObservation(o: Omit<Observation, 'ts'>): Promise<Observation> {
  const full: Observation = { ts: new Date().toISOString(), ...o };
  await insertObservation(getPool(), full);
  return full;
}

export async function loadObservations(): Promise<Observation[]> {
  return selectObservations(getPool());
}

/* ------------------------------------------------------------------ */

export interface HealthCounters {
  account: string | null;
  readsToday: number;
  searchesToday: number;
  repliesToday: number;
  /** null when no session has been recorded end-to-end yet. */
  avgSessionMs: number | null;
  avgDwellMs: number | null;
  rateLimitHits24h: number;
  loginFailures24h: number;
  /** Observed, never inferred. */
  removalsObserved30d: number;
  /**
   * How many DIFFERENT subreddits those removed comments were in (Jerome, 2 Nov 2026, option C).
   * The stop fires on this, not on the comment count: two removals in one sub is that sub
   * removing us, which the subreddit floor (src/removal-floor.ts) already handles for the fleet.
   * A removal with no permalink cannot be placed, so it counts as a subreddit of its own.
   */
  removalSubreddits30d: number;
  absentSignedOut30d: number;
  /**
   * Signed-out readings in the last 30 days: how many times a reply was LOOKED AT by a
   * signed-out browser at all (visible OR absent). This is the probe's PULSE. Zero of these
   * while posts exist is the blind-probe condition assess() raises: the shadowban probe
   * cannot measure anything it never ran, and an absence of rows is not a visible failure.
   */
  signedOutReadings30d: number;
  /** publish.ok + publish.unattended in the last 30 days - whether this account has posted at all. */
  publishes30d: number;
  suspensionNotices: number;
  accountAgeDays: number | null;
  karma: number | null;
  lastReplyAt: string | null;
  /** The last 429 on the PUBLISH path — the only one that cools an account off. */
  lastRateLimitAt: string | null;
  /**
   * The last 429 while COLLECTING, kept separate on purpose.
   *
   * Reading being throttled is a fact worth reporting and is not evidence that this account must
   * not post. Folding the two into one field is what blocked every publish on this install for
   * nine days — see the filter in `counters` for the measurement.
   */
  lastReadRateLimitAt: string | null;
  /** How many read-path 429s in the last 24h. Reported, never blocking. */
  readRateLimits24h: number;
  lastRemovalAt: string | null;
  /**
   * How many accounts this install has, and how many events in the last 24h named none of them
   * and were therefore charged to nobody. Both travel with the counters so a reader can check
   * which attribution rule produced the numbers above.
   */
  fleetSize: number;
  unattributedEvents24h: number;
}

export type HealthState = 'Healthy' | 'Caution' | 'Cooldown' | 'Stop';

export interface HealthVerdict {
  state: HealthState;
  /** Cooldown and Stop block publishing. Healthy and Caution allow it. */
  mayPublish: boolean;
  reasons: string[];
  /** When a Cooldown lifts, if it lifts on a clock rather than on a decision. */
  resumeAt: string | null;
  counters: HealthCounters;
}

const DAY_MS = 24 * 60 * 60_000;

function sameUtcDay(a: Date, b: Date): boolean {
  return a.getUTCFullYear() === b.getUTCFullYear()
    && a.getUTCMonth() === b.getUTCMonth()
    && a.getUTCDate() === b.getUTCDate();
}

/**
 * One formatter per zone, for the lifetime of the process.
 *
 * ---------------------------------------------------------------------------
 * THIS CACHE IS THE DIFFERENCE BETWEEN 27 SECONDS AND ONE.
 *
 * `sameLocalDay` constructed a new `Intl.DateTimeFormat` on every call, and `counters()` calls it
 * once per `history` row — through `today(ts)` — across several separate filter passes. At 2,401
 * rows nobody notices. MEASURED 2026-10-17 against a database seeded to 159,000 history rows,
 * which is one year at the measured 36 rows/cycle and a 120-minute interval:
 *
 *     loadHistory()   159,000 rows   ~1,100 ms
 *     counters()                     27,674 ms      <- twenty-seven seconds
 *
 * The gap is this constructor. `counters()` runs TWICE per cycle — once in `src/commands/auto.ts`
 * for `checkWindow`'s `repliesToday`, once in `src/commands/draft.ts` — so an install a year old
 * would have spent a minute of CPU per cycle deciding whether it was allowed to act.
 *
 * A Map rather than a single slot: the fleet has thirteen accounts and `counters()` is called per
 * account, so a one-entry cache would thrash on exactly the install that has the problem. Zones
 * are a tiny closed set and the process is bounded, so this never needs eviction.
 *
 * The behaviour is byte-identical — same formatter, same comparison — which is why this is a
 * cache and not a rewrite of what "the same day" means.
 */
const dayFormatters = new Map<string, Intl.DateTimeFormat | null>();

function dayFormatter(zone: string): Intl.DateTimeFormat | null {
  const hit = dayFormatters.get(zone);
  if (hit !== undefined) return hit;
  let fmt: Intl.DateTimeFormat | null;
  try {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit'
    });
  } catch {
    /* An unreadable zone is cached as null so the throw happens once rather than per row — the
       fallback below is UTC either way, and the old code paid for the exception every call. */
    fmt = null;
  }
  dayFormatters.set(zone, fmt);
  return fmt;
}

/**
 * Whether two instants fall on the same calendar day. In the account's own timezone when one
 * is given, UTC otherwise.
 *
 * The per-account daily ceiling and the account's quiet hours must agree on where "a day" ends.
 * Quiet hours already run in the account's local zone (window.ts); the ceiling counted per UTC
 * day, so around the account's local morning the two disagreed and the effective cap doubled
 * (evaluation L5). Passing the account zone here makes "today" mean the same thing to both.
 */
export function sameLocalDay(a: Date, b: Date, zone?: string): boolean {
  if (!zone) return sameUtcDay(a, b);
  const fmt = dayFormatter(zone);
  if (!fmt) return sameUtcDay(a, b);   // an unreadable zone falls back to UTC rather than throwing
  try {
    return fmt.format(a) === fmt.format(b);
  } catch {
    return sameUtcDay(a, b);           // an unformattable Date is not a reason to throw
  }
}

/** The history kinds behind a counter `assess()` reads: replies, login failures, rate limits. */
export const VERDICT_KINDS: ReadonlySet<string> = new Set(['publish.ok', 'login.fail', 'ratelimit']);

function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v.replace(/[, ]/g, '')) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * Roll up the two logs.
 *
 * `now` is injectable so the state machine is testable without waiting a day.
 */
export async function counters(
  account: string | null,
  now: Date = new Date(),
  sources?: { history?: HistoryEntry[]; observations?: Observation[] },
  /** The account's IANA timezone, so "today" for the daily counts matches its quiet hours. */
  zone?: string,
  /** How many accounts exist. Read from the store when not supplied; injectable for tests. */
  fleet?: number
): Promise<HealthCounters> {
  const history = sources?.history ?? await loadHistory();
  const obs = sources?.observations ?? await loadObservations();

  /**
   * WHO AN UNATTRIBUTED ROW BELONGS TO.
   *
   * A row with `account: null` is what a command run without an account context writes — and
   * what a foreign headless Chrome's block page wrote on 2026-07-27. It used to be charged to
   * whichever account was being asked about, which is nearly right at one account (there is
   * nothing else it could be) and wrong at scale in the most expensive direction: two such
   * `login.fail` rows put EVERY account at `Stop` / `mayPublish: false`, with no override and
   * no reset until they aged out of the 24h window.
   *
   * So it is charged only while the install has at most one account, and beyond that it is
   * counted separately and reported. Not counted is not the same as not seen: an event that
   * quietly belongs to nobody is how a real block page goes unnoticed.
   *
   * A fleet size that cannot be read counts as one — the single-account reading, which sees
   * more rather than fewer.
   */
  const fleetSize = fleet ?? await countAccounts(getPool()).catch(() => 1);
  const chargeUnowned = fleetSize <= 1;

  /* Case-insensitive: Reddit usernames are, and observations are filed under the name Reddit
     shows (observe.ts setAccount(me.username)) while the caller passes the configured handle.
     An exact compare let a removal be recorded and never reach the stop. */
  const me = account ? account.toLowerCase() : null;
  const mine = <T extends { account?: string | null }>(rows: T[]) =>
    me
      ? rows.filter((r) => (r.account != null && r.account.toLowerCase() === me) || (r.account == null && chargeUnowned))
      : rows;

  const h = mine(history);
  const o = mine(obs);

  /* Only meaningful when an account was named AND unowned rows were held back: with no account
     named nothing is being attributed, so nothing is outstanding. And only the kinds a verdict
     reads: on cardinal 2026-10-17 all 36 unowned rows of the day were the loop's own searches,
     reads and drafts, which change no state whoever owns them, and the caution fired every cycle. */
  const unattributedEvents24h = account && !chargeUnowned
    ? history.filter((e) => e.account == null && VERDICT_KINDS.has(e.kind) &&
        now.getTime() - new Date(e.ts).getTime() <= DAY_MS).length
    : 0;

  const today = (ts: string) => sameLocalDay(new Date(ts), now, zone);
  const within = (ts: string, ms: number) => now.getTime() - new Date(ts).getTime() <= ms;

  const publishes = h.filter((e) => e.kind === 'publish.ok');

  /**
   * `ratelimit` CARRIES TWO UNRELATED FACTS, and conflating them cost this install nine days.
   *
   * src/commands/read.ts writes it from three places (:62, :90, :119) when COLLECTING is
   * throttled. src/commands/reply.ts:126 writes it when the PUBLISH path is. This filter used to
   * be `e.kind === 'ratelimit'` with no distinction, so a throttle on READING produced
   * `mayPublish: false` below, gates.ts:363 turned that into a `health` block, :415 made it an
   * advisory, and the unattended publish rule refused on it.
   *
   * The loop collects 12 subreddits and 13 searches per cycle, so it rate-limited ITSELF and then
   * declined to post because it was rate-limited. Measured 2026-09-27: 50 `ratelimit` rows, every
   * one read-path — 43 match read.ts's two message shapes, 7 match its third, and ZERO carry a
   * permalink, which is reply.ts:126's only shape — against 0 `publish.attempt` rows in the
   * install's entire history. A cycle spends ~20 minutes collecting against a 30-minute cooldown,
   * so the window was never open by the time a draft was ready.
   *
   * AN UNSTAGED ROW IS READ-PATH. Every existing row predates this field, and the paragraph above
   * is the evidence that all of them are reads. Defaulting to `publish` would leave all 50
   * blocking forever on a fact none of them records.
   *
   * The read throttle is NOT discarded — it becomes a Caution further down, so the signal is
   * reclassified rather than lost. Reading being throttled is worth knowing; it is not evidence
   * that this account must not post.
   */
  const isPublishStage = (e: HistoryEntry): boolean =>
    (e.data as { stage?: unknown } | undefined)?.stage === 'publish';
  const rateLimits = h.filter((e) => e.kind === 'ratelimit' && isPublishStage(e));
  /* NOT OUR OWN SKIPS. src/commands/auto.ts files a `ratelimit` row when it leaves a subreddit
     alone that recently 429d, so the decision is visible where the refusals are. Counting it here
     would report redbot's own caution as Reddit throttling us, and the count would then grow with
     every cycle that behaved correctly. */
  const readRateLimits = h.filter(
    (e) => e.kind === 'ratelimit' && !isPublishStage(e) && !isCooldownSkip(e));
  const loginFails = h.filter((e) => e.kind === 'login.fail');

  /* session durations: pair each start with the next end */
  const sessionMs: number[] = [];
  let openedAt: number | null = null;
  for (const e of h) {
    if (e.kind === 'session.start') openedAt = new Date(e.ts).getTime();
    else if (e.kind === 'session.end' && openedAt != null) {
      sessionMs.push(new Date(e.ts).getTime() - openedAt);
      openedAt = null;
    }
  }

  const dwells = h
    .filter((e) => e.kind === 'session.view')
    .map((e) => num((e.data as Record<string, unknown> | undefined)?.dwellMs))
    .filter((n): n is number => n !== null);

  const removals = o.filter(
    (x) => x.kind === 'reply-marked-removed' || x.kind === 'reply-absent-signed-in'
  );
  const absentOut = o.filter((x) => x.kind === 'reply-absent-signed-out');
  /* The probe PULSE: any signed-out look at a reply, visible or absent. Counted by kind, not by
     vector - a signed-out reading is recorded under these two kinds regardless of how observe.ts
     labelled the vector. Zero of these alongside posts is what the blind alarm in assess() reads. */
  const signedOutReadings = o.filter(
    (x) => x.kind === 'reply-visible-signed-out' || x.kind === 'reply-absent-signed-out'
  );
  /* "Has this account posted" - publish.ok plus the unattended-publish row, the same rows the rest
     of the health code treats as a landed reply (reply.ts:330 writes publish.unattended). */
  const recentPublishes = h.filter(
    (e) => (e.kind === 'publish.ok' || e.kind === 'publish.unattended') && within(e.ts, 30 * DAY_MS)
  );
  /* A removed comment is observed again at each checkpoint (24h, then 7d) and may be both marked
     removed and absent signed-in. The stop counts comments, not looks: one permalink is one
     removal. A row with no permalink cannot be matched to another, so it still counts alone. */
  const distinctComments = (xs: typeof removals) =>
    new Set(xs.map((x, i) => x.permalink ?? `row:${i}`)).size;
  const distinctSubreddits = (xs: typeof removals) =>
    new Set(xs.map((x, i) => /\/r\/([^/]+)\//i.exec(x.permalink ?? '')?.[1]?.toLowerCase() ?? `row:${i}`)).size;

  const latest = (kind: ObservationKind) =>
    [...o].reverse().find((x) => x.kind === kind) ?? null;

  const karmaObs = latest('karma');
  const createdObs = latest('account-created');
  const createdMs = createdObs?.value ? Date.parse(String(createdObs.value)) : NaN;

  const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : null);
  const lastTs = <T extends { ts: string }>(xs: T[]) => (xs.length ? xs[xs.length - 1]!.ts : null);

  return {
    account,
    readsToday: h.filter((e) => e.kind === 'read' && today(e.ts)).length,
    searchesToday: h.filter((e) => e.kind === 'search' && today(e.ts)).length,
    repliesToday: publishes.filter((e) => today(e.ts)).length,
    avgSessionMs: avg(sessionMs),
    avgDwellMs: avg(dwells),
    rateLimitHits24h: rateLimits.filter((e) => within(e.ts, DAY_MS)).length,
    loginFailures24h: loginFails.filter((e) => within(e.ts, DAY_MS)).length,
    removalsObserved30d: distinctComments(removals.filter((x) => within(x.ts, 30 * DAY_MS))),
    removalSubreddits30d: distinctSubreddits(removals.filter((x) => within(x.ts, 30 * DAY_MS))),
    absentSignedOut30d: absentOut.filter((x) => within(x.ts, 30 * DAY_MS)).length,
    signedOutReadings30d: signedOutReadings.filter((x) => within(x.ts, 30 * DAY_MS)).length,
    publishes30d: recentPublishes.length,
    suspensionNotices: o.filter((x) => x.kind === 'account-suspended-notice').length,
    accountAgeDays: Number.isFinite(createdMs)
      ? Math.floor((now.getTime() - createdMs) / DAY_MS)
      : null,
    karma: karmaObs ? num(karmaObs.value) : null,
    lastReplyAt: lastTs(publishes),
    lastRateLimitAt: lastTs(rateLimits),
    lastReadRateLimitAt: lastTs(readRateLimits),
    readRateLimits24h: readRateLimits.filter((x) => within(x.ts, DAY_MS)).length,
    lastRemovalAt: lastTs(removals),
    fleetSize,
    unattributedEvents24h
  };
}

/**
 * The state machine.
 *
 * Order matters: Stop wins over Cooldown, Cooldown over Caution. Every branch names the
 * fact that produced it, so a blocked publish can be explained without reading this file.
 */
export function assess(c: HealthCounters, now: Date = new Date()): HealthVerdict {
  const reasons: string[] = [];
  const stop: string[] = [];
  const cooldown: Array<{ why: string; until: number | null }> = [];
  const caution: string[] = [];

  /* ---- Stop ---- */
  if (c.suspensionNotices > 0) {
    stop.push(
      `a suspension notice was observed ${c.suspensionNotices}x — ACCOUNT-WARMING: a suspension means stop. ` +
      `Replacing the account from this machine would be ban evasion.`
    );
  }
  if (c.removalSubreddits30d >= policy.removalsBeforeStop.value) {
    stop.push(
      `${c.removalsObserved30d} removals observed in 30 days across ${c.removalSubreddits30d} subreddits ` +
      `(threshold ${policy.removalsBeforeStop.value} subreddits) — that is a pattern, not noise`
    );
  }
  if (c.loginFailures24h >= policy.loginFailuresBeforeStop.value) {
    stop.push(`${c.loginFailures24h} login failures in 24h — stop rather than probe an account that may be restricted`);
  }

  /* ---- Cooldown ---- */
  if (c.lastRateLimitAt) {
    const until = new Date(c.lastRateLimitAt).getTime() + policy.rateLimitCooldownMs.value;
    if (until > now.getTime()) {
      cooldown.push({ why: `rate-limited at ${c.lastRateLimitAt}; cooling off`, until });
    }
  }
  if (c.lastRemovalAt) {
    const until = new Date(c.lastRemovalAt).getTime() + policy.removalCooldownMs.value;
    if (until > now.getTime()) {
      cooldown.push({ why: `a removal was observed at ${c.lastRemovalAt}; a person should look at why before posting again`, until });
    }
  }
  if (c.repliesToday >= effectiveMaxRepliesPerDay(now)) {
    cooldown.push({
      why: `${c.repliesToday} replies today, daily ceiling is ${effectiveMaxRepliesPerDay(now)} (${policy.maxRepliesPerDay.why})`,
      until: null
    });
  }
  if (c.lastReplyAt) {
    const until = new Date(c.lastReplyAt).getTime() + policy.minMinutesBetweenReplies.value * 60_000;
    if (until > now.getTime()) {
      cooldown.push({
        why: `last reply was at ${c.lastReplyAt}; spacing is ${policy.minMinutesBetweenReplies.value} min (provisional)`,
        until
      });
    }
  }

  /* ---- Caution ---- */
  if (c.karma != null && c.karma < policy.cautionKarmaBelow.value) {
    caution.push(`karma ${c.karma} is below ${policy.cautionKarmaBelow.value} — new-account filters apply`);
  }
  if (c.karma == null) {
    caution.push('karma has never been measured on this account — run `redbot probe-karma`');
  }
  if (c.accountAgeDays != null && c.accountAgeDays < policy.cautionAccountAgeDays.value) {
    caution.push(`account is ${c.accountAgeDays} days old, under the ${policy.cautionAccountAgeDays.value}-day threshold`);
  }
  if (c.absentSignedOut30d > 0) {
    caution.push(
      `${c.absentSignedOut30d} reply/replies were not visible to a signed-out browser in the last 30 days ` +
      `(observation only — this does not establish why)`
    );
  }
  /**
   * BLIND PROBE ALARM. The signed-out shadowban probe can rot silently: when it stops recording
   * readings there is simply an ABSENCE of rows, not a visible failure - which is exactly how it
   * went unnoticed for weeks. So: posts exist but ZERO signed-out readings in the same 30d window
   * means the instrument is blind, and we say so. A CAUTION, never a Stop: a blind instrument must
   * not block posting (that would let a broken probe halt the fleet). An account with no posts in
   * 30d is NOT flagged - there is nothing to measure yet.
   */
  if (c.publishes30d >= 1 && c.signedOutReadings30d === 0) {
    caution.push(
      `SIGNED-OUT PROBE BLIND: ${c.publishes30d} post(s) in 30d but 0 signed-out readings - ` +
      `shadowban cannot be measured; check the REDBOT_ANON_CDP sidecar / signed-out context.`
    );
  }
  if (effectiveMaxRepliesPerDay(now) > 1 && c.repliesToday === effectiveMaxRepliesPerDay(now) - 1) {
    caution.push(`${c.repliesToday} replies today — one below the daily ceiling`);
  }
  /**
   * The read throttle, reclassified rather than discarded. It used to be a Cooldown, which is what
   * stopped every publish on this install; it is said out loud here so the fix does not silently
   * delete a real signal. A cycle that is being throttled while collecting is worth investigating
   * — it just is not a reason to refuse to post.
   */
  if (c.readRateLimits24h > 0) {
    caution.push(
      `${c.readRateLimits24h} rate-limit(s) while COLLECTING in the last 24h ` +
      `(last ${c.lastReadRateLimitAt}) — reading is being throttled; this does not block publishing`
    );
  }
  if (c.unattributedEvents24h > 0) {
    /* Said out loud precisely because it is NOT counted above. A block page written by a Chrome
       redbot was not driving names no account, and with a fleet it cannot be assigned to one —
       but somebody should look at it rather than have it vanish between accounts. */
    caution.push(
      `${c.unattributedEvents24h} event(s) in the last 24h name no account, so they were counted ` +
      `against none of the ${c.fleetSize} accounts here — read \`redbot history\` before publishing`
    );
  }

  if (stop.length) {
    reasons.push(...stop, ...cooldown.map((x) => x.why), ...caution);
    return { state: 'Stop', mayPublish: false, reasons, resumeAt: null, counters: c };
  }

  if (cooldown.length) {
    reasons.push(...cooldown.map((x) => x.why), ...caution);
    const clocked = cooldown.map((x) => x.until).filter((u): u is number => u !== null);
    // A cooldown with no clock (the daily ceiling) does not resolve on a timer.
    const resumeAt = clocked.length === cooldown.length
      ? new Date(Math.max(...clocked)).toISOString()
      : null;
    return { state: 'Cooldown', mayPublish: false, reasons, resumeAt, counters: c };
  }

  if (caution.length) {
    return { state: 'Caution', mayPublish: true, reasons: caution, resumeAt: null, counters: c };
  }

  return { state: 'Healthy', mayPublish: true, reasons: ['no counter is near a threshold'], resumeAt: null, counters: c };
}

export async function health(account: string | null, now: Date = new Date()): Promise<HealthVerdict> {
  return assess(await counters(account, now), now);
}
