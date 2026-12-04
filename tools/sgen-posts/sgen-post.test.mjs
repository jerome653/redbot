/**
 * The daily disclosed SGEN post (tools/sgen-posts/sgen-post.mjs). The pure parts are tested
 * here; the network and the console call are thin wrappers around them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  articleUrls, buildPost, pickNext, postedToday, inHours, holdReason, sendOutcome, takeLock, ceilingSkip
} from './sgen-post.mjs';
import { postJobLintRefusal } from '../../dist/runners.js';
import { config } from '../../dist/config.js';

const INDEX = `<nav><a href="https://sgen.com/blog/nav-link">x</a></nav>
<a href="https://sgen.com/blog/first-post">a</a><a href="/blog/second-post">b</a>
<a href="https://sgen.com/blog/first-post">dup</a><a href="https://sgen.com/blog?page=2">p</a>
<a href="https://sgen.com/pricing">no</a>`;

const P1 = 'Website migration SEO is the work of carrying your search rankings across when your site moves to a new platform. Rankings survive a move when URLs, redirects and metadata are handled deliberately.';
const P2 = 'Permanent losses are almost always caused by preventable things &mdash; missing redirects, pages nobody inventoried, a staging site left visible to search engines&nbsp;at launch.';
const ARTICLE = `<html><head><title>Website Migration SEO | SGEN</title><script>var x="<p>not this</p>"</script></head>
<body><nav><p>Home Pricing Blog and a long enough nav paragraph that must never be picked up as body text here.</p></nav>
<h1>Website Migration SEO: A Guide for <em>Small</em> Businesses</h1><p>short</p><p>${P1}</p><p>${P2}</p>
<p>${'A third paragraph that is long enough to count but should push past the budget. '.repeat(12)}</p>
<footer><p>Copyright SGEN and a footer paragraph long enough to be mistaken for body text if not stripped.</p></footer></body></html>`;

test('articleUrls: article links only, absolute, de-duplicated, page order, nav included', () => {
  assert.deepEqual(articleUrls(INDEX), [
    'https://sgen.com/blog/nav-link', 'https://sgen.com/blog/first-post', 'https://sgen.com/blog/second-post'
  ]);
});

test('buildPost: title from h1, body from the article intro, link and disclosure line', () => {
  const p = buildPost(ARTICLE, 'https://sgen.com/blog/website-migration-seo-guide');
  assert.equal(p.title, 'Website Migration SEO: A Guide for Small Businesses');
  assert.ok(p.body.startsWith('Website migration SEO is the work'), p.body);
  assert.ok(p.body.includes('Permanent losses are almost always caused'), 'second paragraph kept');
  assert.ok(!/not this|Home Pricing|Copyright/.test(p.body), 'script, nav and footer stripped');
  assert.ok(!/&mdash;|&nbsp;|\u2014/.test(p.body), 'entities decoded and clause dashes removed');
  assert.ok(p.body.includes('https://sgen.com/blog/website-migration-seo-guide'));
  assert.ok(p.body.trimEnd().endsWith(config.brand.disclosureLine));
  assert.ok(p.body.length <= 1300, `body is bounded (${p.body.length})`);
});

test('buildPost output passes the same lint a queued post must pass', () => {
  const p = buildPost(ARTICLE, 'https://sgen.com/blog/website-migration-seo-guide');
  assert.equal(postJobLintRefusal(p.title, p.body), undefined);
});

test('buildPost refuses a page with no h1 or no usable paragraph', () => {
  assert.ok(buildPost('<p>' + 'x'.repeat(200) + '</p>', 'u').error);
  assert.ok(buildPost('<h1>T</h1><p>tiny</p>', 'u').error);
});

test('pickNext: first article not already in the ledger, in any state', () => {
  const urls = ['a', 'b', 'c'];
  assert.equal(pickNext(urls, { posts: [{ url: 'a', status: 'posted' }, { url: 'b', status: 'skipped-lint' }] }), 'c');
  assert.equal(pickNext(urls, { posts: urls.map((url) => ({ url, status: 'posted' })) }), null);
  assert.equal(pickNext(urls, { posts: [] }), 'a');
});

test('postedToday counts posts and attempts on the Manila day only', () => {
  const ledger = { posts: [
    { url: 'a', account: 'acct', status: 'posted', at: '2026-12-02T03:00:00Z' },
    { url: 'b', account: 'other', status: 'posted', at: '2026-12-02T03:00:00Z' }
  ] };
  assert.equal(postedToday(ledger, 'acct', new Date('2026-12-02T15:59:00Z')), true);   // 23:59 Manila 2 Dec
  assert.equal(postedToday(ledger, 'acct', new Date('2026-12-02T16:01:00Z')), false);  // 00:01 Manila 3 Dec
  assert.equal(postedToday(ledger, 'nobody', new Date('2026-12-02T04:00:00Z')), false);
});

test('postedToday counts attempting and failed entries, not skipped-lint ones', () => {
  const at = '2026-12-02T03:00:00Z';
  const now = new Date('2026-12-02T04:00:00Z');
  for (const status of ['attempting', 'failed', 'unknown']) {
    assert.equal(postedToday({ posts: [{ url: 'a', account: 'acct', status, at }] }, 'acct', now), true, status);
  }
  assert.equal(postedToday({ posts: [{ url: 'a', account: 'acct', status: 'skipped-lint', at }] }, 'acct', now), false);
});

const noBrake = () => null;
test('holdReason: removal brake, then any verdict that may not publish', () => {
  assert.equal(holdReason({ state: 'Caution', mayPublish: true, reasons: [] }, noBrake), null);
  assert.match(holdReason({ state: 'Healthy', mayPublish: true, reasons: [] }, () => 'cooling off'), /cooling off/);
  assert.match(holdReason({ state: 'Cooldown', mayPublish: false, reasons: ['rate-limited'] }, noBrake), /Cooldown: rate-limited/);
});

test('sendOutcome: only an answer with neither code nor output is not-started', () => {
  assert.equal(sendOutcome({ ok: false, error: '"x" is still running' }).status, 'not-started');
  const posted = sendOutcome({ ok: true, code: 0, output: '  OK  Posted — https://www.reddit.com/r/sgencms/comments/abc/t/\n' });
  assert.deepEqual(posted, { status: 'posted', permalink: 'https://www.reddit.com/r/sgencms/comments/abc/t/' });
  assert.equal(sendOutcome({ ok: false, code: null, output: 'Posted — https://www.reddit.com/r/x/comments/1/' }).status, 'failed', 'killed after posting: never retried');
  assert.equal(sendOutcome({ ok: false, code: 1, output: 'refused' }).status, 'failed');
  assert.equal(sendOutcome({ ok: true, code: 0, output: 'no link printed' }).status, 'failed');
  assert.equal(sendOutcome({ transport: 'The operation was aborted due to timeout' }).status, 'unknown');
  assert.equal(sendOutcome(undefined).status, 'unknown');
});

test('takeLock: exclusive while held, free after release, taken over when stale', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'sgen-lock-')), 'l');
  const release = takeLock(p);
  assert.ok(release);
  assert.equal(takeLock(p), null, 'a second run is refused');
  release();
  const again = takeLock(p);
  assert.ok(again, 'free after release');
  utimesSync(p, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  assert.ok(takeLock(p), 'an hour-old lock is stale and taken over');
});

test('takeLock: a lock younger than a run can live (30 min under systemd) is never taken over', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'sgen-lock-')), 'l');
  assert.ok(takeLock(p));
  const ago = (min) => new Date(Date.now() - min * 60_000);
  utimesSync(p, ago(31), ago(31));
  assert.equal(takeLock(p), null, '31 min old: the first run may still be sending');
  utimesSync(p, ago(46), ago(46));
  assert.ok(takeLock(p), '46 min old: past any run, taken over');
});

test('sendOutcome: a code with no output still means the command ran', () => {
  assert.equal(sendOutcome({ ok: false, code: 1 }).status, 'failed');
  assert.equal(sendOutcome({ ok: false, code: null }).status, 'failed');
});

test('inHours: the Manila posting window', () => {
  assert.equal(inHours('21-24', new Date('2026-12-02T13:30:00Z')), true);   // 21:30 Manila
  assert.equal(inHours('21-24', new Date('2026-12-02T12:59:00Z')), false);  // 20:59 Manila
  assert.equal(inHours('21-24', new Date('2026-12-02T15:59:00Z')), true);   // 23:59 Manila
});

test('ceilingSkip: a NULL ceiling is a graduated account riding the global cap, not a parked one', () => {
  // src/db/ceilings.ts graduates a mature stage pin 3 -> NULL, and src/window.ts dailyCeilingFor
  // reads NULL as "no per-account number, use the global cap". The SGEN post must agree.
  assert.equal(ceilingSkip({ c: null }), null);
  assert.equal(ceilingSkip({ c: 10 }), null);
  assert.equal(ceilingSkip({ c: 1 }), null);
  assert.match(ceilingSkip({ c: 0 }), /ceiling 0/);
  assert.match(ceilingSkip(undefined), /unknown/);
});
