/**
 * The SEARCH commit path gets the same pre-open skip `read` got in #120 (src/commands/read.ts):
 * a picked candidate whose `/comments/<id>/` post is already in the corpus AND still fresh is
 * dropped BEFORE its page is opened, so a search no longer re-opens threads it already has.
 *
 * `_pruneCollectedFresh` is the pure core of that filter — the same rule read.ts applies inline,
 * keyed on redditPostId (src/reddit/permalink.ts) against the collectedRedditFreshness map. These
 * tests drive it directly (no browser, no corpus); the freshness query itself is covered by
 * src/test/collected-freshness.test.ts, and the window parsing by src/test/read-refresh.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { _pruneCollectedFresh as prune } from "../commands/search.js";

const NOW = Date.parse("2026-12-03T00:00:00.000Z");
const MIN = 60_000;
const C = (n: number, url: string) => ({ n, url, title: `t${n}`, notes: [] as string[], clean: true });

// aaa111 collected 10 min ago, bbb222 never collected.
const FRESH = new Map<string, number>([["aaa111", NOW - 10 * MIN]]);

test("skips an already-collected FRESH candidate and keeps a never-collected one", () => {
  const picked = [
    C(1, "https://reddit.com/r/Wordpress/comments/aaa111/slug/"),
    C(2, "https://reddit.com/r/Wordpress/comments/bbb222/slug/")
  ];
  const out = prune(picked, FRESH, 30 * MIN, NOW); // refresh window 30 min > 10 min seen
  assert.deepEqual(out.map((c) => c.n), [2], "fresh aaa111 pruned, new bbb222 kept");
});

test("re-opens an already-collected candidate once it is STALE (older than the window)", () => {
  const picked = [C(1, "https://reddit.com/r/Wordpress/comments/aaa111/slug/")];
  const out = prune(picked, FRESH, 5 * MIN, NOW); // window 5 min < 10 min seen -> stale
  assert.deepEqual(out.map((c) => c.n), [1], "stale thread is re-opened");
});

test("a different slug for the SAME post id is still recognised as collected", () => {
  const picked = [C(1, "https://reddit.com/r/Wordpress/comments/aaa111/a_totally_different_slug/?x=1")];
  const out = prune(picked, FRESH, 30 * MIN, NOW);
  assert.deepEqual(out, [], "the skip keys on the /comments/<id>/ id, not the whole url");
});

test("a candidate with no /comments/<id>/ id is kept, failing safe toward collecting", () => {
  const picked = [C(1, "https://reddit.com/user/someone/"), C(2, "https://reddit.com/r/Wordpress/comments/aaa111/s/")];
  const out = prune(picked, FRESH, 30 * MIN, NOW);
  assert.deepEqual(out.map((c) => c.n), [1], "non-comments url kept; fresh comments url pruned");
});

test("an empty freshness map opens everything (nothing collected yet)", () => {
  const picked = [C(1, "https://reddit.com/r/Wordpress/comments/aaa111/s/"), C(2, "https://reddit.com/r/Wordpress/comments/bbb222/s/")];
  const out = prune(picked, new Map(), 30 * MIN, NOW);
  assert.deepEqual(out.map((c) => c.n), [1, 2]);
});
