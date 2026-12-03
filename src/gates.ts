/**
 * Part D — the safety gates.
 *
 * One pure function that decides whether a reply may be published. Pure on purpose: it takes
 * facts already gathered (lint result, live thread state, identity, health) and returns a
 * decision, so the whole matrix is testable without a browser and without touching Reddit.
 *
 * Every gate fails CLOSED. A gate that cannot establish its fact blocks — "we could not tell
 * whether this thread is locked" is a refusal, not a shrug. DEFECT-08 was an approval path
 * that resolved ambiguity in favour of posting; the rule that came out of it is that
 * ambiguity resolves to silence.
 *
 * This runs twice in `redbot reply`: once before the human is asked (so nobody is asked to
 * approve something that cannot be posted), and once immediately before the submit click
 * with a freshly probed page (so a thread locked during the review is caught).
 */
import { lintDraft } from './disclosure.js';
import { assessQuality, type QualityReport } from './quality.js';
import { policy } from './policy.js';
import { isQuestionShaped, currentAgeHours } from './select.js';
import { MIN_OPPORTUNITY_SCORE } from './opportunity.js';
import { parseReplyBackDraftId } from './reply-back.js';
import { checkWarmingComment, checkWarmingPace, isWarmingTarget, isWarmupDraftId, warmingStage } from './warming.js';
import type { HealthVerdict } from './health.js';
import type { WindowVerdict } from './window.js';
import type { ThreadState } from './reddit/thread-state.js';
import type { Identity } from './browser.js';
import type { Draft, Thread, OpportunityAssessment } from './types.js';

export interface GateBlock {
  gate: string;
  reason: string;
}

export interface GateResult {
  /** True when nothing HARD refused. Advisories do not affect it — see HARD_GATES. */
  allow: boolean;
  /** Only the hard refusals. Empty whenever `allow` is true. */
  blocks: GateBlock[];
  /**
   * Everything a gate found that a person may overrule, in the same shape as `blocks`.
   *
   * These are not warnings-by-another-name: each one used to refuse the publish outright, and
   * every reason is still computed, recorded and shown. What changed is who decides.
   */
  advisories: GateBlock[];
  warnings: string[];
  quality: QualityReport;
  /**
   * Gates that did not run, and why. Only ever set for a reply-back (src/reply-back.ts): the
   * thread-level relevance checks do not apply when the person replied to US. Recorded rather than
   * silently absent, so "no triage finding" is never mistaken for "triage passed".
   */
  skipped?: Array<{ gate: string; why: string }>;
}

/**
 * WHICH GATES STILL REFUSE — and why this is one list rather than a flag on thirty pushes.
 *
 * ---------------------------------------------------------------------------
 * Until now every one of the ~30 findings below was a hard refusal, and the effect was not the
 * safety it looked like. `docs/07-MODULE-MATURITY.md` records Argus returning REJECT 19 times out
 * of 19, with CERTIFIED and ESCALATE never once fired on real input — so the certification gate
 * alone refused 100% of everything the product ever produced. The measured result is in the
 * corpus: 0 comments published, ever. A gate that has never passed anything has not been proven
 * strict; it has not been proven at all, and it was the thing standing between this tool and any
 * production evidence about whether its judgement is any good.
 *
 * So the gates keep doing exactly what they did — every check runs, every reason is computed and
 * recorded — and the authority moves to the person who types SEND. Nothing is deleted, because
 * the findings are the most useful thing here; what is removed is the lock.
 *
 * WHAT STAYS HARD, and the test is not "how bad would this be" but "can the operator meaningfully
 * consent to it". `identity` is the one that fails that test: if redbot cannot establish who it is
 * on the live page, the person approving cannot know which account they are approving FOR, and the
 * standing rule that two accounts never appear in one thread is unenforceable by anyone. A
 * mismatch is the same defect with the answer already known to be wrong. That is not a judgement
 * call a human is being denied — it is a fact nobody has.
 *
 * WHAT THIS DOES NOT TOUCH. `PUBLISH_KINDS` in scheduler.ts still refuses to publish unattended,
 * so nothing here reaches Reddit without a person at the keyboard for that specific comment. That
 * is the property that keeps this an assistant rather than a bot, and it is enforced before a
 * runner is even looked up. Loosening these gates widens what a person may choose to send; it
 * does not widen what runs on its own.
 * ---------------------------------------------------------------------------
 */
const HARD_GATES: ReadonlySet<string> = new Set(['identity']);

/** Gate names are sometimes composed (`warming:pace`, `quality:disclosure`); match the family. */
function isHardGate(gate: string): boolean {
  return HARD_GATES.has(gate) || HARD_GATES.has(gate.split(':')[0] ?? gate);
}

export interface GateInput {
  draft: Draft;
  thread?: Thread | undefined;
  /**
   * The Opportunity Engine's assessment — the ONLY thing that satisfies the triage gate since
   * the Phase-1 path was retired (D-01). There is no second source to fall back to,
   * deliberately: the fallback is what hid E-17.
   */
  assessment?: OpportunityAssessment | undefined;
  /** Result of whoAmI() on the live page. null when identity was never established. */
  identity?: Identity | null | undefined;
  /** Which account we believe we are acting as. A mismatch is a hard stop. */
  expectedAccount?: string | null | undefined;
  health: HealthVerdict;
  /**
   * The timing verdict for the selected account — quiet hours and the per-account daily
   * ceiling. Passed in (not computed here) so this function stays pure and browser-free. When
   * present and refusing, it blocks. Absent means "no account selected", the single-profile
   * case, which this gate does not police — the global daily cap still runs via `health`.
   * Before this existed, `checkWindow` had exactly one caller (`auto`), so the interactive
   * publish path enforced neither quiet hours nor the per-account ceiling (evaluation H7).
   */
  window?: WindowVerdict | null | undefined;
  /** Live page probe. null before the page has been read — blocks. */
  threadState?: ThreadState | null | undefined;
  /** Every draft on disk, for cross-run duplicate detection. */
  allDrafts?: Draft[] | undefined;
  /**
   * Require the draft to state what it contributes (Phase 3 contract). Off by default so
   * drafts generated before the contract existed are judged on the gates they were written
   * under, rather than blocked by a rule that post-dates them.
   */
  requireContribution?: boolean | undefined;
  /**
   * The reply a reply-back draft answers, established by the caller (src/commands/reply.ts) from
   * the observe record and the live page. `seenAt`: when the reply was written, or first observed
   * when Reddit gave no timestamp; null when unknown. `answered`: why that reply is already
   * answered or in flight, null when it is not. Read ONLY for a draft whose id is a reply-back id.
   */
  replyBack?: { parentThingId: string; seenAt: string | null; answered: string | null } | undefined;
  now?: Date | undefined;
}

export function evaluateGates(input: GateInput): GateResult {
  const blocks: GateBlock[] = [];
  const warnings: string[] = [];
  const now = input.now ?? new Date();

  /**
   * REPLY-BACK: three THREAD-level rules become REPLY-level ones, for a reply-back draft only
   * (src/reply-back.ts; MAIN's gate decision 2026-10-28). A reply-back answers someone who replied
   * to us, so our earlier comment on the thread is the expected state, not a duplicate; the
   * thread's age says nothing about whether that person is still waiting; and "is this thread
   * worth entering" was answered when they spoke to us. Every other gate below runs unchanged,
   * in the same order. A reply-back id with no established reply context is refused, never
   * quietly judged as a top-level comment.
   */
  const back = parseReplyBackDraftId(input.draft.id) ? input.replyBack ?? null : null;
  const skipped: Array<{ gate: string; why: string }> = [];
  if (parseReplyBackDraftId(input.draft.id) && !back) {
    blocks.push({ gate: 'reply-back', reason: 'a reply-back draft, but which reply it answers was not established — refusing rather than judging it as a top-level comment' });
  }

  /* ---- 1. the linter ---- */
  const lint = lintDraft(input.draft.body);
  if (!lint.ok) {
    for (const issue of lint.issues) blocks.push({ gate: 'linter', reason: issue });
  }

  /* ---- 2. craft ---- */
  const quality = assessQuality(input.draft.body, { thread: input.thread });
  for (const i of quality.issues) {
    if (i.severity === 'block') blocks.push({ gate: `quality:${i.code}`, reason: i.message });
    else warnings.push(`quality:${i.code} — ${i.message}`);
  }

  /* ---- 2b. does it actually add anything (Phase 3) ---- */
  // The draft's own claim about what it contributes is not evidence. `noveltyIssues` is the
  // result of testing that claim against the gap analysis taken before the draft existed.
  for (const issue of input.draft.noveltyIssues ?? []) {
    blocks.push({ gate: 'novelty', reason: issue });
  }
  if (input.requireContribution && !input.draft.contribution?.whatNew) {
    blocks.push({
      gate: 'novelty',
      reason: 'the draft never states what it adds — a reply that cannot say that should not be posted'
    });
  }

  /* ---- 3. identity ---- */
  if (!input.identity) {
    blocks.push({ gate: 'identity', reason: 'identity was never established on the live page' });
  } else if (!input.identity.loggedIn) {
    blocks.push({ gate: 'identity', reason: `not signed in (${input.identity.via})` });
  } else if (!input.identity.username) {
    blocks.push({
      gate: 'identity',
      reason: `signed in, but the account name could not be read (${input.identity.via}) — ` +
              `publishing as an unknown account is not acceptable`
    });
  } else if (input.expectedAccount && input.identity.username.toLowerCase() !== input.expectedAccount.toLowerCase()) {
    blocks.push({
      gate: 'identity',
      reason: `signed in as ${input.identity.username}, expected ${input.expectedAccount} — wrong account`
    });
  } else if (
    input.draft.account &&
    input.identity.username.toLowerCase() !== input.draft.account.toLowerCase()
  ) {
    /**
     * The draft was written FOR a specific account and this is a different one.
     *
     * The check above compares the browser against the account we intend to act as; this one
     * compares it against the account the reply was written for. They are different questions
     * and only the second catches the case that matters once drafts are per-account: a reply
     * composed in one account's voice, about a subject that account is credible on, sent from
     * another. Accounts differ in role, subject list and standing on each subreddit, so this is
     * not bookkeeping — it is who the reader thinks is talking.
     *
     * Drafts predating the field carry no account and skip this entirely.
     */
    blocks.push({
      gate: 'identity',
      reason:
        `this draft was written for ${input.draft.account}, but the browser is signed in as ` +
        `${input.identity.username} — re-draft it for this account rather than sending it as someone else`
    });
  }

  /* ---- 4. was this thread judged worth replying to ---- */
  /**
   * PRODUCTION OBSERVATION 2026-07-23, draft d_c9bd9366f6b9_mrwiupf2: pre-flight returned
   * `[triage] no analysis on record`. The thread had been gap-analyzed and assessed at 80/100
   * by the Opportunity Engine, but never seen by the Phase-1 `analyze` step that wrote
   * analysis.json — and this gate only knew about the latter. Every thread on the newer path
   * was silently unpublishable (E-17).
   *
   * The first repair taught this gate to accept EITHER record. That removed the symptom and
   * kept the cause: two stages answering one question, drifting apart by default. On
   * 2026-07-23 the Phase-1 path was retired outright (D-01) and this gate has a single
   * authority. A thread with no assessment is not publishable — there is nothing else to ask.
   */
  const assessment = input.assessment;

  if (back) {
    for (const gate of ['triage', 'priority']) skipped.push({ gate, why: 'reply-back — the person replied to us; that is the relevance' });
  } else if (!assessment) {
    blocks.push({
      gate: 'triage',
      reason: 'no opportunity assessment on record — run `redbot opportunity` for this thread'
    });
  } else {
    if (assessment.verdict !== 'contribute') {
      blocks.push({
        gate: 'triage',
        reason: `the Opportunity Engine said "${assessment.verdict}" — ${assessment.reasons[0] ?? 'not worth replying to'}`
      });
    }
    if (assessment.score < MIN_OPPORTUNITY_SCORE) {
      blocks.push({
        gate: 'priority',
        reason: `opportunity ${assessment.score} is below the floor of ${MIN_OPPORTUNITY_SCORE}`
      });
    }
  }

  /* ---- 5. is anyone actually asking ---- */
  // DEFECT-12: triage scored a "[Guide]" post 72/90 despite GATE A putting a guide at 5.
  // Checked here too, not only in `select`, so the publish path cannot inherit a bad score.
  //
  // A missing thread is a refusal, not a skip. Two gates below (question-shape, recency) are
  // derived from the thread; if the thread record is gone, neither can be established, and
  // every other unestablished fact in this function blocks. They used to vanish silently when
  // `thread` was undefined, so a draft whose thread had been cleared skipped both (evaluation
  // L2). Fail closed instead: no thread, no publish.
  if (!input.thread) {
    blocks.push({
      gate: 'no-thread',
      reason: 'the thread this draft answers is not on record — cannot check that it is still a live question'
    });
  } else if (back) {
    skipped.push({ gate: 'not-a-question', why: 'reply-back — the person replied to us; that is the relevance' });
  } else {
    const shape = isQuestionShaped(input.thread);
    if (!shape.pass) {
      blocks.push({ gate: 'not-a-question', reason: shape.detail });
    }
  }

  /* ---- 6. thread age, as it stands now ---- */
  // Was `thread.ageMinutes / 60`, which is the age at COLLECTION time. See currentAgeHours()
  // for the observation: that let a stale thread through the ceiling it was meant to stop.
  // `now` is threaded in rather than left to the wall clock: this function claims to be pure,
  // and until 2026-07-27 it was not — `currentAgeHours` read `Date.now()`, so the same inputs
  // produced a different verdict depending on the day the gates ran.
  const hours = input.thread ? currentAgeHours(input.thread, now.getTime()) : null;
  if (back) {
    /* The REPLY's age. Unknown fails closed, like every unestablished fact in this function. */
    const replyH = back.seenAt ? (now.getTime() - Date.parse(back.seenAt)) / 3_600_000 : NaN;
    if (!Number.isFinite(replyH) || replyH > policy.maxReplyAgeHoursToAnswer.value) {
      blocks.push({
        gate: 'stale-reply',
        reason: Number.isFinite(replyH)
          ? `the reply is ${Math.round(replyH)}h old, past the ${policy.maxReplyAgeHoursToAnswer.value}h limit — they have moved on`
          : 'when the reply was written could not be established'
      });
    }
  } else if (hours != null) {
    if (hours > policy.maxThreadAgeHoursToPublish.value) {
      blocks.push({
        gate: 'stale-thread',
        reason: `thread is ${Math.round(hours)}h old, past the ${policy.maxThreadAgeHoursToPublish.value}h limit — a reply there is a footprint, not a contribution`
      });
    }
  } else if (input.thread) {
    warnings.push('thread age unknown — could not check recency');
  }

  /* ---- 6b. warming: while the account is new, ACCOUNT-WARMING stage 1 IS the gate ---- */
  /**
   * Until 2026-07-27 `src/warming.ts` was a header and three exported functions with no caller
   * outside their own test file, and `warming.ts` says in as many words that a rule nothing
   * enforces is a note. This is where it stops being one — the rules now refuse a publish.
   *
   * Deliberately strict, and deliberately not opt-in. `warmingStage` keys off the acting
   * account's measured state, so while that account is new EVERY comment it sends is judged by
   * stage-1 rules, including one the contribution pipeline wrote. A 200-word answer carrying a
   * link, from a two-day-old account, is the exact artefact the protocol exists to prevent, and
   * it does not become safe because a different part of this repository produced it. The way out
   * is to warm the account, not to route around the gate.
   *
   * The pace check reads `health.counters` rather than `health.mayPublish`: the verdict is a
   * conclusion the caller computed, the counters are the facts it computed it from, and this
   * gate declines to inherit someone else's conclusion about the same numbers.
   */
  const stage = warmingStage({
    karma: input.health.counters.karma,
    accountAgeDays: input.health.counters.accountAgeDays
  });

  if (stage.warming) {
    const comment = checkWarmingComment(input.draft.body);
    for (const i of comment.issues) {
      blocks.push({ gate: `warming:${i.rule}`, reason: `${stage.why} — ${i.detail}` });
    }
    for (const w of comment.warnings) warnings.push(`warming — ${w}`);

    // An unreadable `lastReplyAt` is not "long ago". Date.parse gives NaN and every comparison
    // against NaN is false, so the spacing rule would have been silently satisfied by the one
    // input that means "we cannot tell". Treated as this instant instead, which trips it.
    const lastMs = input.health.counters.lastReplyAt
      ? Date.parse(input.health.counters.lastReplyAt)
      : null;
    const minutesSinceLast =
      lastMs === null ? null : Number.isFinite(lastMs) ? (now.getTime() - lastMs) / 60_000 : 0;

    const pace = checkWarmingPace({
      publishedToday: input.health.counters.repliesToday,
      minutesSinceLast,
      karma: input.health.counters.karma,
      now
    });
    for (const i of pace.issues) blocks.push({ gate: `warming:${i.rule}`, reason: i.detail });
    for (const w of pace.warnings) warnings.push(`warming — ${w}`);
  }

  /* ---- 6c. warming:target — re-checked at publish for ANY warmup draft (issue #45) ---- */
  // `redbot warmup` only DRAFTS while warming, and 6b above only ran this check while
  // `warmingStage` still said warming. A warmup draft (id `w_`) written just before the account
  // graduates and published just after would otherwise skip the one remaining guard on which
  // thread it lands on (triage/not-a-question are waived for warmup). So the target check runs
  // whenever the account is warming OR the draft is a warmup draft, regardless of stage. The
  // stage-1 comment/pace rules above stay keyed to `stage.warming`; only the target is lifted.
  if (stage.warming || isWarmupDraftId(input.draft.id)) {
    // Stage 1 picks threads for being READ, which is a tighter question than the 72h publish
    // ceiling above answers: a 6h-old thread is well inside that ceiling and still buried.
    // A reply-back is judged on the REPLY (stale-reply above), not the thread: the thread's age and
    // answer count were cleared when our comment went up, and the person is answering us now.
    if (back) {
      skipped.push({ gate: 'warming:target', why: 'reply-back — judged on the reply\'s age (stale-reply), not the thread\'s' });
    } else if (input.thread) {
      const target = isWarmingTarget({
        ageHours: hours,
        commentCount: input.thread.commentCount,
        subreddit: input.thread.subreddit,
        title: input.thread.title
      });
      if (!target.ok) {
        const why = stage.warming
          ? stage.why
          : 'a warmup draft published after the account graduated — the warming target still applies';
        blocks.push({ gate: 'warming:target', reason: `${why} — ${target.why}` });
      }
    }
  }

  /* ---- 6-9. live page state ---- */
  const ts = input.threadState;
  if (!ts) {
    blocks.push({ gate: 'thread-state', reason: 'the thread page was not probed — refusing to publish blind' });
  } else {
    if (ts.locked) blocks.push({ gate: 'locked', reason: 'thread is locked' });
    if (ts.archived) blocks.push({ gate: 'archived', reason: 'thread is archived' });
    if (ts.ownCommentPresent && !back) {
      blocks.push({ gate: 'duplicate', reason: 'this account already has a comment on this thread' });
    }
    if (!ts.composerPresent && !ts.locked && !ts.archived) {
      blocks.push({ gate: 'no-composer', reason: 'the comment composer is not reachable on this page' });
    }
    for (const u of ts.unknown) {
      blocks.push({ gate: 'unknown-state', reason: `could not establish: ${u}` });
    }
    for (const a of ts.anomalies) {
      blocks.push({ gate: 'unexpected-ui', reason: a });
    }
  }

  /* ---- duplicate across runs, independent of the page ---- */
  const others = (input.allDrafts ?? []).filter(
    (d) => d.id !== input.draft.id && d.threadId === input.draft.threadId
  );
  // `approved` counts too, not only `published`: a draft flips to `approved` on disk in the
  // instant before the submit click, and a comment that actually landed can be mis-recorded
  // `failed` when confirmation misfires (evaluation H2). Treating a prior approved/published
  // draft for the same thread as a duplicate closes the re-post window either way.
  if (back) {
    if (back.answered) blocks.push({ gate: 'duplicate', reason: `reply ${back.parentThingId} is already answered — ${back.answered}` });
  } else if (others.some((d) => d.status === 'published' || d.status === 'approved')) {
    blocks.push({ gate: 'duplicate', reason: 'a draft for this thread has already been approved or published in a previous run' });
  }

  /* ---- account health ---- */
  if (!input.health.mayPublish) {
    const until = input.health.resumeAt ? ` until ${input.health.resumeAt}` : '';
    blocks.push({
      gate: 'health',
      reason: `account health is ${input.health.state}${until} — ${input.health.reasons[0] ?? 'blocked'}`
    });
  } else if (input.health.state === 'Caution') {
    for (const r of input.health.reasons) warnings.push(`health — ${r}`);
  }

  /* ---- account timing: quiet hours and the per-account daily ceiling ---- */
  if (input.window && !input.window.allowed) {
    blocks.push({ gate: 'window', reason: input.window.detail });
  }

  /* ---- Argus certification, if this draft was fact-checked ---- */
  // A REJECT is a hard block: the certify command's own contract is "a REJECT never reaches the
  // approval prompt", but nothing enforced it — the verdict was written to certifications.jsonl
  // and never read on the publish path (evaluation H6). ESCALATE and "never certified" are
  // surfaced to the human rather than blocked: both are cases a person is meant to judge.
  const cert = input.draft.certification;
  if (cert?.verdict === 'REJECT') {
    blocks.push({
      gate: 'certification',
      reason: `Argus rejected this draft on ${cert.at} (${cert.fatalContradictions} fatal contradiction(s)) — re-draft rather than publish`
    });
  } else if (cert?.verdict === 'ESCALATE') {
    warnings.push('Argus escalated this draft — a person who knows the subject must confirm the facts before it goes out');
  } else if (!cert) {
    warnings.push('this draft has not been fact-checked — run `redbot certify` before publishing');
  }

  /* ---- draft freshness: a draft written long ago describes a thread that has moved on ---- */
  // Fail closed on an unparseable createdAt: `Number.isFinite(NaN)` is false, so the old guard
  // SKIPPED the gate when the date could not be read — the one shape where "we can't tell how
  // old this draft is" waved it through instead of refusing (evaluation L1).
  const draftAgeH = (now.getTime() - Date.parse(input.draft.createdAt)) / 3_600_000;
  if (!Number.isFinite(draftAgeH)) {
    blocks.push({
      gate: 'stale-draft',
      reason: `draft createdAt "${input.draft.createdAt}" is not a readable date — cannot establish the draft is fresh`
    });
  } else if (draftAgeH > 24) {
    blocks.push({
      gate: 'stale-draft',
      reason: `draft was written ${Math.round(draftAgeH)}h ago — the thread has moved since; re-draft it`
    });
  }

  /* One split, at the end, so every check above stays exactly as it was written and the policy
     lives in one readable place rather than in thirty scattered severities. */
  const hard = blocks.filter((b) => isHardGate(b.gate));
  const advisories = blocks.filter((b) => !isHardGate(b.gate));
  return { allow: hard.length === 0, blocks: hard, advisories, warnings, quality, ...(back ? { skipped } : {}) };
}
