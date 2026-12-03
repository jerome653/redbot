/**
 * `redbot auto [--once] [--every <minutes>]`
 *
 * Runs the pipeline unattended, up to and including the fact-check, and then stops.
 *
 * The line it will not cross: **it never publishes.** Collecting, scoring, drafting and
 * fact-checking are reversible and private — nothing leaves the machine, and a bad draft
 * costs nothing but the tokens that made it. Publishing is neither of those things, and the
 * person deciding is the only instrument that has ever caught a fluent, well-evidenced,
 * false reply. Automating the steps before that decision makes the decision easier to make;
 * automating the decision removes the thing that works.
 *
 * Every cycle asks `checkWindow` first, so an account's quiet hours and daily ceiling are
 * respected by the one caller most likely to violate them — the one with nobody watching.
 */
import { loadDrafts, countThreads, loadHistory } from '../store.js';
import type { HistoryEntry } from '../types.js';
import type { HistoryKind } from '../types.js';
import { selectedAccount, config, DATA, type AccountRecord } from '../config.js';
import { checkWindow, type WindowVerdict } from '../window.js';
import { counters, health, type HealthVerdict } from '../health.js';
import { policy } from '../policy.js';
import { isBrowserUp } from '../browser.js';
import { observeDue, type ObserveDueResult } from './observe.js';
import { runSources, type SourceRun } from '../collect-wall.js';
import { backoffMs, cooldownSkipRow, planSources, SOURCE_COOLDOWN_MS } from '../throttle.js';
import { read } from './read.js';
import { search } from './search.js';
import { opportunity } from './opportunity.js';
import { draft } from './draft.js';
import { certifyCmd } from './certify.js';
import { reply } from './reply.js';
import { warmupDraft, type WarmupResult } from './warmup.js';
import { warmingStage } from '../warming.js';
import { loadUnansweredReplies, type UnansweredReply } from '../reply-back.js';
import { replyBackDraft } from './answer.js';
import { autoPublishEnabled, publishBarSummary } from '../autopublish.js';
import { stripRefutedEnabled } from '../refuted-strip.js';
import { recheckWithoutRefuted } from '../refuted-recheck.js';
import { record, say } from '../log.js';
import { dailyDatabaseBackup, type DailyDatabaseBackup } from '../backup.js';
import { offWindowReason } from '../auto-windows.js';
/**
 * Sources come from sources through src/sources.ts, which is also where "the file is
 * absent" stopped meaning the same thing as "the file is corrupt".
 *
 * This file used to hold its own reader that caught every parse error and returned
 * `{subs: [], queries: []}`. A typo in sources.json therefore produced "Nothing switched on —
 * nothing to collect" on every cycle: an unattended loop that looked configured, ran forever,
 * and collected nothing. That reader is gone; a corrupt list now stops the cycle and says why.
 */
import { enabledSources, SourcesError } from '../sources.js';
import { pruneTrace } from '../db/logs.js';
import { getPool } from '../db.js';
import { reclassifyStagedCeilings } from '../db/ceilings.js';

/**
 * How many trace rows this install keeps.
 *
 * 200,000 is ~42 MB at the 212 bytes/row `dbstat` reports, and ~16 days of history at the
 * measured 698 rows/cycle and 12 cycles/day — long enough that `redbot doctor` and
 * `redbot insights` still have something to reason over, and bounded so the database does not
 * grow forever. Raise it deliberately; `tools/ops/simulate.mjs` SIM 2 prints what any value costs.
 */
const TRACE_KEEP = Number(process.env.REDBOT_TRACE_KEEP ?? 200_000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A removal (or a suspension, or repeated login failures) on record: the turn ends here.
 *
 * reply() refuses a braked account anyway — this says it before the turn spends a collection, a
 * draft and a certification on a reply that cannot go out. Reply SPACING is a Cooldown too, and it
 * is deliberately not a brake: drafting while the spacing clock runs is normal work.
 */
export function removalBrake(v: HealthVerdict, now: Date = new Date()): string | null {
  if (v.state === 'Stop') return v.reasons[0] ?? 'account health is Stop';
  const at = v.counters.lastRemovalAt;
  if (at && Date.parse(at) + policy.removalCooldownMs.value > now.getTime()) {
    return `a removal was observed at ${at}; this account is cooling off`;
  }
  return null;
}

export interface ObserveStepResult { stop: boolean; why: string }
export interface ObserveStepDeps {
  browserUp: () => Promise<boolean>;
  observeDue: (o: { account: string; now: Date }) => Promise<ObserveDueResult>;
  verdict: (account: string) => Promise<HealthVerdict>;
  rec: (kind: HistoryKind, summary: string, extra?: Record<string, unknown>) => Promise<void>;
  now: () => Date;
}

/**
 * OBSERVE FIRST, every turn. The health brake (src/health.ts: 2 removals -> Stop, 1 -> a 24h
 * Cooldown) only knows what `observe` has recorded, and nothing ran it unattended — measured on
 * cardinal, the last `observe` row was 2026-10-01 with 11 `publish.ok` rows after it. So each turn
 * looks at this account's due comments, then reads health, and stops on a 429, a block page or a
 * brake. Any other observe failure is logged and the turn goes on: a missed look costs a look.
 */
export async function observeStep(handle: string | null, deps: ObserveStepDeps = {
  browserUp: () => isBrowserUp(),
  observeDue: (o) => observeDue(o),
  verdict: (h) => health(h),
  rec: record,
  now: () => new Date()
}): Promise<ObserveStepResult> {
  if (!handle) return { stop: false, why: 'no account selected' };
  if (await deps.browserUp()) {
    try {
      const r = await deps.observeDue({ account: handle, now: deps.now() });
      if (r.stopped === 'ratelimit') return { stop: true, why: `Reddit rate-limited (429) ${handle} while observing` };
      if (r.stopped === 'blocked') return { stop: true, why: `Reddit served a block page to ${handle} while observing` };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      say.warn(`Observe failed: ${msg} — going on with the turn`);
      await deps.rec('error', `auto observe failed: ${msg}`, { level: 'warn', account: handle }).catch(() => undefined);
    }
  }
  try {
    const brake = removalBrake(await deps.verdict(handle), deps.now());
    if (brake) return { stop: true, why: brake };
  } catch { /* unreadable here is read again, and refused on, by reply() */ }
  return { stop: false, why: '' };
}

export interface CycleDeps {
  account: () => AccountRecord | null;
  window: (account: AccountRecord | null) => Promise<WindowVerdict>;
  observe: (handle: string | null) => Promise<ObserveStepResult>;
  work: (account: AccountRecord | null) => Promise<number>;
  rec: (kind: HistoryKind, summary: string, extra?: Record<string, unknown>) => Promise<void>;
}

/** One full pass. Returns 0 when the cycle completed or was legitimately skipped. */
export async function cycle(deps: CycleDeps = {
  account: () => {
    try { return selectedAccount(); } catch (e) {
      say.fail(e instanceof Error ? e.message : String(e));
      return null;
    }
  },
  window: async (account) => checkWindow({
    account,
    repliesToday: account ? (await counters(account.handle)).repliesToday : 0
  }),
  observe: (h) => observeStep(h),
  work,
  rec: record
}): Promise<number> {
  const account = deps.account();

  /* Staged-cadence reclassification (migration 0026 re-run, idempotent). An account that crossed
     the maturity line after #121 would otherwise stay pinned at the old cap forever, because 0026
     runs once and nothing re-runs it. Two tiny UPDATEs over ~15 rows; a DB error here logs and the
     cycle goes on — drafting must not depend on it. Only the staged pin (3 <-> NULL) ever moves, so
     an operator'"'"'s explicit console ceiling is never clobbered. */
  try {
    const { graduated, repinned } = await reclassifyStagedCeilings(getPool());
    if (graduated) say.ok(`Cadence: graduated ${graduated} account${graduated === 1 ? '' : 's'} to the cap`);
    if (repinned) say.ok(`Cadence: re-pinned ${repinned} account${repinned === 1 ? '' : 's'} to the old cap`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say.warn(`Cadence reclassification skipped — ${msg}. Going on with the cycle.`);
    await deps.rec('error', `cadence reclassify failed: ${msg}`, { level: 'warn', account: account?.handle ?? null }).catch(() => undefined);
  }

  const verdict = await deps.window(account);

  if (!verdict.allowed) {
    say.warn(`Skipping this cycle — ${verdict.detail}`);
    await deps.rec('auto.skip', verdict.detail, { rule: verdict.rule ?? null, account: account?.handle ?? null });
    return 0;
  }
  say.ok(verdict.detail);

  const seen = await deps.observe(account?.handle ?? null);
  if (seen.stop) {
    say.warn(`Ending this turn — ${seen.why}. Nothing is drafted or published.`);
    await deps.rec('auto.skip', seen.why, { rule: 'observe', account: account?.handle ?? null });
    return 0;
  }
  return deps.work(account);
}

/** Everything after the observe: collect, score, draft, publish, warm up, prune. */
async function work(account: AccountRecord | null): Promise<number> {
  /**
   * A source list that cannot be read STOPS the cycle. It does not become an empty list.
   *
   * Returning 1 rather than 0 matters: the loop's caller treats a non-zero cycle as a real
   * failure, so a broken config surfaces instead of scrolling past as a routine "nothing to do".
   */
  let subs: string[], queries: string[], from: string;
  try {
    ({ subs, queries, from } = await enabledSources());
  } catch (e) {
    const detail = e instanceof SourcesError ? e.message : String(e);
    say.fail(`Refusing to run a cycle: the source list could not be read.\n  ${detail}`);
    // `auto.error`, not `auto.skip` — a skip is a legitimate decision not to run, and health
    // and reliability metrics read these. A broken config must not be counted as a quiet hour.
    await record('auto.error', 'source list unreadable — refused to run a cycle', { detail });
    return 1;
  }

  if (!subs.length && !queries.length) {
    // Naming WHERE the empty answer came from: "nothing configured" and "the database is
    // empty and the seed file is too" send a person to different places.
    say.warn(`Nothing switched on (source of truth: ${from}) — nothing to collect.`);
    say.step('Add one in the console, or: redbot sources import');
    return 0;
  }

  /* A COUNT, not a load. This was `(await loadThreads()).length`, and so was the matching line
     after collection: two full corpus loads per cycle, both thrown away, to produce one integer.
     At one year of collection that measured 2,044 ms and 366 MB of heap each against 1 ms for the
     count — see src/db/threads.ts `countThreadsInDb`. */
  const before = await countThreads();

  /**
   * STOP WHEN THE HOST IS REFUSING, rather than asking the remaining sources one at a time.
   *
   * These two loops discarded the exit code of `read()` and `search()`, both of which return 1 on
   * a 429 or a block page. Measured 2026-09-28: the first 429 landed at 00:56:06 and the cycle
   * then navigated into the wall 25 more times in 27 seconds — see src/collect-wall.ts for the
   * full trace and for why `collected: 0` reading as a quiet hour is the half that cost the posts.
   *
   * The sources are flattened into one list so the run of failures is counted ACROSS subreddits
   * and searches. It was counted nowhere before: collect-run.ts holds a retry budget WITHIN a
   * source, and nothing held one between them. Order is unchanged — subreddits, then searches.
   */
  /* ONE history load for the whole cycle decision. Two readers need it — the per-source
     cooldown below and `collectionDue` further down — and loading it twice would read every row
     twice for one integer each, the mistake the comment above `before` records about
     `countThreads`. */
  const history = await loadHistory();

  /**
   * LEAVE ALONE WHAT JUST REFUSED US. Measured 2026-11-03: r/webhosting 429d at 13:09:44Z and
   * r/Wordpress at 20:08:39Z, and both were in the next cycle's list unchanged. A subreddit that
   * has answered 429 within SOURCE_COOLDOWN_MS is skipped here and the skip is recorded, so a
   * short collection can be told from a quiet hour. `planSources` always keeps one source, so a
   * cooldown can never empty a cycle — see src/throttle.ts.
   */
  /**
   * WARMUP-FIRST TURNS. The rotation (tools/product/server.mjs rotationStart) sets
   * REDBOT_COLLECT_EVERY_MINUTES so a turn re-collects only when the shared corpus is older than
   * that; everything after collection — scoring, drafting, the warmup step — runs either way.
   * Unset, this is always due and the loop collects every cycle exactly as before.
   *
   * ASKED BEFORE THE COOLDOWN, not after: a turn that is not collecting must not cool a source
   * off, or a warmup-first rotation would file skip rows for sources it was never going to read.
   */
  const every = collectEveryMinutes();
  const collect = every === null
    ? { due: true, why: '' }
    : collectionDue(lastCollectionAt(history), new Date(), every);
  if (!collect.due) say.step(`Collection skipped — ${collect.why}`);

  const plan = collect.due
    ? planSources(subs, history, new Date(), SOURCE_COOLDOWN_MS)
    : { read: [], skipped: [] };
  for (const s of plan.skipped) {
    say.warn(s.why);
    /* The row's shape is `cooldownSkipRow`'s, not this file's — it is asserted there, and three
       readers depend on its `cooldownSkip` flag. */
    const row = cooldownSkipRow(s);
    await record(row.kind, row.summary, row.data);
  }

  const sources: SourceRun[] = [
    ...plan.read.map((s) => ({ step: `Reading r/${s}…`, run: () => read(s) })),
    /**
     * PREVIEW THEN COMMIT, per query. `search(q)` is preview-only (src/commands/search.ts:281
     * returns `preview(...)`), and nothing on this path ever committed. Measured 2026-09-28 across
     * the whole database: 177 `search.preview` rows, **0** `search` rows, and 0 of 586 threads
     * carry `source='search'`. Every search this system has ever run listed candidates and threw
     * them away.
     *
     * That matters because the queries are the most on-domain sources configured — "WordPress
     * plugins", "plugin conflicts", "multiple WordPress sites" — against a competence profile
     * anchored on `wordpress` (src/competence.ts), while the subreddits measured 11.8% in scope
     * overall.
     *
     * The commit has to happen HERE, between previews: `commit()` reads
     * data/search-candidates.json, which holds exactly one preview, and the next query overwrites
     * it. `'clean'` is the only spec an unattended caller may use — see parsePicks.
     */
    ...queries.map((q) => ({
      step: `Searching “${q}”…`,
      run: async () => {
        /* 'day', not the 'week' default (scrape.ts:246). The effective age ceiling at selection is
           min(maxThreadAgeHoursToPublish, warmingMaxThreadAgeHours) = 24h, so a week-wide search
           spends page loads collecting threads the very next stage refuses on age. */
        const previewed = await search(q, undefined, undefined, 'day');
        if (previewed !== 0) return previewed;
        return search(undefined, undefined, 'clean');
      }
    }))
  ];
  if (!collect.due) sources.length = 0;

  /**
   * THE LOOP IS IN src/collect-wall.ts, because what it decides — a throttle is a wait, a fault is
   * a wall — is counting, and counting must be testable without a browser or a live 429. What was
   * here counted every non-zero exit the same way: 2026-11-03 23:49:22Z, two 429s one second
   * apart, "collection abandoned after 2 failures in a row", twice in one day.
   */
  const ran = await runSources(sources, {
    step: (line) => say.step(line),
    warn: (line) => say.warn(line),
    onThrottleWait: (ms, n) => say.warn(
      `Throttled on ${n} source(s) in a row — waiting ${Math.round(ms / 1000)}s, then carrying on `
      + `with the rest of the list.`
    ),
    sleep,
    backoff: (n) => backoffMs(n, {
      baseMs: config.budget.sourceBackoffMs, maxMs: config.budget.sourceBackoffMaxMs
    }),
    /* `stage: 'read'` is load-bearing — src/health.ts counts only PUBLISH-stage 429s toward a
       cooldown, and a collection wall must not silence publishing on top of everything else. */
    onAbandon: (why, info) => record('ratelimit', `collection stopped — ${why}`, {
      status: 'blocked', stage: 'read', ...info
    })
  });
  const abandoned = ran.abandoned;

  const collected = (await countThreads()) - before;
  say.step(`Collected ${collected} new thread(s).`);
  /* A short collection has two causes that send a person to different places, and until now they
     wrote the same line. Say which one this was. */
  if (abandoned) {
    say.warn(`${abandoned} source(s) skipped — scoring what is already collected instead.`);
  }

  /* Somebody waiting on an answer from us comes before a stranger's thread — see replyBackStep. */
  const back = await replyBackStep();

  let written = 0;
  /* A reply-back whose submit could not be confirmed is recorded publish.fail, which spacing does
     not read — so a 'failed' one also ends the turn's posting: it may have landed. */
  if (back.published || back.status === 'failed') {
    say.step('Answered a reply this turn — no new top-level comment (spacing would refuse it anyway).');
  } else {
    say.step('Working out which are worth answering…');
    await opportunity();
    const draftsBefore = (await loadDrafts()).length;
    say.step('Writing a reply for the best one…');
    await draft();
    written = (await loadDrafts()).length - draftsBefore;
  }

  if (written > 0) {
    const newest = (await loadDrafts())[(await loadDrafts()).length - 1];
    if (newest) await factCheckThenPublish(newest.id);
  } else {
    say.step('Nothing worth writing this cycle — that is a normal outcome.');
  }

  /* In addition to the contribution draft, never instead of it — see warmupStep. */
  const warm = await warmupStep();

  /**
   * RETENTION, ONCE PER CYCLE. This is the only loop in the product and therefore the only place
   * that knows a cycle just ended.
   *
   * MEASURED by tools/ops/simulate.mjs SIM 2: a cycle writes ~698 trace rows and nothing deleted
   * any of them, so the database grew without bound for as long as this loop ran — ~672 MB and
   * 3.1M rows after a year at this interval. There was no cliff, which is why it went unnoticed.
   *
   * NOT FATAL, and not allowed to fail the cycle. A cycle that collected, drafted and published
   * has done its job; losing a prune costs disk and nothing else, and the next cycle tries again.
   * The failure is RECORDED rather than swallowed, because a prune that has been failing silently
   * for weeks is indistinguishable from no prune at all.
   */
  try {
    const { deleted, kept } = await pruneTrace(getPool(), TRACE_KEEP);
    if (deleted > 0) say.step(`Trimmed ${deleted.toLocaleString()} old trace row(s); ${kept.toLocaleString()} kept.`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say.warn(`Trace retention failed: ${msg}`);
    await record('error', `trace retention failed: ${msg}`, { level: 'warn' });
  }

  await record('auto.cycle', `unattended cycle finished`, {
    account: account?.handle ?? null, collected, drafted: written,
    ...(collect.due ? {} : { collectSkipped: true }),
    warmup: warm.ran ? (warm.draftId ?? 'none') : 'off',
    replyBack: back.draftId ?? (back.ran ? 'none' : 'off')
  });
  /* The message has to tell the truth about which install this is. It read "Nothing was
     published — that still needs you" unconditionally, which on an autonomous install would be
     a line asserting the opposite of what just happened. */
  say.ok(autoPublishEnabled()
    ? 'Cycle finished. Publishing is UNATTENDED on this install — see the publish.* history rows for what it decided.'
    : 'Cycle finished. Nothing was published — that still needs you.');
  return 0;
}

/**
 * `REDBOT_COLLECT_EVERY_MINUTES`: collect only when the last collection is at least this old. A
 * positive integer, or null — unset, empty, 0 or unreadable all mean "collect every cycle", which
 * is the behaviour every loop had before the rotation needed a cheaper turn.
 */
export function collectEveryMinutes(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env.REDBOT_COLLECT_EVERY_MINUTES;
  if (raw == null || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Is a collection due, given when the last one happened? Null minutes = always. */
export function collectionDue(lastAt: string | null, now: Date, everyMinutes: number | null): { due: boolean; why: string } {
  if (everyMinutes === null) return { due: true, why: 'collecting every cycle' };
  if (!lastAt) return { due: true, why: 'nothing collected yet' };
  const ago = Math.floor((now.getTime() - new Date(lastAt).getTime()) / 60_000);
  return ago >= everyMinutes
    ? { due: true, why: `last collected ${ago} min ago (every ${everyMinutes} min)` }
    : { due: false, why: `last collected ${ago} min ago, every ${everyMinutes} min` };
}

/**
 * The newest collection, from ANY account: `read` (a subreddit) and `search` (a committed search)
 * rows are the two collection writers, and the corpus they fill is shared by every account.
 * `search.preview` is not a collection — it commits nothing (see the comment in cycle()).
 */
export function lastCollectionAt(history: HistoryEntry[]): string | null {
  let best: string | null = null;
  for (const e of history) {
    if (e.kind !== 'read' && e.kind !== 'search') continue;
    if (best === null || new Date(e.ts).getTime() > new Date(best).getTime()) best = e.ts;
  }
  return best;
}

export interface ReplyBackStepDeps {
  enabled: () => boolean;
  account: () => string | null;
  find: (account: string) => Promise<UnansweredReply[]>;
  draft: (c: UnansweredReply, account: string) => Promise<{ draftId: string | null; why: string }>;
  publish: (draftId: string) => Promise<void>;
  status: (draftId: string) => Promise<string | null>;
  rec?: typeof record;
}

/**
 * REPLY-BACK: answer the person who replied to us, before writing a new top-level comment.
 *
 * Measured 2026-10-28: 11 of 38 observed comments had a reply, none answered. The work list comes
 * from what this turn's observe already stored (src/reply-back.ts) — no new polling. ONE per turn,
 * and the draft goes through `factCheckThenPublish`, the SAME certification → publish bar → gates
 * path as every comment: spacing, the daily ceiling (a reply-back is a `publish.ok` like any
 * other), the brakes, the floor, health and warming pace all still decide. `REDBOT_AUTO_REPLY_BACK=0`
 * turns it off. Never fatal: a failure costs this turn its reply-back and nothing else.
 */
export async function replyBackStep(deps: ReplyBackStepDeps = {
  enabled: () => process.env.REDBOT_AUTO_REPLY_BACK !== '0',
  account: () => { try { return selectedAccount()?.handle ?? null; } catch { return null; } },
  find: (a) => loadUnansweredReplies(a),
  draft: replyBackDraft,
  publish: (id) => factCheckThenPublish(id),
  status: async (id) => (await loadDrafts()).find((d) => d.id === id)?.status ?? null
}): Promise<{ ran: boolean; draftId: string | null; published: boolean; status?: string | null; why: string }> {
  if (!deps.enabled()) return { ran: false, draftId: null, published: false, why: 'reply-back is off (REDBOT_AUTO_REPLY_BACK=0)' };
  const account = deps.account();
  if (!account) return { ran: false, draftId: null, published: false, why: 'no account selected' };
  try {
    const c = (await deps.find(account))[0];
    if (!c) return { ran: true, draftId: null, published: false, why: 'no unanswered reply' };
    say.step(`Reply-back: u/${c.author} replied under ${c.draftId} — drafting an answer…`);
    const d = await deps.draft(c, account);
    if (!d.draftId) return { ran: true, draftId: null, published: false, why: d.why };
    await deps.publish(d.draftId);
    const status = await deps.status(d.draftId);
    return { ran: true, draftId: d.draftId, published: status === 'published', status, why: d.why };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say.warn(`Reply-back step failed: ${msg}`);
    await (deps.rec ?? record)('error', `auto reply-back failed: ${msg}`, { level: 'warn', replyBack: true }).catch(() => undefined);
    return { ran: true, draftId: null, published: false, why: msg };
  }
}

/**
 * `REDBOT_AUTO_WARMUP=0` turns the warmup step off. Default ON (Jerome, 2026-10-19: "we need to start
 * growing karma- no excuses"). Exactly "0", read per call like REDBOT_AUTO_PUBLISH.
 */
export function autoWarmupEnabled(): boolean {
  return process.env.REDBOT_AUTO_WARMUP !== '0';
}

export interface WarmupStepDeps {
  enabled: () => boolean;
  /** warmingStage for the selected account; null when no account is selected. */
  stage: () => Promise<{ warming: boolean; why: string } | null>;
  warmup: () => Promise<WarmupResult>;
  publish: (draftId: string) => Promise<void>;
  /** The history writer; a test passes a stub so the shared test database gets no rows. */
  rec?: typeof record;
}

/**
 * THE KARMA LIFELINE, WIRED INTO THE LOOP.
 *
 * Measured on cardinal 2026-10-18: jordangrowth at karma 1, the one CERTIFIED contribution draft in
 * days refused by the r/wordpress karma floor, 0 publishes — and with 0 publishes karma never grows,
 * so the floor never opens. `redbot warmup` existed to break exactly that, and nothing called it.
 *
 * While the account is still in warming stage 1 (src/warming.ts warmingStage) each cycle drafts one
 * short ordinary comment (warmupDraft picks the thread, checks the pace, applies the warming rules,
 * the persona and the linter) and hands it to `factCheckThenPublish` — the SAME path the contribution
 * draft takes, so certification, REDBOT_AUTO_PUBLISH, the publish bar, the gates (pace, ceiling,
 * spacing, locked/archived, health, warming), the karma floor and the history rows all still apply.
 * Nothing here publishes on its own authority. Once the account clears stage 1 the step stops.
 *
 * Never fatal: a warmup that throws costs this cycle its warmup comment and nothing else.
 */
export async function warmupStep(deps: WarmupStepDeps = {
  enabled: autoWarmupEnabled,
  stage: async () => {
    const account = (() => { try { return selectedAccount(); } catch { return null; } })();
    if (!account) return null;
    const c = await counters(account.handle, new Date(), undefined, account.timezone);
    return warmingStage({ karma: c.karma, accountAgeDays: c.accountAgeDays });
  },
  warmup: () => warmupDraft(),
  publish: (id) => factCheckThenPublish(id)
}): Promise<{ ran: boolean; draftId: string | null; why: string }> {
  if (!deps.enabled()) return { ran: false, draftId: null, why: 'warmup is off (REDBOT_AUTO_WARMUP=0)' };
  try {
    const stage = await deps.stage();
    if (!stage) return { ran: false, draftId: null, why: 'no account selected' };
    if (!stage.warming) return { ran: false, draftId: null, why: stage.why };
    say.step(`Warming: ${stage.why} — writing one short ordinary comment…`);
    const r = await deps.warmup();
    if (!r.draftId) {
      say.step(`Warmup: nothing to send this cycle (${r.reason}).`);
      return { ran: true, draftId: null, why: r.reason };
    }
    await deps.publish(r.draftId);
    return { ran: true, draftId: r.draftId, why: r.reason };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say.warn(`Warmup step failed: ${msg}`);
    await (deps.rec ?? record)('error', `auto warmup failed: ${msg}`, { level: 'warn', warming: true }).catch(() => undefined);
    return { ran: true, draftId: null, why: msg };
  }
}

export interface FactCheckDeps {
  certify: (draftId: string) => Promise<number>;
  reply: (draftId: string, opts: { unattended: true }) => Promise<number>;
  publish: () => boolean;
}

/** The cycle's last step for the draft it just wrote. The seams exist so a test can stub the model. */
export async function factCheckThenPublish(
  draftId: string,
  deps: FactCheckDeps = { certify: (id) => certifyCmd(id), reply, publish: autoPublishEnabled }
): Promise<void> {
  say.step(`Fact-checking ${draftId}…`);
  await deps.certify(draftId);

  /**
   * AND, WHEN THIS INSTALL HAS BEEN SWITCHED TO IT, PUBLISH.
   *
   * The header of this file says the line it will not cross is publishing, and that stays
   * true of every install that has not set REDBOT_AUTO_PUBLISH=1. On one that has, the
   * decision moves from a person at a prompt to the rule in src/autopublish.ts — which asks
   * for MORE than the prompt did: a CERTIFIED verdict (ESCALATE is explicitly "needs a person
   * who knows the subject"), no hard gate, and no advisory at all.
   *
   * The draft is re-read rather than reused: certifyCmd has just written the verdict onto it.
   *
   * `reply()` is left to do its own refusing. It re-runs the gates against the live page
   * immediately before submitting (reply.ts, the second `evaluateGates`), and that check is
   * the one that catches a thread locked or answered in the minutes since certification —
   * facts no rule here could have known.
   */
  if (!deps.publish()) return;

  /**
   * FIX-AND-RECHECK (Jerome, 2026-10-18). A REJECT whose only hard findings are claims proven false
   * (and claims resting on them) has those sentences deleted and is certified ONCE more; the publish
   * decision then runs on the new draft. Deletion, never a model rewrite — see src/refuted-strip.ts.
   * Each strip costs one more certification (12-19 model calls); REDBOT_STRIP_REFUTED=0 turns it off,
   * and REDBOT_STRIP_SOFT=0 turns off the unsupported-tail half while keeping the proven-false half.
   */
  const target = stripRefutedEnabled() ? await recheckWithoutRefuted(draftId, deps.certify) : draftId;
  const fresh = (await loadDrafts()).find((d) => d.id === target);
  const verdict = fresh?.certification?.verdict ?? null;
  say.step(`Unattended publish check for ${target} (certification: ${verdict ?? 'none'})…`);
  await deps.reply(target, { unattended: true });
}

/**
 * Once a day, ahead of the cycle, the database is copied (src/backup.ts, dailyDatabaseBackup).
 *
 * Ahead of checkWindow on purpose: a backup touches no browser and no Reddit, so quiet hours are
 * the right time for it rather than a reason to skip it. A copy that was made is said in the run
 * log, and the verified file is its record. A failure is recorded as `error` and the cycle still
 * runs — a missing copy must not also cost the day's work. `error` is outside stall-watch's
 * WORK_KINDS and END_KINDS, so the row neither opens nor closes a cycle.
 */
export async function backupBeforeCycle(
  run: () => Promise<DailyDatabaseBackup> = () => dailyDatabaseBackup(getPool()),
  rec: typeof record = record
): Promise<DailyDatabaseBackup | null> {
  let r: DailyDatabaseBackup;
  try {
    r = await run();
  } catch (e) {
    r = { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
  try {
    if (r.skipped) return r;
    if (r.ok) {
      say.step(`Database backed up: ${r.detail}`);
    } else {
      say.warn(`Database backup failed: ${r.detail}`);
      await rec('error', `database backup failed: ${r.detail}`, { backup: 'database', level: 'warn' });
    }
  } catch {
    /* The history row is the record of the backup, not the backup; failing to write it must not
       stop the loop. */
  }
  return r;
}

export async function auto(opts?: { once?: boolean; everyMinutes?: number }): Promise<number> {
  say.head('redbot auto — unattended, up to the fact-check');
  /* Say which install this is, loudly, on the first line of every run. An autonomous install that
     opened with "this never publishes" would be the single most misleading line in the product. */
  if (autoPublishEnabled()) {
    say.warn('UNATTENDED PUBLISHING IS ON (REDBOT_AUTO_PUBLISH=1). This will post to Reddit without asking, ' + publishBarSummary());
  } else {
    say.warn('This never publishes. Approving a reply is still a person’s job.');
  }

  if (opts?.once) return cycle();

  const minutes = Math.max(15, opts?.everyMinutes ?? 60);
  say.step(`Running every ${minutes} minutes. Ctrl+C to stop.`);
  // Deliberately sequential and unbounded: one cycle at a time, forever, until stopped.
  for (;;) {
    /* The rotation gates its own ticks (tools/product/rotation.mjs) and runs `--once`; this gates
       the single-account loop, which would otherwise run straight through the operator's shift. */
    const resting = offWindowReason(new Date());
    if (resting) {
      say.step(resting);
      say.step(`Sleeping ${minutes} minutes…`);
      await sleep(minutes * 60_000);
      continue;
    }
    await backupBeforeCycle();
    try {
      await cycle();
    } catch (e) {
      // A failed cycle must not kill the loop — the next one may well succeed.
      const msg = e instanceof Error ? e.message : String(e);
      say.fail(`Cycle failed: ${msg}`);
      await record('auto.error', msg, { level: 'error' });
    }
    say.step(`Sleeping ${minutes} minutes…`);
    await sleep(minutes * 60_000);
  }
}
