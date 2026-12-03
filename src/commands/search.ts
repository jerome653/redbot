/**
 * `redbot search "<query>"`          — look, and show what is there. Commits nothing.
 * `redbot search --commit 1,4,7`     — collect only the ones a person picked.
 * `redbot search --commit all`       — collect every candidate from the last preview.
 *
 * **Why this is two steps now.** Until 2026-07-24 a single `search` opened all fifteen
 * results and wrote all fifteen into `threads.json`. Two things followed from that, both
 * observed rather than theorised:
 *
 * - The corpus is the only production evidence redbot has, and a bulk commit puts whatever a
 *   query happened to return into it. Three of the seven drafts pending after Phase 2
 *   targeted threads seven to eight YEARS old (DEFECT-11), because nothing between "the
 *   search returned it" and "it is in the corpus" was a decision anyone made.
 * - Opening fifteen threads costs fifteen page loads against a measured ceiling of 9.5/min.
 *   Spending that on results a person would have rejected at a glance is the expensive half
 *   of the run.
 *
 * So the preview reads the listing only — no thread is opened — and applies the checks that
 * are already mechanical: the announcement-tag and question-shape test from `select.ts`, and
 * the vocabulary check from `competence.ts`. Those are proxies and are labelled as such. They
 * do not decide anything here; they annotate, so the person picking can see what the pipeline
 * would say and disagree with it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { attach, isBrowserUp, isBlocked, NoBrowserError } from '../browser.js';
import {
  runSearch, collectListings, collectThread, DEFAULT_SEARCH_WINDOW, searchWindow
} from '../reddit/scrape.js';
import type { SearchWindow } from '../reddit/scrape.js';
import { sel } from '../reddit/selectors.js';
import { config, DATA, ensureData } from '../config.js';
import { saveThreads, collectedRedditFreshness } from '../store.js';
import { record, say } from '../log.js';
import { THROTTLED } from '../exit-codes.js';
import { looksThrottled } from '../throttle.js';
import { sleep, between } from '../pacing.js';
import { isQuestionShaped } from '../select.js';
import { assessCompetence } from '../competence.js';
import type { Thread } from '../types.js';
import { NOTHING_TO_DO } from '../exit-codes.js';
import { redditPostId } from '../reddit/permalink.js';
import { refreshMinutes } from './read.js';

export const candidatesPath = join(DATA, 'search-candidates.json');

interface Candidate {
  n: number;
  url: string;
  title: string | null;
  /** What the mechanical checks say. Annotation only — the person picking decides. */
  notes: string[];
  /** True when nothing mechanical objected. Not a recommendation. */
  clean: boolean;
}

interface CandidateFile {
  query: string;
  previewedAt: string;
  candidates: Candidate[];
}

/* ------------------------------------------------------------------ *
 * Preview
 * ------------------------------------------------------------------ */

function annotate(title: string | null): { notes: string[]; clean: boolean } {
  const notes: string[] = [];
  if (!title) {
    // A candidate whose title the listing did not expose cannot be pre-judged. Saying so is
    // the honest output; guessing from the URL slug would read as a check that did not happen.
    return { notes: ['title not readable from the listing — nothing could be checked'], clean: false };
  }

  /**
   * Both checks normally read the title AND the body. A listing has no body, and saying so on
   * every note is the difference between "this thread fails the check" and "this thread fails
   * the check as far as a title can show". Measured while building this: the real help request
   * "WordPress plugin conflict is breaking my checkout after a host migration" is flagged,
   * because with no question mark and no explicit ask, a title alone carries no question. The
   * body would have settled it. That is exactly the case a person is here to overrule.
   */
  const shape = isQuestionShaped({ title, body: null });
  if (!shape.pass) notes.push(`shape (title only, body not read): ${shape.detail}`);

  const comp = assessCompetence(title);
  if (!comp.inScope) notes.push(`vocabulary (title only, body not read): ${comp.detail}`);

  return { notes, clean: notes.length === 0 };
}

async function preview(query: string, max: number, time: SearchWindow): Promise<number> {
  /* A search meets the same wall a read does — measured 2026-11-03 20:28:16Z:
     `search preview "agency websites" failed: page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE`.
     That is a 429 in an `error` row: invisible to health.ts and metrics.ts, and counted as a
     fault by the cycle's abandon rule. See the catch block below. */
  say.head(`redbot search "${query}" · past ${time}`);
  if (!(await isBrowserUp())) {
    say.fail(new NoBrowserError(config.browser.cdpEndpoint).message);
    return 1;
  }

  const s = await attach();
  try {
    await runSearch(s.page, query, { time });
    // A block page renders as a normal document; collecting from it scrapes an interstitial and
    // keeps hitting Reddit. `isBlocked` was imported but never called here (evaluation L4).
    if (await isBlocked(s.page)) {
      await record('login.fail', `block page while searching "${query}"`, { query });
      say.fail('Reddit served a block page. Open reddit.com by hand in that Chrome window once, then retry.');
      return 1;
    }

    say.step(`Reading up to ${max} listing entries — no thread is opened…`);

    const listings = await collectListings(s.page, max, sel.searchScope);
    if (!listings.length) {
      /* An empty result is an answer, not a fault — and this is the console's search button. */
      say.warn('The search returned nothing that looks like a post link.');
      return NOTHING_TO_DO;
    }

    const candidates: Candidate[] = listings.map((l, i) => {
      const { notes, clean } = annotate(l.title);
      return { n: i + 1, url: l.url, title: l.title, notes, clean };
    });

    ensureData();
    const file: CandidateFile = { query, previewedAt: new Date().toISOString(), candidates };
    writeFileSync(candidatesPath, JSON.stringify(file, null, 2), 'utf8');

    say.ok(`${candidates.length} candidate(s). Nothing has been collected yet.`);
    console.log();
    for (const c of candidates) {
      const mark = c.clean ? ' ' : '!';
      console.log(`  ${mark} ${String(c.n).padStart(2)}. ${c.title ?? '(title not readable)'}`);
      for (const note of c.notes) console.log(`        ${note}`);
    }
    console.log();

    const clean = candidates.filter((c) => c.clean).length;
    say.step(
      `${clean} of ${candidates.length} raised no mechanical objection. Those checks read the ` +
      `TITLE only and are proxies — a good thread with an unusual title is flagged, and a bad ` +
      `one with a tidy title is not. Read the list.`
    );
    say.step(`Collect what you want:  redbot search --commit ${candidates.filter((c) => c.clean).slice(0, 3).map((c) => c.n).join(',') || '1,2'}`);
    say.step(`Or everything:          redbot search --commit all`);

    await record('search.preview', `"${query}": ${candidates.length} candidates, ${clean} unflagged`, {
      query, candidates: candidates.length, clean
    });
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say.fail(msg);
    if (looksThrottled(msg)) {
      await record('ratelimit', `429 during search "${query}"`, { query, status: 'blocked', stage: 'read' });
      return THROTTLED;
    }
    await record('error', `search preview "${query}" failed: ${msg}`);
    return 1;
  } finally {
    await s.close();
  }
}

/* ------------------------------------------------------------------ *
 * Commit
 * ------------------------------------------------------------------ */

function parsePicks(spec: string, candidates: Candidate[]): { picked: Candidate[]; error?: string } {
  if (spec.trim().toLowerCase() === 'all') return { picked: candidates };

  /**
   * `clean` — every candidate the mechanical checks did not flag, and nothing else.
   *
   * The unattended subset, and the ONLY spec an automated caller may use. `annotate` sets
   * `clean: notes.length === 0` (:84) and a flagged candidate is explicitly a human overrule —
   * commit() warns "you picked them anyway" and says the mechanical checks "are proxies and a
   * person is entitled to overrule them". A loop is not a person, so it takes the clean ones.
   *
   * An empty result is NOT an error here, unlike the numeric path below. Zero clean candidates is
   * an ordinary outcome of a search — measured 2026-09-28, one cycle's thirteen queries returned
   * 0,2,3,0,0,0,0,1,1,1,… — and returning an error would make a normal quiet query count as a
   * failure toward the collection-wall counter in src/commands/auto.ts.
   */
  if (spec.trim().toLowerCase() === 'clean') return { picked: candidates.filter((c) => c.clean) };

  const picked: Candidate[] = [];
  const seen = new Set<number>();
  for (const part of spec.split(',').map((p) => p.trim()).filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    const nums = range
      ? Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) => Number(range[1]) + i)
      : [Number(part)];
    for (const n of nums) {
      if (!Number.isInteger(n)) return { picked: [], error: `"${part}" is not a number, a range, or "all"` };
      const c = candidates.find((x) => x.n === n);
      if (!c) return { picked: [], error: `there is no candidate ${n} — the preview listed 1-${candidates.length}` };
      if (!seen.has(n)) { seen.add(n); picked.push(c); }
    }
  }
  return picked.length ? { picked } : { picked: [], error: 'no candidates were named' };
}

/**
 * The same pre-open skip #120 gave `read` (src/commands/read.ts), applied to the commit path:
 * a picked candidate whose `/comments/<id>/` post is already in the corpus AND still fresh is
 * dropped BEFORE its page is opened. Keyed on redditPostId (src/reddit/permalink.ts) against the
 * collectedRedditFreshness map — the one key that survives the open, since the listing href and
 * the stored permalink hash differently. A candidate older than the refresh window is kept so its
 * comment and score growth is not frozen; one with no `/comments/<id>/` id is kept, failing safe
 * toward collecting. The preview and its scoring are untouched — this only prunes what commit opens.
 */
export function pruneCollectedFresh<T extends { url: string }>(
  picked: T[], freshness: Map<string, number>, refreshMs: number, now = Date.now()
): T[] {
  return picked.filter((c) => {
    const id = redditPostId(c.url);
    if (!id) return true;
    const seen = freshness.get(id);
    return seen === undefined || now - seen >= refreshMs;
  });
}

async function commit(spec: string): Promise<number> {
  if (!existsSync(candidatesPath)) {
    say.fail('No preview on record. Run `redbot search "<query>"` first — it shows what is there without collecting it.');
    return 1;
  }

  let file: CandidateFile;
  try {
    file = JSON.parse(readFileSync(candidatesPath, 'utf8')) as CandidateFile;
  } catch (e) {
    say.fail(`data/search-candidates.json is unreadable (${(e as Error).message}). Re-run the search.`);
    return 1;
  }

  const { picked, error } = parsePicks(spec, file.candidates);
  if (error) { say.fail(error); return 1; }

  say.head(`redbot search --commit — ${picked.length} of ${file.candidates.length} from "${file.query}"`);

  const flagged = picked.filter((c) => !c.clean);
  if (flagged.length) {
    // Not a block. The mechanical checks are proxies and a person is entitled to overrule
    // them — but the overrule should be visible in the log, not silent.
    say.warn(`${flagged.length} of these were flagged in the preview and you picked them anyway:`);
    for (const c of flagged) say.step(`  ${c.n}. ${c.title ?? '(no title)'} — ${c.notes.join('; ')}`);
  }

  if (!(await isBrowserUp())) {
    say.fail(new NoBrowserError(config.browser.cdpEndpoint).message);
    return 1;
  }

  const s = await attach();
  const threads: Thread[] = [];
  try {
    /* Pre-open skip (same rule as src/commands/read.ts, added for the search path): drop picked
       candidates whose thread is already collected and still fresh BEFORE opening their pages, so a
       search no longer re-opens threads the corpus already holds. The window is shared with read via
       refreshMinutes (config.limits.threadRefreshMinutes / REDBOT_REREAD_AFTER_MINUTES). */
    const freshness = await collectedRedditFreshness();
    const refreshMs = Math.max(0, refreshMinutes()) * 60_000;
    const toOpen = pruneCollectedFresh(picked, freshness, refreshMs);
    const skippedFresh = picked.length - toOpen.length;
    if (skippedFresh > 0) {
      say.step(`  ${skippedFresh} already collected and fresh — opening ${toOpen.length} of ${picked.length}.`);
    }
    let skipped = 0;
    for (const [i, c] of toOpen.entries()) {
      /**
       * Same envelope as src/reddit/collect-run.ts. This loop opens one Reddit page per candidate
       * and had no pacing at all — the gap bb171d6 named and deliberately left out of scope
       * because nothing on the auto path reached it. The auto path reaches it now.
       *
       * config.ts:456-458: "the previous values (900-2600 ms) produced HTTP 429 after roughly 75
       * page loads in a few minutes." A cycle already spends ~105 loads on reads, so unpaced
       * commits on top of that is the measured way back into the wall.
       */
      if (i > 0) {
        await sleep(between(config.pacing.minActionMs, config.pacing.maxActionMs));
        if (i % config.pacing.burstEvery === 0) await sleep(config.pacing.burstPauseMs);
      }
      try {
        const t = await collectThread(s.page, c.url, 'search', file.query);
        if (t) {
          threads.push(t);
          say.step(`  [${i + 1}/${toOpen.length}] ${t.title.slice(0, 70)}`);
        } else {
          skipped++;
          say.step(`  [${i + 1}/${toOpen.length}] skipped — no title found`);
        }
      } catch (e) {
        skipped++;
        say.step(`  [${i + 1}/${toOpen.length}] skipped — ${e instanceof Error ? e.message.slice(0, 60) : String(e)}`);
      }
    }
    if (skipped) say.warn(`${skipped} thread(s) skipped and not counted.`);

    const added = await saveThreads(threads);
    say.ok(`Collected ${threads.length} threads (${added} new). Next: redbot opportunity`);
    await record('search', `"${file.query}": committed ${threads.length} of ${file.candidates.length}, ${added} new`, {
      query: file.query,
      previewed: file.candidates.length,
      picked: picked.length,
      collected: threads.length,
      added,
      overruled: flagged.length
    });
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say.fail(msg);
    await record('error', `search commit failed: ${msg}`);
    return 1;
  } finally {
    await s.close();
  }
}

/* ------------------------------------------------------------------ *
 * Entry
 * ------------------------------------------------------------------ */

export async function search(
  query: string | undefined,
  limit?: number,
  commitSpec?: string,
  time?: string
): Promise<number> {
  if (commitSpec !== undefined) return commit(commitSpec);
  if (!query) {
    say.fail('Usage: redbot search "<query>" [--time week]   then   redbot search --commit <1,4,7|all>');
    return 1;
  }

  /* Checked before the browser: Reddit IGNORES a `t=` it does not recognise and searches all
     time, so a typo'd window is silently the widest possible search — which is how threads
     seven and eight years old reached the corpus. */
  let window: SearchWindow;
  try {
    window = searchWindow(time ?? DEFAULT_SEARCH_WINDOW);
  } catch (e) {
    say.fail(e instanceof Error ? e.message : String(e));
    return 1;
  }

  return preview(query, limit ?? config.limits.maxThreadsPerRead, window);
}

export { parsePicks as _parsePicks, annotate as _annotate, pruneCollectedFresh as _pruneCollectedFresh };
