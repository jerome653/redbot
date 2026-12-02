import test from 'node:test';
import assert from 'node:assert/strict';
import { lintDraft, ensureDisclosure, withAiDisclosure } from '../disclosure.js';
import { config } from '../config.js';

const GOOD = `Check whether object caching is actually connected before blaming the theme.
Run wp cache flush and watch whether the query count in Query Monitor drops. If it does not,
the drop-in is not wired up and everything downstream is guesswork.`;

test('clean technical draft passes', () => {
  const r = lintDraft(GOOD);
  assert.equal(r.ok, true, r.issues.join('; '));
  assert.equal(r.mentionsBrand, false);
});

test('M5: the sanctioned AI-disclosure line passes the linter; arbitrary AI voice still blocks', () => {
  // Where a subreddit requires an AI label, a person can add the one sanctioned line and the
  // reply still lints clean. Any other AI self-reference remains blocked.
  const labelled = withAiDisclosure(GOOD);
  const r = lintDraft(labelled);
  assert.equal(r.ok, true, `sanctioned AI label must pass: ${r.issues.join('; ')}`);
  assert.ok(labelled.includes(config.aiDisclosureLine));

  const rogue = lintDraft(`${GOOD}\n\nAs an AI language model, I generated this with Claude.`);
  assert.equal(rogue.ok, false, 'unsanctioned AI self-reference must still be blocked');
  assert.ok(rogue.issues.some((i) => /AI or names the model/i.test(i)), rogue.issues.join('; '));
});

test('a generated reply naming the employer is rejected outright', () => {
  const r = lintDraft(`${GOOD}\n\nSGEN handles this differently.`);
  assert.equal(r.ok, false);
  assert.equal(r.mentionsBrand, true);
  assert.ok(r.issues.some((i) => /must not mention/i.test(i)), r.issues.join('; '));
});

test('a disclosure line does NOT rescue a generated brand mention', () => {
  const body = `${GOOD}\n\nSGEN handles this differently.\n\n${config.brand.disclosureLine}`;
  const r = lintDraft(body);
  assert.equal(r.ok, false, 'forbidMention is on — generated replies never name the employer');
  assert.equal(r.hasDisclosure, true);
});

/* 2026-12-02 (Jerome: "2 under sgen"): a POST a person wrote and typed SEND for may name SGEN —
   with the disclosure line, which is the position this file's header already states for a
   human-added mention. Generated text (every caller that does not say otherwise) is unchanged. */
test('a person-written post may name SGEN WITH the disclosure line', () => {
  const body = `${GOOD}

Full write-up: https://www.sgen.com/blog/example

${config.brand.disclosureLine}`;
  const r = lintDraft(body, { personWritten: true });
  assert.equal(r.ok, true, r.issues.join('; '));
  assert.equal(r.mentionsBrand, true);
});

test('a person-written post naming SGEN WITHOUT the disclosure line is refused', () => {
  const r = lintDraft(`${GOOD}

SGEN handles this differently.`, { personWritten: true });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /without the disclosure line/i.test(i)), r.issues.join('; '));
});

test('personWritten relaxes ONLY the brand rule — every other check still runs', () => {
  const r = lintDraft(`${GOOD}

SGEN offers a free trial.

${config.brand.disclosureLine}`, { personWritten: true });
  assert.equal(r.ok, false, 'sales language still refuses');
});

test('an explicit personWritten:false behaves exactly like a generated reply', () => {
  const r = lintDraft(`${GOOD}

SGEN handles this.

${config.brand.disclosureLine}`, { personWritten: false });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /must not mention/i.test(i)));
});

test('the domain form is caught too', () => {
  const r = lintDraft(`${GOOD}\n\nHave a look at sgen.com for this.`);
  assert.equal(r.ok, false);
  assert.equal(r.mentionsBrand, true);
});

test('sales language is rejected', () => {
  const r = lintDraft(`${GOOD}\n\nYou should try builderthing.com — they offer a free trial.`);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /sales language/i.test(i)), r.issues.join('; '));
});

test('fabricated personal experience is rejected', () => {
  const r = lintDraft(`I had this exact problem last year on a client build. ${GOOD}`);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /personal experience/i.test(i)));
});

test('engagement bait is rejected', () => {
  const r = lintDraft(`${GOOD}\n\nHope this helps!`);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /engagement-bait/i.test(i)));
});

test('too-short draft is rejected', () => {
  assert.equal(lintDraft('try clearing the cache').ok, false);
});

test('ensureDisclosure fires only on a human-added brand mention, and is idempotent', () => {
  assert.equal(ensureDisclosure(GOOD), GOOD);
  const withMention = ensureDisclosure(`${GOOD}\n\nsgen.com does this server-side.`);
  assert.ok(withMention.includes(config.brand.disclosureLine));
  assert.equal(ensureDisclosure(withMention), withMention);
});

test('naming a third-party open-source tool is fine', () => {
  const r = lintDraft(
    `${GOOD}\n\nQuery Monitor and WP-CLI will both show you this without guessing.`
  );
  assert.equal(r.ok, true, r.issues.join('; '));
});

// --- DEFECT-06 regression: agent artefacts must never reach Reddit ---
test('DEFECT-06: plan-mode meta text is rejected', () => {
  const r = lintDraft(`${GOOD}\n\nPlan file done. ExitPlanMode tool unavailable here.`);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /agent text leaked/i.test(i)), r.issues.join('; '));
});

test('DEFECT-06: a local Windows path is rejected', () => {
  const r = lintDraft(GOOD + "\n\nSaved: C:" + "\\\\" + "Users" + "\\\\" + "someone");
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /agent text leaked/i.test(i)));
});

test('DEFECT-06: memory/cwd commentary is rejected', () => {
  const r = lintDraft(`${GOOD}\n\nFlag: cwd (Projects/redbot) matches a memory pin note.`);
  assert.equal(r.ok, false);
});

test('DEFECT-06: a normal reply mentioning a file name still passes', () => {
  const r = lintDraft(`${GOOD}\n\nAdd define('WP_DEBUG', true) to wp-config.php and reload.`);
  assert.equal(r.ok, true, r.issues.join('; '));
});

// --- DEFECT-06 residual: preamble addressed to the operator, not the thread ---
test('DEFECT-06b: "Draft below ... ready to edit/post" is rejected', () => {
  const r = lintDraft('Draft below, WP Super Cache diagnosis angle, ready to edit/post.\n\n' + GOOD);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /preamble/i.test(i)), r.issues.join('; '));
});

test('DEFECT-06b: "Here is the draft:" is rejected', () => {
  const r = lintDraft('Here is the draft:\n\n' + GOOD);
  assert.equal(r.ok, false);
});

test('DEFECT-06b: the word "draft" later in a real reply is fine', () => {
  const r = lintDraft(GOOD + '\n\nKeep a draft copy of wp-config.php before you edit it.');
  assert.equal(r.ok, true, r.issues.join('; '));
});

/* ------------------------------------------------------------------ *
 * DEFECT-10 (2026-07-22) — the linter PASSED a real leaked draft.
 *
 * Found by reading generated output rather than trusting the linter's verdict. The draft
 * opened with tool-state commentary and only announced itself as a draft on the third line,
 * after a blank line — and the preamble check read line 1 only. The fix scans the opening
 * block and adds a handoff-marker rule; these tests pin both, plus the two false positives
 * the wider scan could plausibly introduce.
 * ------------------------------------------------------------------ */

test('DEFECT-10: tool/permission-state commentary is rejected', () => {
  const r = lintDraft(
    'One sec — checked site fetch, blocked by permission gate. Reply written from generic ' +
    'diagnosis, no site-specific confirm.\n\nThat behaviour usually means a script is ' +
    'manipulating the sidebar height after load.',
  );
  assert.equal(r.ok, false);
});

test('DEFECT-10: a handoff marker below line 1 is rejected', () => {
  const r = lintDraft(
    "Quick note before the reply.\n\nHere's the draft reply:\n\n---\n\nOpen DevTools and check " +
    'the Console tab for errors on load.',
  );
  assert.equal(r.ok, false);
});

test('DEFECT-10: a genuine reply mentioning a permission error still passes', () => {
  const r = lintDraft(
    'That 403 is almost certainly a file permission problem on wp-content/uploads. Check that ' +
    'the directory is 755 and owned by the web server user, then retry the upload.',
  );
  assert.equal(r.ok, true, r.issues.join('; '));
});

test('DEFECT-10: a section rule further down the reply still passes', () => {
  const r = lintDraft(
    'Two things to check, in order.\n\nFirst, open the Network tab and look at the response ' +
    'body for the failing request. If it is HTML rather than JSON, a PHP notice is being ' +
    'printed before the response.\n\nSecond, disable your caching plugin for admin-ajax.php ' +
    'and try again.\n\n---\n\nIf neither turns anything up, paste the raw response here.',
  );
  assert.equal(r.ok, true, r.issues.join('; '));
});

/* ---- em dashes ----
   Measured on cardinal 2026-10-17: 13 of 38 stored drafts carry an em dash, three of the six that
   were published among them, and the 16:54 UTC draft went through this linter with no issue. */

const EM = String.fromCharCode(0x2014);
const EN = String.fromCharCode(0x2013);
const EM_DASH_DRAFT = "I'd check whether the `@ayme`-annotated actions and the in-page inspector are stripped " +
  `from production builds${EM}and what they add to bundle size and runtime when they aren't${EM}before ` +
  'putting this in front of a client.';

test('an em dash in a reply is a lint issue', () => {
  const r = lintDraft(EM_DASH_DRAFT);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => /em dash/i.test(i)), r.issues.join('; '));
});

test('a spaced en dash used as a dash is the same tell', () => {
  const r = lintDraft(`${GOOD} It usually is ${EN} the drop-in is the first suspect.`);
  assert.ok(r.issues.some((i) => /em dash/i.test(i)), r.issues.join('; '));
});

test('hyphens and an en dash in a range are not dashes between clauses', () => {
  const r = lintDraft(`${GOOD} It happens on PHP 8.1${EN}8.3 with a well-known drop-in, pages 2-4 of the log.`);
  assert.equal(r.ok, true, r.issues.join('; '));
});

test('an em dash inside code is quoted text, not the reply\'s own punctuation', () => {
  const fenced = lintDraft(`${GOOD}\n\n\`\`\`\nError ${EM} cache unavailable\n\`\`\`\n`);
  assert.equal(fenced.ok, true, fenced.issues.join('; '));
  const inline = lintDraft(`${GOOD} The log line reads \`Error ${EM} cache unavailable\`.`);
  assert.equal(inline.ok, true, inline.issues.join('; '));
});

test('both drafting prompts tell the model not to use em dashes', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { join } = await import('node:path');
  const src = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'src', 'prompts.ts'), 'utf8');
  const rule = /No em dashes/g;
  assert.equal(src.match(rule)?.length ?? 0, 2, 'draftPrompt and warmupPrompt each carry the rule');
});

test('the sanctioned AI line is honest for an unattended post: no claim of human review', () => {
  assert.ok(!/reviewed by a person/i.test(config.aiDisclosureLine), config.aiDisclosureLine);
  assert.ok(/drafted with AI/i.test(config.aiDisclosureLine), config.aiDisclosureLine);
  const r = lintDraft(withAiDisclosure(GOOD));
  assert.equal(r.ok, true, r.issues.join('; '));
  assert.equal(r.mentionsBrand, false);
});

test('withAiDisclosure is idempotent: appending twice leaves one label', () => {
  const once = withAiDisclosure(GOOD);
  const twice = withAiDisclosure(once);
  assert.equal(once, twice);
  assert.equal(twice.split(config.aiDisclosureLine).length - 1, 1);
});
