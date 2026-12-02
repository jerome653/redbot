/**
 * A queued `post` job is linted before any browser is touched.
 *
 * `redbot post` (src/commands/post.ts) lints the title and body before publishing. The `post`
 * JOB runner (src/runners.ts) called submitPost with no lint at all, and the scheduler runs a
 * PUBLISH_KINDS job unattended once REDBOT_AUTO_PUBLISH=1 (scheduler.ts). Found by the PR #114
 * verifier, 2 Dec 2026. A post job is person-written (the console form), so it gets the same
 * personWritten rule as `redbot post`: SGEN only with the disclosure line.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config.js';
import type { Job } from '../jobs.js';

const { postJobLintRefusal, registerAllRunners } = await import('../runners.js');
const { runnerFor, clearRunners } = await import('../scheduler.js');

const BODY = `Check whether object caching is actually connected before blaming the theme.
Run wp cache flush and watch whether the query count in Query Monitor drops. If it does not,
the drop-in is not wired up and everything downstream is guesswork.`;

const job = (args: Record<string, string>): Job => ({
  id: 'j1', account: 'no-such-account-post-job-lint-test', kind: 'post', args, state: 'running', attempts: 0,
  createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z'
} as unknown as Job);

test('a clean person-written post passes the job lint', () => {
  assert.equal(postJobLintRefusal('Object caching check', BODY), undefined);
});

test('a post naming SGEN with the disclosure line passes', () => {
  assert.equal(postJobLintRefusal('Object caching', `${BODY}\n\nMore at sgen.com.\n\n${config.brand.disclosureLine}`), undefined);
});

test('a post naming SGEN without the disclosure line is refused', () => {
  assert.match(postJobLintRefusal('Object caching', `${BODY}\n\nSGEN does this.`) ?? '', /disclosure line/);
});

test('the title is linted too: SGEN only in the title, no disclosure line, is refused', () => {
  assert.match(postJobLintRefusal('Why SGEN fixed my cache', BODY) ?? '', /disclosure line/);
});

test('sales language in a post job is refused', () => {
  assert.ok(postJobLintRefusal('Try it', `${BODY}\n\nYou should try builderthing.com — they offer a free trial.`));
});

/* The job's account does not exist, so even if the lint were removed this test could never reach
   a real browser or post anything: the runner would fail on the account instead. */
test('the post runner refuses a failing post before it looks for a browser', async () => {
  clearRunners();
  registerAllRunners();
  const run = runnerFor('post');
  assert.ok(run, 'post runner registered');
  await assert.rejects(
    run(job({ subreddit: 'sgencms', title: 'Object caching', body: `${BODY}\n\nSGEN does this.` })),
    (e: Error) => /refused by the linter/.test(e.message) && !/browser|cdp/i.test(e.message)
  );
  clearRunners();
});
