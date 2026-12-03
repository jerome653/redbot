/**
 * `redbot reply [draftId] [--quick]`
 *
 * The only path to Reddit. Shows a pending draft, asks a human to approve, edit or reject it,
 * and — only on approval, and only if no HARD gate in src/gates.ts refuses — publishes it.
 *
 * "Hard" is doing real work in that sentence. Until 2026-08-03 every gate refused, and the
 * measured result was 0 comments published in the product's lifetime while Argus returned REJECT
 * 19 times out of 19. The checks all still run and every finding is still computed and recorded;
 * what changed is that all but `identity` are now ADVISORY — printed in full immediately above
 * the prompt, and overruled by the person who types the approval. See HARD_GATES.
 *
 * Order of operations, and why:
 *
 *   1. attach, open the thread, establish identity, probe live state
 *   2. run the gates BEFORE asking anyone — a hard refusal must not reach the prompt, and an
 *      advisory is worth nothing unless it arrives before the decision rather than after
 *   3. read the thread properly (Part A: comments are read before replying, not after)
 *   4. show the draft, the craft warnings, and the checklist a machine cannot decide
 *   5. approve / edit / reject — 'r' is the safe answer (DEFECT-08)
 *   6. re-probe the page and re-run every gate against fresh state, because the thread may
 *      have been locked, answered, or replied-to during the review
 *   7. publish, and log the attempt before the network call and the result after
 *
 * An attempt with no result means the outcome is unknown: go look by hand, never re-run.
 */
import { loadDrafts, saveDraft, loadThreads, loadAssessments, loadHistory } from '../store.js';
import { attach, isBrowserUp, whoAmI, isBlocked, isRateLimited, NoBrowserError } from '../browser.js';
import { probeThreadState } from '../reddit/thread-state.js';
import { appendInteraction, INTERACTION_SCHEMA_VERSION } from '../interactions.js';
import { currentAgeHours } from '../select.js';
import { autoBackup } from '../backup.js';
import { publishComment, type PublishResult } from '../reddit/post.js';
import { recordConfirmation } from '../confirm.js';
import { replyToComment } from '../reddit/actions.js';
import { parseReplyBackDraftId, replyContext } from '../reply-back.js';
import { loadInteractions } from '../interactions.js';
import { observeUrl } from './observe.js';
import { lintDraft, ensureDisclosure, withAiDisclosure } from '../disclosure.js';
import { evaluateGates } from '../gates.js';
import { unattendedPublishDecision, certificationOnlyRefusal, publishBar, type UnattendedInput } from '../autopublish.js';
import { latestCertification } from '../db/certifications.js';
import { isWarmupDraftId } from '../warming.js';
import { getPool } from '../db.js';
import { policy } from '../policy.js';
import { flooredSubsFromRemovals } from '../removal-floor.js';
import { removalPermalinksSince } from '../db/summary.js';
import { publishOkColumns } from '../outcomes.js';
import { health } from '../health.js';
import { viewThread } from '../behavior.js';
import { makeRng, sessionSeed } from '../rand.js';
import { ask, choose, takeConsoleApproval } from '../ask.js';
import {
  recordReview, retentionRatio, REJECT_REASONS, EDIT_REASONS, APPROVE_REASONS, approvalReason,
  type Decision
} from '../review.js';
import { record, say, setAccount } from '../log.js';
import { config, DATA, selectedAccount, loadAccounts } from '../config.js';
import { checkWindow } from '../window.js';
import { counters } from '../health.js';
import type { Draft } from '../types.js';
import { NOTHING_TO_DO, FAILED } from '../exit-codes.js';

/**
 * Capture a structured reason for a decision.
 *
 * A fixed code makes the dataset countable; the free-text note keeps the detail a code loses.
 * The codes are numbered rather than typed as words so the prompt is one keystroke — a review
 * step that is tedious stops being done, and a dataset with gaps in it is worse than none.
 */
async function askReason(
  decision: Decision,
  reasons: Record<string, string>
): Promise<{ code: string; note: string }> {
  const codes = Object.keys(reasons);
  say.info(`\n  Why ${decision}?`);
  codes.forEach((c, i) => say.info(`    ${i + 1}. ${c} — ${reasons[c]}`));

  const options = codes.map((_, i) => String(i + 1));
  // The safe answer is the last code ('other' where one exists): it records the decision
  // without asserting a reason nobody chose.
  const pickedIndex = Number(await choose('  Reason', options, options[options.length - 1]!)) - 1;
  const code = codes[pickedIndex] ?? codes[codes.length - 1]!;

  const note = await ask('  Note (optional, Enter to skip): ');
  return { code, note };
}

export async function reply(
  draftIdArg?: string,
  /**
   * `unattended` is what `redbot auto` passes. It does not loosen anything — it replaces the
   * approval PROMPT with the rule in src/autopublish.ts, which demands more than the prompt did.
   * Absent, every path below behaves exactly as it always has.
   */
  opts?: { quick?: boolean; unattended?: boolean }
): Promise<number> {
  say.head('redbot reply');

  const drafts = await loadDrafts();
  const pending = drafts.filter((d) => d.status === 'pending');

  const target: Draft | undefined = draftIdArg
    ? drafts.find((d) => d.id === draftIdArg)
    : pending[pending.length - 1];

  if (!target) {
    if (draftIdArg) {
      say.fail(`No draft with id ${draftIdArg}.`);
      return FAILED;
    }
    say.warn('No pending drafts.');
    say.step('Write one first:  redbot draft');
    return NOTHING_TO_DO;
  }
  /* Already decided is not a failure either — the work this asks for is already done. */
  if (target.status !== 'pending') {
    say.warn(`Draft ${target.id} is already "${target.status}".`);
    return NOTHING_TO_DO;
  }

  /* A warmup draft (`w_…`, src/commands/warmup.ts) is tagged on every publish.* row, so karma
     progress can be audited from history alone; its body feeds the REDDIT bar's warmup waiver. */
  const warmup = isWarmupDraftId(target.id);
  /**
   * A reply-back (src/reply-back.ts, `rb_…`) answers one reply under one of our comments. Its
   * rows carry `replyBack` + the parent ids — the contract `isReplyBackEntry` reads to stop the
   * same reply being answered twice — and it counts as a publish like any other `publish.ok`.
   */
  const back = parseReplyBackDraftId(target.id);
  const warmTag = warmup ? { warming: true } : {};
  const backTag = back ? { replyBack: true, parentDraftId: back.parentDraftId, parentThingId: back.parentThingId } : {};
  /* The reply's age and whether it is already answered, for gates.ts. `live` is the authors read
     beneath the reply on the page right before submitting (step 6). */
  const replyBackInput = async (live?: string[]) => back
    ? replyContext(back, {
        selfId: target.id, account: target.account ?? selectedAccount()?.handle ?? '',
        fleet: loadAccounts().map((a) => a.handle), drafts: await loadDrafts(),
        interactions: await loadInteractions(), history: await loadHistory(), liveAnswerers: live
      })
    : undefined;
  const warmupBody = warmup ? target.body : null;

  /**
   * UNATTENDED, before the page opens: what the certification alone decides. None of it needs the
   * page, so a draft it refuses is refused before the account opens the thread and dwells on it
   * (#33). It only ever refuses: the full decision below still runs on every unattended publish.
   * A person-driven run is never refused here, because they may still overrule a REJECT.
   */
  let latestCert: UnattendedInput['latestCert'] = null;
  if (opts?.unattended) {
    /* Read under the REDDIT bar and the ESCALATE warmup-REJECT path (certificationOnlyRefusal ->
       certRuleBar, src/autopublish.ts): both consume latestCert, so both must have it loaded or an
       eligible warmup REJECT is falsely refused "no certification row could be read" (issue #134).
       The CERTIFIED and ANY bars never reach certRuleBar, so the extra read is unused and cannot
       fail them; a read error is caught and warned, never a refusal. */
    const bar = publishBar();
    latestCert = bar === 'REDDIT' || bar === 'ESCALATE'
      ? await latestCertification(getPool(), target.id).catch((e: unknown) => {
          say.warn(`  certification row unreadable: ${e instanceof Error ? e.message : String(e)}`);
          return null;
        })
      : null;
    const early = certificationOnlyRefusal({
      enabled: process.env.REDBOT_AUTO_PUBLISH,
      certVerdict: target.certification?.verdict ?? null,
      certAt: target.certification?.at ?? null,
      latestCert,
      warmupBody
    });
    if ('refuse' in early) {
      say.fail(`  Not publishing unattended: ${early.refuse}`);
      /* Nothing has signed in for this draft yet, so the row names the draft's account (record()
         falls back to the last setAccount when the draft carries none). */
      await record('publish.refused', `unattended publish refused for ${target.id}: ${early.refuse}`, {
        draftId: target.id, why: early.refuse, stage: 'unattended', before: 'page', account: target.account ?? null, ...warmTag, ...backTag
      });
      return 1;
    }

    /* The account's health, before the page too. A removal recorded by this turn's observe (auto.ts
       observeStep) puts the account in Cooldown or Stop; the gates below refuse that after the page,
       but a braked account should not open and dwell on a thread it may not answer. Same verdict,
       asked earlier; the after-page check still runs. */
    const owner = target.account ?? selectedAccount()?.handle ?? null;
    const early2 = owner ? await health(owner) : null;
    if (early2 && !early2.mayPublish) {
      const why = `account health is ${early2.state}${early2.resumeAt ? ` until ${early2.resumeAt}` : ''} — ${early2.reasons[0] ?? 'blocked'}`;
      say.fail(`  Not publishing unattended: ${why}`);
      await record('publish.refused', `unattended publish refused for ${target.id}: ${why}`, {
        draftId: target.id, why, gate: 'health', stage: 'unattended', before: 'page', account: owner, ...warmTag, ...backTag
      });
      return 1;
    }
  }

  const thread = (await loadThreads()).find((t) => t.id === target.threadId);
  const assessment = (await loadAssessments()).find((a) => a.threadId === target.threadId);

  if (!(await isBrowserUp())) {
    say.fail(new NoBrowserError(config.browser.cdpEndpoint).message);
    return 1;
  }

  const rng = makeRng(sessionSeed());
  const s = await attach();

  try {
    /* ---------- 1. identity and live state ---------- */
    say.step('Opening the thread…');
    await s.page.goto(target.permalink, { waitUntil: 'domcontentloaded', timeout: 45_000 });

    if (await isRateLimited(s.page)) {
      /* The ONLY publish-stage 429. src/health.ts cools the account off on this and nothing else:
         a throttle HERE means Reddit is pushing back as the account goes to post, which is a real
         signal about the account. A throttle while collecting is a signal about the read rate. */
      await record('ratelimit', `429 while opening ${target.permalink}`, { permalink: target.permalink, stage: 'publish' });
      say.fail('Reddit is rate-limiting this browser right now. Stopping — nothing was posted.');
      return 1;
    }
    if (await isBlocked(s.page)) {
      await record('login.fail', `block page while opening ${target.permalink}`, { permalink: target.permalink });
      say.fail('Reddit served a block page. Stopping — nothing was posted.');
      return 1;
    }

    const identity = await whoAmI(s.page);
    setAccount(identity.username);
    say.step(`Account: ${identity.username ?? '(unknown)'} — ${identity.via}`);

    const state = await probeThreadState(s.page, identity.username);
    const verdict = await health(identity.username);
    say.step(`Health : ${verdict.state}${verdict.resumeAt ? ` (resumes ${verdict.resumeAt})` : ''}`);

    /**
     * The account we INTEND to act as (REDBOT_ACCOUNT), which is not the same fact as whoever
     * the browser happens to be signed in as. The identity gate compares the two — but it was
     * fed `identity.username` as the expected value, so it compared the browser against itself
     * and could never fire (evaluation, "wrong-account tautology"). config validated
     * REDBOT_ACCOUNT at load, so this does not throw here.
     */
    const intended = selectedAccount();
    const expectedAccount = intended?.handle ?? identity.username;

    /**
     * Quiet hours and the per-account daily ceiling, enforced on THIS path for the first time.
     * `checkWindow` previously had one caller — `auto` — so an interactive publish ignored both
     * (evaluation H7). Skipped when no account is selected (single-profile): there is no
     * configured window to enforce, and the global daily cap still runs via `health`.
     */
    const windowVerdict = intended
      ? checkWindow({
          account: intended,
          repliesToday: (await counters(intended.handle, new Date(), undefined, intended.timezone)).repliesToday
        })
      : null;
    if (windowVerdict) say.step(`Window : ${windowVerdict.detail}`);

    /* ---------- 2. gates, before anyone is asked ---------- */
    const pre = evaluateGates({
      draft: target,
      thread,
      assessment,
      identity,
      expectedAccount,
      window: windowVerdict,
      health: verdict,
      threadState: state,
      allDrafts: drafts,
      replyBack: await replyBackInput()
    });
    if (pre.skipped?.length) say.step(`Gates  : skipped as reply-back — ${pre.skipped.map((g) => g.gate).join(', ')}`);

    if (!pre.allow) {
      say.fail('Refusing to publish. Gates that failed:');
      for (const b of pre.blocks) say.fail(`  [${b.gate}] ${b.reason}`);
      await record('gate.block', `publish blocked for ${target.id}`, {
        draftId: target.id,
        gates: pre.blocks.map((b) => b.gate),
        blocks: pre.blocks
      });
      say.step('Nothing was posted and nothing was changed.');
      return 1;
    }

    /**
     * UNATTENDED: decide by rule, because there is nobody to ask.
     *
     * `choose()` blocks on a terminal that does not exist inside `redbot auto`, which is why the
     * loop never called this command at all. With `opts.unattended` the answer comes from
     * `unattendedPublishDecision` (src/autopublish.ts) instead — and that rule is STRICTER than
     * the person it replaces: CERTIFIED (not merely ESCALATE), no hard gate, and no advisory of
     * any kind. An advisory is only overrulable by someone who has read it, and reading is the
     * one thing a loop cannot do.
     *
     * The refusal is recorded with its reason, not just returned, because the whole value of an
     * unattended decision is being able to ask afterwards why it went the way it did.
     *
     * It runs here, before step 3, because every input is ready once the gates have run: a refusal
     * after the 60-360 s read is a read spent on a thread the account then never answers (#33).
     */
    let unattendedWhy: string | null = null;
    /* Kept for the second decision after the final re-gate (step 6). */
    let autoInput: UnattendedInput | null = null;
    if (opts?.unattended) {
      const flooredSubs = flooredSubsFromRemovals(
        await removalPermalinksSince(getPool(), new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()),
        policy.subRemovalFloorCount.value
      );
      autoInput = {
        enabled: process.env.REDBOT_AUTO_PUBLISH,
        certVerdict: target.certification?.verdict ?? null,
        gates: pre,
        /* Read by the REDDIT bar only; the row is the one read before the page opened. */
        certAt: target.certification?.at ?? null,
        latestCert,
        permalink: target.permalink,
        karma: verdict.counters.karma,
        flooredSubs,
        warmupBody
      };
      const auto = unattendedPublishDecision(autoInput);
      if (!auto.publish) {
        say.fail(`  Not publishing unattended: ${auto.why}`);
        await record('publish.refused', `unattended publish refused for ${target.id}: ${auto.why}`, {
          draftId: target.id, why: auto.why, stage: 'unattended', ...warmTag, ...backTag
        });
        return 1;
      }
      say.ok(`  Publishing unattended: ${auto.why}`);
      /* Kept for the approval reason below: `auto` is block-scoped here, and the branch that needs
         its `why` is outside this block. */
      unattendedWhy = auto.why;
      await record('publish.unattended', `unattended publish allowed for ${target.id}: ${auto.why}`, {
        draftId: target.id, why: auto.why, ...(pre.skipped ? { skipped: pre.skipped } : {}), ...warmTag, ...backTag
      });
    }

    /* ---------- 3. read the thread ---------- */
    if (thread && !opts?.quick) {
      say.step('Reading the thread and its comments before replying…');
      const view = await viewThread(s.page, thread, rng, { thorough: true });
      say.step(`  dwelt ${Math.round(view.dwellMs / 1000)}s over ${view.steps} scroll steps`
        + (view.truncated ? ' (cut short by the read budget)' : ''));
      /* `truncated` is recorded, not swallowed: a read the clock ended is a different fact about
         the account's behaviour than one that finished, and the metrics read these rows. */
      await record('session.view', `read ${thread.id} before replying`, {
        threadId: thread.id, dwellMs: view.dwellMs, steps: view.steps, thorough: true, seed: rng.seed,
        ...(view.truncated ? { truncated: true } : {})
      });
    } else if (opts?.quick) {
      say.warn('--quick: skipped the pre-reply read. Recorded, so the metrics do not overstate behaviour.');
      await record('session.view', `SKIPPED pre-reply read for ${target.threadId} (--quick)`, {
        threadId: target.threadId, skipped: true
      });
    }

    /* ---------- 4. show it ---------- */
    say.step(`Thread : ${target.title}`);
    say.step(`Link   : ${target.permalink}`);
    say.info('\n--- draft ---\n');
    say.info(target.body);
    say.info('\n-------------\n');

    const m = pre.quality.metrics;
    say.step(
      `Craft  : ${m.words} words · ${m.sentences} sentences · specificity ${m.specificityHits} ` +
      `(${m.technicalHits} technical) · ${m.hedges} hedge(s)`
    );
    for (const w of pre.warnings) say.warn(w);

    /**
     * What the gates would have refused, put in front of the person who decides.
     *
     * These used to end the run before anyone was asked. They are now the operator's call, which
     * only works if they are impossible to miss — an advisory that scrolls past unread is a gate
     * that was removed, not a gate that was delegated. So they are printed as failures, counted,
     * and named by gate, immediately above the prompt rather than up with the craft notes.
     */
    if (pre.advisories.length) {
      say.warn(`\n  ${pre.advisories.length} gate(s) would have refused this. You can overrule them:`);
      for (const b of pre.advisories) say.fail(`    [${b.gate}] ${b.reason}`);
      say.warn('  Publishing anyway is a decision, and it is recorded as one.');
    }

    if (target.contribution) {
      say.info('\n  The case this draft makes for itself:');
      say.info(`    why this thread : ${target.contribution.whyThread}`);
      say.info(`    what is new     : ${target.contribution.whatNew}`);
      say.info(`    why not silent  : ${target.contribution.whyNotSilent}`);
    }

    say.info('\n  The machine cannot decide these — you can:');
    for (const q of pre.quality.humanChecklist) say.info(`    - ${q}`);
    say.info('');

    /* ---------- 5. the human ---------- */
    const bodyBefore = target.body;
    const snapshot = {
      draftId: target.id,
      threadId: target.threadId,
      permalink: target.permalink,
      operator: identity.username,
      quality: pre.quality.metrics,
      /* `overruled` is the durable record of what a person chose to publish over. Without it the
         history would show an approval and no trace of what the gates had found, which is the
         shape that makes a later review unable to tell a considered override from an oversight. */
      gates: {
        allowed: pre.allow,
        blocked: pre.blocks.map((b) => b.gate),
        overruled: pre.advisories.map((b) => b.gate)
      },
      ...(target.contribution ? { contribution: target.contribution } : {})
    };

    /**
     * The review clock. Everything the operator reads is already on screen; the next thing
     * that happens is them deciding.
     *
     * Priority 2 asks for time-to-review and nothing recorded it. Both readings are taken
     * because they answer different questions: `reviewSeconds` is how long the judgement took,
     * `totalSeconds` is how long the whole task took including typing an edit. A 20-second
     * judgement followed by a four-minute rewrite is a very different signal from a
     * four-minute judgement.
     */
    const shownAt = Date.now();
    const secondsSince = (from: number): number => Math.round((Date.now() - from) / 1000);

    /**
     * A person may have already decided, in the console. That token names this draft, is
     * minutes old at most, and is consumed on read — see takeConsoleApproval. If there is
     * no valid one, nothing changes and the interactive prompt runs exactly as before.
     */
    const preApproved = takeConsoleApproval(DATA, target.id);

    /**
     * A console approval does not carry permission for advisories nobody showed anyone.
     *
     * The interactive path prints every advisory immediately above the prompt, so approving there
     * IS an informed override. A console SEND skips that prompt entirely — and most advisories
     * (`duplicate`, `locked`, `archived`, `warming:*`, `window`, `health`) are live-page facts
     * that do not exist until this command has probed the thread, so the console could not have
     * displayed them at the moment SEND was typed.
     *
     * While every gate refused, this was unreachable: a console SEND could never arrive at a
     * publish the gates objected to. Making them advisory opened it, so it closes here rather
     * than in the console — this is the process that knows what the gates actually found.
     *
     * REFUSES rather than prompts, because there is no terminal to prompt on: the token exists
     * precisely because the person is in the browser. The findings go to the run log they are
     * already watching, and a second SEND carries `overrule` to say they have read them.
     */
    if (preApproved && pre.advisories.length) {
      const acked = new Set(preApproved.overrule ?? []);
      const unseen = pre.advisories.filter((b) => !acked.has(b.gate));
      if (unseen.length) {
        say.fail('Approved in the console, but these were found only after that approval:');
        for (const b of unseen) say.fail(`  [${b.gate}] ${b.reason}`);
        say.step('Nothing was posted. Send again to publish over them, now that they are on screen.');
        /**
         * The same list again, in a form the console can read.
         *
         * "Send again" was an instruction the console could not follow: it re-posted the identical
         * body, `unseen` was non-empty again, and every send refused forever — the button looked
         * dead because the handshake had no second half. The console needs the gate NAMES to put
         * in `overrule`, and parsing them back out of the prose above would break the first time
         * someone reworded a message. So they are printed once more behind a fixed marker.
         *
         * Names only. The reasons are above, on screen, where the person reads them — this line
         * exists to be acknowledged, not to inform.
         */
        say.info(`::gates ${unseen.map((b) => b.gate).join(',')}`);
        await record('gate.block', `console approval lacked acknowledgement for ${target.id}`, {
          draftId: target.id,
          gates: unseen.map((b) => b.gate),
          blocks: unseen,
          stage: 'console-advisory'
        });
        return 1;
      }
    }

    if (preApproved) {
      say.ok('  Approved in the console — publishing without asking again.');
      if (preApproved.note) say.step(`  Reason given: ${preApproved.note}`);
    }

    // 'r' is the safe answer: an unclear response must never resolve to publishing.
    const decision = opts?.unattended ? 'a'
      : preApproved ? 'a'
      : await choose('  Publish this reply?', ['a', 'e', 'r'], 'r');
    const reviewSeconds = secondsSince(shownAt);

    if (decision === 'r') {
      target.status = 'rejected';
      target.decidedAt = new Date().toISOString();
      await saveDraft(target);

      const { code, note } = await askReason('rejected', REJECT_REASONS);
      await recordReview({
        ...snapshot, decision: 'rejected', reasonCode: code, note,
        reviewSeconds, totalSeconds: secondsSince(shownAt)
      });

      say.ok('Rejected. Nothing was posted, and the reason is on the record.');
      await record('reject', `rejected draft ${target.id}`, { draftId: target.id, reasonCode: code });
      await record('review', `review recorded for ${target.id}`, { draftId: target.id, decision: 'rejected', reasonCode: code });
      return 0;
    }

    if (decision === 'e') {
      say.step('Paste the edited reply. Finish with a single line containing only: END');
      const lines: string[] = [];
      for (;;) {
        const line = await ask('');
        if (line.trim() === 'END') break;
        lines.push(line);
      }
      const edited = ensureDisclosure(lines.join('\n').trim());
      if (!edited) {
        say.fail('Empty edit. Aborting, nothing posted.');
        return 1;
      }
      target.body = edited;
      const relint = lintDraft(edited);
      target.lintIssues = relint.issues;
      target.hasDisclosure = relint.hasDisclosure;
      await saveDraft(target);
      say.ok('Draft updated.');

      const { code, note } = await askReason('edited', EDIT_REASONS);
      await recordReview({
        ...snapshot,
        decision: 'edited',
        reasonCode: code,
        note,
        reviewSeconds,
        totalSeconds: secondsSince(shownAt),
        edit: {
          charsBefore: bodyBefore.length,
          charsAfter: edited.length,
          retained: Number(retentionRatio(bodyBefore, edited).toFixed(3)),
          // `target.body` has already been overwritten above. These two are the only surviving
          // record of what the model actually generated versus what a person was willing to post.
          before: bodyBefore,
          after: edited
        }
      });
      await record('review', `review recorded for ${target.id}`, { draftId: target.id, decision: 'edited', reasonCode: code });
    } else {
      /**
       * Approval reason. `askReason` calls `choose`/`ask`, and src/ask.ts:124 THROWS
       * NoTerminalError when stdin is not a TTY — so on a non-interactive path this is not a
       * question, it is an exception, raised AFTER the publish is approved and recorded and BEFORE
       * publishComment is reached.
       *
       * That happened here twice. The console path was evaluation H1, described above this line in
       * its own words: "the whole publish died after the single-use token had already been consumed,
       * and nothing was ever posted" — and it was fixed by exempting `preApproved` only.
       * `opts.unattended` was never added, so the loop kept hitting the identical throw.
       *
       * MEASURED 2026-09-28 06:19, draft d_7d762fa0f2b4_muksfd2v: the run printed "Publishing
       * unattended: certification REJECT clears the ANY bar, no hard block, no other advisory",
       * wrote the publish.unattended row, then threw inside askReason('approved', ...). Across 708
       * history rows this install held 0 publish.attempt and 0 publish.ok — publishComment had
       * never been reached once, and this was the line standing in front of it.
       *
       * The decision now lives in src/review.ts approvalReason(), where the cases are enumerable
       * without a browser, so a third non-interactive caller cannot be added without answering it.
       */
      const chosen = approvalReason({ unattended: opts?.unattended, unattendedWhy, preApproved });
      const { code, note } = chosen === 'prompt'
        ? await askReason('approved', APPROVE_REASONS)
        : chosen;
      await recordReview({
        ...snapshot, decision: 'approved', reasonCode: code, note,
        reviewSeconds, totalSeconds: secondsSince(shownAt)
      });
      await record('review', `review recorded for ${target.id}`, { draftId: target.id, decision: 'approved', reasonCode: code });
    }

    /* ---------- 6. re-probe and re-gate against fresh state ---------- */
    say.step('Re-checking the thread before submitting…');
    await s.page.goto(target.permalink, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const identity2 = await whoAmI(s.page);
    const state2 = await probeThreadState(s.page, identity2.username);
    const verdict2 = await health(identity2.username);
    /* Reply-back: who has answered that reply, read off the live page now. Anyone from the fleet
       there refuses (gates.ts `duplicate`), whatever the observe record said an hour ago. */
    const live = back
      ? await s.page.evaluate((id: string) => Array.from(document.querySelectorAll('shreddit-comment'))
          .filter((n) => (n.getAttribute('parentid') ?? n.getAttribute('parent-id')) === id)
          .map((n) => n.getAttribute('author') ?? '').filter(Boolean), back.parentThingId).catch(() => [] as string[])
      : undefined;

    const final = evaluateGates({
      draft: target,
      thread,
      assessment,
      identity: identity2,
      expectedAccount,
      window: windowVerdict,
      health: verdict2,
      threadState: state2,
      allDrafts: await loadDrafts(),
      replyBack: await replyBackInput(live)
    });

    if (!final.allow) {
      say.fail('State changed during review — refusing to publish:');
      for (const b of final.blocks) say.fail(`  [${b.gate}] ${b.reason}`);
      await record('gate.block', `publish blocked at final check for ${target.id}`, {
        draftId: target.id,
        gates: final.blocks.map((b) => b.gate),
        blocks: final.blocks,
        stage: 'final'
      });
      return 1;
    }

    /**
     * Unattended: the rule again, against the FINAL gates and the karma just re-read. `!final.allow`
     * only sees HARD gates, so an advisory that appeared during the read (the thread locked, our own
     * comment already there) would otherwise not stop a post nobody is watching.
     */
    if (autoInput) {
      const again = unattendedPublishDecision({ ...autoInput, gates: final, karma: verdict2.counters.karma });
      if (!again.publish) {
        say.fail(`  Not publishing unattended — at the final check: ${again.why}`);
        await record('publish.refused', `unattended publish refused at final check for ${target.id}: ${again.why}`, {
          draftId: target.id, why: again.why, stage: 'final', ...warmTag, ...backTag
        });
        return 1;
      }
    }

    /**
     * Unattended posts carry the sanctioned AI-provenance label. There is no person reviewing
     * an `redbot auto` reply before it goes out, so the FTC 16 CFR 255 provenance is attached
     * here rather than hoped for. The line is exempt from the assistant-voice lint and excluded
     * from the length rule (src/disclosure.ts), and `withAiDisclosure` is idempotent, so a body
     * that already carries it is left unchanged. Attended paths (a person types SEND) are not
     * touched: a human who wants the label adds it during the edit step.
     */
    if (autoInput) {
      const labelled = withAiDisclosure(target.body);
      if (labelled !== target.body) {
        target.body = labelled;
        await saveDraft(target);
      }
    }

    /* ---------- 7. publish ---------- */
    target.status = 'approved';
    target.decidedAt = new Date().toISOString();
    await saveDraft(target);
    await record('approve', `approved draft ${target.id}`, { draftId: target.id });

    say.step('Publishing…');
    await record('publish.attempt', `submitting to ${target.permalink}`, {
      draftId: target.id, permalink: target.permalink, body: target.body, ...warmTag, ...backTag
    });

    /* A reply-back is written in the reply's OWN composer (reddit/actions.ts replyToComment). An
       unconfirmed submit is reported as a failure with an unknown outcome — the attempt row above
       already stops it being answered again, so nothing retries it. */
    const publishStartedAt = Date.now();
    const result: PublishResult = back
      ? await replyToComment(s.page, (() => {
          /* OUR comment's own page: it renders the reply beneath it even when the thread is long. */
          const parent = drafts.find((d) => d.id === back.parentDraftId);
          return parent ? observeUrl(parent) : target.permalink;
        })(), back.parentThingId, target.body).then((r) =>
          r.ok && r.confirmed
            ? { ok: true, url: r.url }
            : r.ok
              ? {
                ok: false, cause: 'unconfirmed', outcome: 'unresolved', permalink: target.permalink,
                /* WITHOUT THIS THE ROW IS NEVER WRITTEN. `writeConfirmation` returns early on a
                   result with no `evidence`, so the unresolved landing — the case worth studying —
                   was the one case that recorded nothing. `same-page` because a reply-back is read
                   off the page the submit touched and nothing stronger was done. */
                evidence: {
                  confirmed: false, source: 'same-page' as const,
                  observed: 'the reply was submitted under our comment and was not on that page afterwards'
                },
                error: 'submitted under the reply and not found there afterwards — the outcome is UNRESOLVED, ' +
                  'not failed. Check the thread by hand; redbot will NOT re-submit it.'
              }
              /* The cause the reply path measured, when it measured one (src/reddit/actions.ts);
                 `undetermined` only when it genuinely could not name one. */
              : { ok: false, cause: r.cause ?? 'undetermined', outcome: 'failed', permalink: target.permalink, error: r.error })
      : await publishComment(s.page, target.permalink, target.body);

    /**
     * The landing goes in the `confirmations` table — the project's existing answer to "did the
     * effect survive an independent read?" — rather than into a second record that would then
     * have to be reconciled with it. The source is the publish path's own measurement:
     * `reloaded` when it took a fresh navigation to see the comment, `same-page` when it did
     * not, and same-page is deliberately not dressed up as more than it is (src/confirm.ts).
     * A NEGATIVE confirmation is written too: an unresolved landing is the case worth studying.
     */
    const writeConfirmation = async (): Promise<void> => {
      if (!result.evidence) return;
      try {
        await recordConfirmation({
          ts: new Date().toISOString(),
          action: 'publish:comment',
          account: identity.username ?? target.account ?? '',
          confirmed: result.evidence.confirmed,
          source: result.evidence.source,
          observed: result.evidence.observed,
          ...(result.commentPermalink ? { permalink: result.commentPermalink } : {}),
          ...(result.permalink && !result.commentPermalink ? { permalink: result.permalink } : {}),
          visibility: 'unknown',
          ms: Date.now() - publishStartedAt
        });
      } catch (e) {
        say.warn(`confirmation row not written: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    if (result.ok) {
      target.status = 'published';
      if (result.url) target.publishedUrl = result.url;
      if (result.commentPermalink) target.commentPermalink = result.commentPermalink;
      if (result.commentId) target.commentId = result.commentId;
      await saveDraft(target);
      say.ok(`Published. ${result.commentPermalink ?? result.url ?? ''}`);
      if (!result.commentPermalink) {
        say.warn('Reddit did not expose a comment permalink on the node — checkpoints will match on text instead.');
      }
      await record('publish.ok', `published ${target.id}`, {
        draftId: target.id, url: result.url, commentPermalink: result.commentPermalink, commentId: result.commentId, ...warmTag, ...backTag,
        ...publishOkColumns(target.permalink, result)
      });
      await writeConfirmation();

      /**
       * The publish row of the immutable interaction record.
       *
       * `state2` was probed immediately before the submit click, so its score and comment count
       * are thread-state-at-publish — unrecoverable the moment the reply lands and the counts
       * move. Written AFTER the publish succeeded and wrapped, because a logging failure must
       * never turn a published reply into a reported failure.
       */
      try {
        await appendInteraction({
          schemaVersion: INTERACTION_SCHEMA_VERSION,
          ts: new Date().toISOString(),
          kind: 'publish',
          draftId: target.id,
          threadId: target.threadId,
          permalink: target.permalink,
          commentPermalink: result.commentPermalink ?? null,
          commentId: result.commentId ?? null,
          account: identity.username,
          checkpoint: null,
          elapsedMinutes: 0,
          vector: 'publish',
          thread: {
            locked: state2.locked,
            archived: state2.archived,
            postScore: state2.postScore,
            commentCount: state2.commentCount,
            ageHours: thread ? currentAgeHours(thread) : null
          },
          self: null,          // our comment has not been re-read yet; the immediate checkpoint does that
          replies: [],
          note: 'thread state as probed immediately before the submit click'
        });
      } catch (e) {
        say.warn(`interaction record not written: ${e instanceof Error ? e.message : String(e)}`);
      }

      /**
       * EB-28 / D-04. A published reply is the least recreatable evidence this project will
       * ever hold — it exists once, on Reddit, and the local record of it exists in one
       * directory. Snapshot immediately. Never fatal.
       */
      const backup = autoBackup();
      if (!backup.ok) say.warn(`evidence backup skipped — ${backup.detail}`);
      say.step('Next: `redbot observe` now, then at 1h, 24h and 7d.');
      return 0;
    }

    /**
     * Two different events, reported as two different things.
     *
     * `unresolved` means the submit happened and the landing could not be established — the
     * comment may be on Reddit. The kind stays `publish.fail` so the console, stall-watch and
     * every caller that counts those rows keep working; what the row now carries is the measured
     * cause, which of the two events it was, and the thread to go and look at.
     */
    target.status = 'failed';
    await saveDraft(target);
    const unresolved = result.outcome === 'unresolved';
    if (unresolved) {
      say.fail(`Publish UNRESOLVED: ${result.error}`);
      say.warn('Do NOT send this draft again before looking — it may already be on Reddit.');
    } else {
      say.fail(`Publish failed [${result.cause ?? 'undetermined'}]: ${result.error}`);
      say.warn('Nothing was submitted. Fix the cause named above and send again.');
    }
    await writeConfirmation();
    await record('publish.fail', `${unresolved ? 'unresolved' : 'failed'} ${target.id}: ${result.error}`, {
      draftId: target.id,
      error: result.error,
      cause: result.cause ?? 'undetermined',
      outcome: result.outcome ?? 'failed',
      permalink: result.permalink ?? target.permalink,
      ...warmTag, ...backTag
    });
    return 1;
  } finally {
    await s.close();
  }
}
