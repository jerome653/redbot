/**
 * `redbot read <subreddit>`
 *
 * Browses a subreddit, opens each post, collects it into data/threads.json.
 * Works with a saved session; falls back to logged-out reading if there is none.
 */
import { attach, isBrowserUp, isBlocked, isRateLimited, NoBrowserError } from '../browser.js';
import {
  openSubreddit, collectPermalinks, collectThread, feedSort, DEFAULT_FEED_SORT
} from '../reddit/scrape.js';
import { collectRun } from '../reddit/collect-run.js';
import { sel } from '../reddit/selectors.js';
import { config } from '../config.js';
import { sleep } from '../pacing.js';
import { saveThreads, collectedRedditFreshness } from '../store.js';
import { redditPostId } from '../reddit/permalink.js';
import { record, say } from '../log.js';
import { THROTTLED } from '../exit-codes.js';
import { backoffMs, looksThrottled } from '../throttle.js';

/**
 * `sort` matters more than it looks, and it used to default to `hot`, which is where warming
 * goes to die: measured 2026-07-27, the YOUNGEST thread in r/WordPress's hot feed was 2.7h old,
 * because a thread has to accumulate engagement before it becomes hot. The warming protocol
 * wants threads under 2h — so from `hot`, the rule could never be satisfied and `warmup`
 * reported zero targets forever. The publish gate says the same thing one step later: 72h and
 * the thread is a footprint, not a reply. Measured on r/WordPress 2026-08-11, `/hot` → 0 of 20
 * survived the prefilter and `--sort new` → 12 of 35 did.
 *
 * So the default is `new` (`DEFAULT_FEED_SORT`) and `hot` is one flag away — `redbot read
 * r/WordPress --sort hot`.
 */
/**
 * A source page that yields no post links, recorded as a selector miss the way
 * src/commands/session.ts records one.
 *
 * r/Wordpress_Development read "Collected 0 threads" in every cycle from 2026-10-17 with nothing
 * else on record (#33): the page had no community feed and the generic site title, which a
 * private, banned or misspelled community gives. The page title is kept so the row says which.
 */
/**
 * How old a collected thread may be before `read` will re-open it. `config.limits.threadRefreshMinutes`
 * is the default; REDBOT_REREAD_AFTER_MINUTES overrides it (read at the call site, like
 * `collectEveryMinutes`, rather than baked into the frozen config literal). A non-numeric or
 * negative value falls back to the config default.
 */
export function refreshMinutes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.REDBOT_REREAD_AFTER_MINUTES;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : config.limits.threadRefreshMinutes;
}

/**
 * Does this page TITLE say the slug never resolved to a community?
 *
 * When redbot navigates to `/r/<slug>/new/` and the slug is not a real community - not found,
 * private, banned, or a typo - reddit does not serve a feed. It serves its generic landing
 * document, whose <title> is the site title rather than the subreddit's. That page carries no
 * `/comments/` links, so collectPermalinks returns 0 and the read is INDISTINGUISHABLE from a
 * genuinely quiet community: a selector.miss with collected 0.
 *
 * That ambiguity is exactly what let r/Wordpress_Development (#33) sit on the list for 57 days
 * bleeding ~15 page loads a cycle. MEASURED on cardinal: every one of 20+ empty reads from
 * 2026-11-10 to 2026-11-12 recorded the page title "Reddit - The heart of the internet", the
 * generic landing title, while the same account collected from other subreddits in the same
 * cycles (so it was not a 429 - those record as ratelimit).
 *
 * This recognises that generic title so an empty read on a non-resolving slug can be FLAGGED
 * (unavailable: true on the row) and acted on at once, rather than waiting for a week of zero
 * yield. It is deliberately a tight allowlist of the generic landing title, not a fuzzy match: a
 * real subreddit's title ("r/webdev", "WordPress - Reddit") must never be mistaken for a dead
 * slug, because that would switch off a working source.
 */
const REDDIT_GENERIC_TITLES = new Set([
  'reddit - the heart of the internet',
  'reddit',
]);

export function looksLikeMissingCommunity(title: string | null | undefined): boolean {
  if (!title) return false;
  return REDDIT_GENERIC_TITLES.has(title.trim().toLowerCase());
}

export async function noteEmptyRead(page: { title(): Promise<string> }, name: string): Promise<void> {
  const title = await page.title().catch(() => '');
  const unavailable = looksLikeMissingCommunity(title);
  await record('selector.miss', `no post links found on r/${name}`, {
    subreddit: name, selectors: 'sel.feedScope', title,
    ...(unavailable ? { unavailable: true } : {})
  });
  if (unavailable) {
    say.warn(`r/${name} does not resolve to a community - reddit served its generic landing page ` +
             `(title "${title}"), not a feed, so this slug is unavailable (not found, private, ` +
             `banned or misspelled). Turn it off: \`redbot sources off ${name}\`.`);
  } else {
    say.warn(`r/${name} showed no posts (page title "${title}"). If it stays empty, it may be private, banned or misspelled: \`redbot sources off ${name}\`.`);
  }
}

export async function read(subreddit: string | undefined, limit?: number, sort?: string): Promise<number> {
  if (!subreddit) {
    say.fail('Usage: redbot read <subreddit>');
    return 1;
  }
  const name = subreddit.replace(/^\/?r\//i, '');
  const max = limit ?? config.limits.maxThreadsPerRead;

  /* Checked BEFORE a browser is attached: a typo'd sort renders as a page with no posts, which
     reads as "the subreddit is quiet" instead of "that is not a sort". */
  let feed: string;
  try {
    feed = feedSort(sort ?? DEFAULT_FEED_SORT);
  } catch (e) {
    say.fail(e instanceof Error ? e.message : String(e));
    return 1;
  }

  say.head(`redbot read r/${name} · ${feed}`);
  if (!(await isBrowserUp())) {
    say.fail(new NoBrowserError(config.browser.cdpEndpoint).message);
    return 1;
  }
  const s = await attach();

  try {
    await openSubreddit(s.page, name, feed);

    /* Arriving into a 429 is different from meeting one halfway down the list: there is nothing
       collected to keep, and every link we are about to open would meet the same wall. Back off
       once — the budget the config has described since DEFECT-02 — and only then give up. */
    for (let attempt = 0; await isRateLimited(s.page); attempt++) {
      /* `stage: 'read'` is load-bearing, not a label. src/health.ts counts only PUBLISH-stage
         429s toward a cooldown: a throttle while collecting used to set mayPublish=false, which
         gates.ts:363 turned into a `health` advisory that refused every unattended publish. This
         loop reads 25 sources per cycle, so it blocked itself for nine days. */
      await record('ratelimit', `429 opening r/${name}`, { subreddit: name, status: 'blocked', stage: 'read' });
      if (attempt >= config.budget.maxRateLimitRetries) {
        /* THROTTLED, not FAILED. The cycle loop counts these separately: two sources that broke
           is the host refusing this account and ends collection, while two that were throttled is
           a rate and must not — the rule that abandoned two whole cycles on 2026-11-03. The
           subreddit is on cooldown from the row above either way (src/throttle.ts). */
        say.fail(`Rate-limited on r/${name}. Nothing collected; it will be left alone for a while.`);
        return THROTTLED;
      }
      const waitMs = backoffMs(attempt + 1, {
        baseMs: config.budget.rateLimitBackoffMs, maxMs: config.budget.rateLimitBackoffMaxMs
      });
      say.warn(`Rate-limited. Waiting ${Math.round(waitMs / 1000)}s before one retry…`);
      await sleep(waitMs);
      await openSubreddit(s.page, name, feed);
    }

    // A block page renders as a normal document, so collection would otherwise scrape an
    // interstitial and count it as "0 threads" while hammering Reddit. `isBlocked` was imported
    // but never called on this path (evaluation L4); check it before collecting.
    if (await isBlocked(s.page)) {
      await record('login.fail', `block page while opening r/${name}`, { subreddit: name });
      say.fail('Reddit served a block page. Open reddit.com by hand in that Chrome window once, then retry.');
      return 1;
    }

    say.step(`Collecting up to ${max} posts…`);

    const links = await collectPermalinks(s.page, max, sel.feedScope);
    say.step(`Found ${links.length} post links.`);
    if (links.length === 0) await noteEmptyRead(s.page, name);

    /* Skip a listing link whose thread is already in the corpus and still fresh, BEFORE opening
       its page. This loop is the highest-request path in the product; a year of corpus made
       "15 links, 1 new" the normal case, so 14 of every 15 opens were re-reads that spent the
       whole cycle before it could draft or publish (measured on cardinal 2026-12-02). A known
       thread is re-opened once it is older than `threadRefreshMinutes`, so comment and score
       growth is not frozen; a link with no `/comments/<id>/` id is opened, failing safe toward
       collecting. */
    const freshness = await collectedRedditFreshness();
    const refreshMs = Math.max(0, refreshMinutes()) * 60_000;
    const now = Date.now();
    const links2 = links.filter((l) => {
      const id = redditPostId(l);
      if (!id) return true;
      const seen = freshness.get(id);
      return seen === undefined || now - seen >= refreshMs;
    });
    const skippedFresh = links.length - links2.length;
    if (skippedFresh > 0) {
      say.step(`  ${skippedFresh} already collected and fresh — opening ${links2.length} of ${links.length}.`);
    }

    /* The loop lives in reddit/collect-run.ts, which is where a 429 stopped being a skip. */
    const out = await collectRun(links2, {
      fetch: (link) => collectThread(s.page, link, 'read'),
      rateLimited: () => isRateLimited(s.page),
      onRateLimit: (link, hit) => record('ratelimit', `429 while collecting r/${name}`, {
        subreddit: name, threadUrl: link, status: 'blocked', hit, stage: 'read'
      }),
      onThread: (t, i, total) => say.step(`  [${i + 1}/${total}] ${t.title.slice(0, 70)}`),
      onSkip: (_l, i, total, why) => say.step(`  [${i + 1}/${total}] skipped — ${why}`),
      onBackoff: (ms) => say.warn(`Rate-limited. Waiting ${Math.round(ms / 1000)}s before one retry…`)
    });

    if (out.skipped) say.warn(`${out.skipped} thread(s) skipped and not counted.`);
    if (out.stoppedEarly) {
      say.warn(`Rate-limited — stopped with ${out.notAttempted} post(s) unopened rather than hammering Reddit.`);
    }

    const added = await saveThreads(out.threads);
    say.ok(`Collected ${out.threads.length} threads (${added} new). Next: redbot analyze`);
    /* The sort is recorded because `insights` splits a "too old" drop into a FEED cause and a
       STALE cause, and "which feed did this batch come from" is the evidence for that split.
       `rateLimited` rides along so a thin batch can be told from a throttled one afterwards. */
    await record('read', `r/${name}: ${out.threads.length} threads, ${added} new`, {
      subreddit: name, collected: out.threads.length, added, sort: feed,
      ...(out.rateLimitHits ? { rateLimitHits: out.rateLimitHits, stoppedEarly: out.stoppedEarly } : {})
    });
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say.fail(msg);
    /* A navigation that dies ON a 429 arrives here as ERR_HTTP_RESPONSE_CODE_FAILURE and used to
       be filed as a generic error — invisible to the two counters that read `ratelimit` rows. */
    /* A navigation that dies ON a 429 arrives here as ERR_HTTP_RESPONSE_CODE_FAILURE, and the
       live page is often gone by the time we can ask it — so the MESSAGE is read too. Measured
       2026-11-03 20:28:16Z, that shape was filed as a plain `error` row, which the two counters
       that read `ratelimit` cannot see and the abandon rule counted as a fault. */
    const throttled = (await isRateLimited(s.page).catch(() => false)) || looksThrottled(msg);
    if (throttled) {
      await record('ratelimit', `429 during read of r/${name}`, { subreddit: name, status: 'blocked', stage: 'read' });
      return THROTTLED;
    }
    await record('error', `read r/${name} failed: ${msg}`);
    return 1;
  } finally {
    await s.close();
  }
}
