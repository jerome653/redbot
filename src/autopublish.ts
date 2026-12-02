/**
 * Whether an UNATTENDED run may publish a reply.
 *
 * Jerome, 2026-09-24: *"no user interaction all redbot engine"* — the engine is to post by
 * itself. `src/commands/auto.ts` refuses to, by design and in its own words ("The line it will
 * not cross: it never publishes"), so the decision that used to be a person at a prompt has to
 * become a rule that can be read, tested, and pointed at afterwards.
 *
 * ---------------------------------------------------------------------------
 * THE UNATTENDED PATH IS STRICTER THAN THE HUMAN ONE. THAT IS THE WHOLE DESIGN.
 *
 * src/gates.ts splits its findings in two: `blocks` (HARD_GATES — only `identity` today) refuse
 * outright, and `advisories` are things a person "may overrule". That split assumes a person is
 * looking: src/commands/reply.ts prints every advisory immediately above the prompt, so
 * approving there IS an informed override.
 *
 * An unattended loop reads nothing and overrules nothing. So an advisory it cannot see must
 * count as a refusal, not as a warning it silently accepts. Treating advisories as ignorable
 * here would take the one safeguard that requires a reader and delete the reader.
 *
 * The same reasoning is already written into reply.ts for the console-approval path: a token
 * typed in the browser "does not carry permission for advisories nobody showed anyone", and
 * that path REFUSES rather than prompts, "because there is no terminal to prompt on". This is
 * that argument applied to a loop, where there is not even a browser.
 * ---------------------------------------------------------------------------
 *
 * WHY A PURE FUNCTION AND NOT A BRANCH INSIDE reply(). `reply()` drives a real Chrome through
 * `publishComment(s.page, ...)`, so a test of the decision inside it needs a browser, a Reddit
 * session and a thread — which is exactly why the rule would end up untested and drift. Every
 * judgement lives here, where it costs nothing to enumerate the cases; reply() and auto.ts
 * carry the plumbing and none of the judgement.
 */
import type { GateResult } from './gates.js';
import { policy } from './policy.js';
import { checkWarmingComment } from './warming.js';
import { lintDraft } from './disclosure.js';

/** What the caller knows at the moment it must decide. */
export interface UnattendedInput {
  /** `REDBOT_AUTO_PUBLISH` as the process actually has it. Anything but "1" is off. */
  enabled: string | undefined;
  /** The draft's recorded certification verdict, exactly as `drafts.cert_verdict` holds it. */
  certVerdict: string | null | undefined;
  /** What src/gates.ts found for this publish, or null when the gates have not been run. */
  gates: GateResult | null;
  /* The four below are read by the REDDIT bar only; every other bar ignores them. */
  /** `drafts.cert_at` — which certification run the draft row's verdict came from. */
  certAt?: string | null | undefined;
  /** The NEWEST certification row for this draft (src/db/certifications.ts latestCertification). */
  latestCert?: { verdict: string; certifiedAt: string | null; rules: string[] | null } | null | undefined;
  /** The thread permalink, for the per-subreddit karma floor. */
  permalink?: string | null | undefined;
  /** The posting account's latest measured karma (health counters); null when never measured. */
  karma?: number | null | undefined;
  /** Subreddits to floor beyond the static seed, derived from observed removals
      (src/removal-floor.ts). Absent leaves KARMA_FLOOR_SUBS behaviour unchanged. */
  flooredSubs?: ReadonlySet<string> | undefined;
  /** The body when the draft is a warmup draft (`w_…`, src/warming.ts isWarmupDraftId); null or
      absent for every other draft. Read by the REDDIT bar only — see WARMUP_WAIVABLE. */
  warmupBody?: string | null | undefined;
}

export interface UnattendedDecision {
  publish: boolean;
  /** Why, in words that go straight into the run log. Never empty. */
  why: string;
}

/**
 * The verdict a certification must carry before anything posts unattended.
 *
 * Measured 2026-09-24: of four certifications on record, four are REJECT — the three from
 * 2026-09-14/18 on the old verbose prompt (20, 17 and 18 claims) and one from today on the
 * rewritten prompt (4 claims, 4 fatal contradictions). So this gate is not theoretical
 * throttling: at the time it was written it refused 100% of everything the pipeline had ever
 * produced, and enabling unattended publishing changed the number of posts by zero.
 *
 * That is the intended rollout. The quality gate IS the throttle, and it opens only when a
 * draft genuinely survives it.
 */
const PUBLISHABLE_VERDICT = 'CERTIFIED';

/**
 * `CERTIFIED`, not `PASS`.
 *
 * This constant read 'PASS' when the module was first written, and every test asserted 'PASS'
 * against it — so the suite was green while the value could never have matched anything. The
 * real domain is `src/argus/types.ts:191`: `type Verdict = 'CERTIFIED' | 'ESCALATE' | 'REJECT'`,
 * persisted onto the draft at `src/types.ts:121`. Caught by reading the Draft type while wiring
 * the publish path, not by a test — a constant compared only with itself proves nothing about
 * whether it is right, which is the same defect this repository already paid for once with
 * `deepseek-v4-flash`.
 *
 * ESCALATE IS NOT ENOUGH, and that is not a judgement call. `src/argus/certify.ts:7-9` defines
 * it as the verdict for a draft that "needs a person who knows the subject" — a sentence that
 * describes the exact thing an unattended loop does not have. Only CERTIFIED means every claim
 * was adequately supported.
 */

/**
 * Whether THIS INSTALL has been switched to autonomous publishing.
 *
 * One reader for the four places that otherwise refuse outright, so they cannot drift into
 * disagreeing about it — a machine where the loop believes one thing and the job queue believes
 * another is worse than either answer on its own.
 *
 * Read per call, never captured at import: src/requirements.ts:101-105 records what a value
 * frozen at module load cost last time — the Setup screen and a spawned child disagreed about
 * which provider was in use, because one of them had already decided.
 *
 * Exactly "1", so "0" and "false" cannot both read as on.
 */
export function autoPublishEnabled(): boolean {
  return process.env.REDBOT_AUTO_PUBLISH === '1';
}

/**
 * How good a verdict has to be before an unattended run will post. A DIAL, not a rewrite.
 *
 * Jerome, 2026-09-25, after four straight REJECTs and zero posts: "if the fact check stops it then
 * make it less strict … but do A first."
 *
 * ---------------------------------------------------------------------------
 * WHY THE DIAL IS HERE AND NOT IN THE FACT-CHECKER.
 *
 * The obvious way to "make it less strict" is to stop src/argus marking counterexamples fatal, so
 * a REJECT becomes an ESCALATE. That would be the wrong place: the checker's findings are the most
 * useful thing this system produces, and they would stop being recorded truthfully. Measured
 * 2026-09-25, the REJECT that prompted this carried three counterexamples backed by
 * `official-implementation` and `primary-documentation` against three claims that were simply
 * FALSE ("comments require server-side processing", and the same for forms and search).
 *
 * So the checker keeps saying exactly what it found, in the certification tables, unchanged. What
 * changes is only how high a bar THIS INSTALL requires before posting anyway. The verdict is still
 * written, still auditable, and `publish.unattended` records which bar was in force.
 * ---------------------------------------------------------------------------
 *
 *   CERTIFIED (default) — every claim adequately supported
 *   ESCALATE            — also post what "needs a person who knows the subject"
 *   REDDIT              — judge the RULES, not the verdict: see SOFT_RULES below
 *   ANY                 — also post what the checker REJECTED as contradicted or false
 *
 * `ANY` means publishing statements the fact-checker has positively shown to be wrong. It exists
 * because the owner asked for it; it is not a recommendation, and the reason string says so on
 * every post so the choice is visible in the record rather than buried in a unit file.
 */
type VerdictBar = 'CERTIFIED' | 'ESCALATE' | 'ANY' | 'REDDIT';

export function publishBar(): VerdictBar {
  const raw = (process.env.REDBOT_PUBLISH_MIN_VERDICT ?? '').trim().toUpperCase();
  return raw === 'ESCALATE' || raw === 'ANY' || raw === 'REDDIT' ? raw : 'CERTIFIED';
}

/**
 * What an unattended post needs under `bar`, for the line every `auto` run opens with. It is read
 * from the same sets the decision reads, so the line cannot drift from the decision.
 */
export function publishBarSummary(bar: VerdictBar = publishBar()): string {
  const gates = 'with no gate finding of any kind.';
  /* The warmup waiver (unattendedPublishDecision) applies under REDDIT and ESCALATE only, so only
     those two lines name it; read from the same set the decision reads. */
  const warmup = `, except a warmup comment that passes the warming rules, which is not held by ${[...WARMUP_WAIVABLE_ADVISORIES].join(', ').replace(/, ([^,]*)$/, ' or $1')}`;
  if (bar === 'ESCALATE') {
    return `on a CERTIFIED or ESCALATE verdict, or a warmup comment whose REJECT names only warning rules ` +
      `(${[...SOFT_RULES].join(', ')}) or ${[...WARMUP_WAIVABLE].join(', ')}, ${gates.slice(0, -1)}${warmup}.`;
  }
  if (bar === 'REDDIT') {
    return `on any verdict, REJECT included, whose certification names only warning rules (${[...SOFT_RULES].join(', ')}), ` +
      `${gates.slice(0, -1)}${warmup} (REDBOT_PUBLISH_MIN_VERDICT=REDDIT); ` +
      `${[...KARMA_FLOOR_SUBS].map((s) => `r/${s}`).join(', ')} waits for karma ${policy.cautionKarmaBelow.value}.`;
  }
  if (bar === 'ANY') return `on ANY verdict, claims proven false included (REDBOT_PUBLISH_MIN_VERDICT=ANY), ${gates}`;
  return `on a CERTIFIED verdict ${gates}`;
}

/** Does `verdict` clear the configured bar? REDDIT admits every real verdict here and judges rules after. */
function clearsBar(verdict: string, bar: VerdictBar): boolean {
  if (bar === 'ANY' || bar === 'REDDIT') return verdict === 'CERTIFIED' || verdict === 'ESCALATE' || verdict === 'REJECT';
  if (bar === 'ESCALATE') return verdict === 'CERTIFIED' || verdict === 'ESCALATE';
  return verdict === 'CERTIFIED';
}

/**
 * The REDDIT bar. Jerome, 2026-10-18, after 0 of 34 certifications ever came back CERTIFIED (28
 * REJECT, 6 ESCALATE): tone and evidence rules become warnings; a claim proven false and an
 * already-solved thread still block.
 *
 * AN ALLOWLIST, so a rule Argus learns tomorrow refuses until someone decides it is soft. Hard by
 * omission, named so nobody "tidies" one in: fatal-contradiction, contested-contradiction and
 * invalidated-dependency (a claim shown false, or resting on one), thread-resolved, and
 * unrefuted-falsifiable-claim — that one fires when the refuter THREW or timed out
 * (src/argus/pipeline.ts), so it is a check that never ran, not weak evidence.
 */
export const SOFT_RULES: ReadonlySet<string> = new Set([
  'overconfident-language', 'low-confidence-as-fact', 'no-provenance', 'falsifiable-claim-weak-evidence'
]);

/** Subreddits an unattended post skips while the posting account's karma is under policy.cautionKarmaBelow.
    Unattended only: the loop still DRAFTS there, for a person to send by hand. Lower case. */
export const KARMA_FLOOR_SUBS: ReadonlySet<string> = new Set(['wordpress']);

/**
 * AUTO-WARMUP (Jerome, 2026-10-19: "we need to start growing karma- no excuses"). A warmup comment is
 * short and ordinary on purpose — it answers from experience or asks a clarifying question — so the
 * claim extractor often finds nothing to check, and src/argus/certify.ts Rule 0 returns REJECT
 * `no-claims`: "there is nothing to certify". Nothing was found FALSE; there was nothing to find. Under
 * REDDIT that rule refused every such comment, which with the karma floor on the contribution path left
 * a karma-1 account with no way to ever post (measured on cardinal 2026-10-18: 0 publishes).
 *
 * So `no-claims` is waived for a WARMUP draft only, and only when the comment itself still passes the
 * stage-1 warming rules (no links, no promotion, 12-120 words) and the disclosure linter, re-checked
 * here rather than trusted from the drafting step. Everything else is unchanged: a warmup draft WITH
 * claims is certified like any other; a hard rule beside `no-claims` still refuses; the floor, the
 * gates and every advisory still run. Other bars are untouched.
 */
const WARMUP_WAIVABLE: ReadonlySet<string> = new Set(['no-claims']);

/**
 * The CONTRIBUTION pipeline's advisories that a warmup comment answers differently, measured on
 * production 2026-10-19 03:50 UTC (w_cb0696aba79f: ESCALATE on soft rules only, then refused on
 * exactly these three; `priority` added after 06:15 UTC, w_68a2223c4c54):
 *   quality:too-short  the contribution length floor; warming has its own (checkWarmingComment)
 *   triage             the Opportunity Engine's "contribute" verdict; warmup picks its thread with
 *                      isWarmingTarget and never asks that engine
 *   priority           that same engine's score floor, so it has nothing to say about a warmup
 *   not-a-question     contributions answer questions; a warming comment is ordinary
 *                      participation, on any young, lightly-answered thread
 * Waived under REDDIT or ESCALATE for an eligible warmup body only. Every other advisory still refuses.
 */
export const WARMUP_WAIVABLE_ADVISORIES: ReadonlySet<string> = new Set(['quality:too-short', 'triage', 'not-a-question', 'priority']);

function warmupEligible(body: string | null | undefined): boolean {
  if (typeof body !== 'string' || !body.trim()) return false;
  return checkWarmingComment(body).ok && lintDraft(body).ok;
}

const VERDICTS: ReadonlySet<string> = new Set(['CERTIFIED', 'ESCALATE', 'REJECT']);

/** The shared certification rule-filter for the REDDIT bar and the ESCALATE warmup path: it
    integrity-checks the newest cert row (it exists, its verdict matches the draft row, its
    certifiedAt matches cert_at), then waives SOFT_RULES — plus, for an eligible warmup only,
    WARMUP_WAIVABLE — and refuses on any remaining hard rule. ONE place, so REDDIT and ESCALATE
    cannot word a warmup refusal two different ways. Returns a refusal, or the rules it waived. */
function certRuleBar(input: CertificationInput, verdict: string): { refuse: string } | { waived: string[] } {
  /* Verdict and rules from ONE row, the newest: certifications are append-only, and a verdict
     from one run judged against the rules of another is a verdict nobody computed. */
  const row = input.latestCert;
  if (!row) return { refuse: 'no certification row could be read for this draft — nothing to read the rules from' };
  const rowVerdict = (row.verdict ?? '').trim().toUpperCase();
  if (!VERDICTS.has(rowVerdict)) return { refuse: `the latest certification carries verdict "${row.verdict}", which is not a verdict` };
  if (rowVerdict !== verdict) {
    return { refuse: `the draft row says ${verdict}, the latest certification says ${rowVerdict} — they are different runs` };
  }
  /* certify.ts writes cert.certifiedAt onto the draft as cert_at, so the two are one instant. */
  if (input.certAt && Date.parse(input.certAt) !== Date.parse(row.certifiedAt ?? '')) {
    return { refuse: `the draft was certified at ${input.certAt}, the latest certification row at ${row.certifiedAt} — they are different runs` };
  }

  let waived: string[] = [];
  /* CERTIFIED carries `all-claims-supported` (src/argus/certify.ts), which is not a finding. */
  if (verdict !== 'CERTIFIED') {
    const rules = [...new Set(row.rules ?? [])];
    if (!rules.length) return { refuse: `${verdict} with no rules on record — nothing says the findings were only tone or evidence` };
    const warmup = warmupEligible(input.warmupBody);
    const hard = rules.filter((r) => !SOFT_RULES.has(r) && !(warmup && WARMUP_WAIVABLE.has(r)));
    if (hard.length) return { refuse: `certification ${verdict} carries blocking rule(s): ${hard.join(', ')}` };
    waived = rules;
  }
  return { waived };
}

/** What REDDIT asks that no certification knows: where the post would go, and the karma it goes with. */
function redditPlacement(input: UnattendedInput): { refuse: string } | null {
  const sub = /\/r\/([A-Za-z0-9_]+)(?:[/?#]|$)/.exec(input.permalink ?? '')?.[1]?.toLowerCase();
  if (!sub || sub === 'unknown') return { refuse: `cannot read the subreddit from "${input.permalink ?? ''}"` };
  const floor = policy.cautionKarmaBelow.value;
  const flooredSubs = input.flooredSubs && input.flooredSubs.size
    ? new Set<string>([...KARMA_FLOOR_SUBS, ...input.flooredSubs])
    : KARMA_FLOOR_SUBS;
  if (flooredSubs.has(sub) && !(typeof input.karma === 'number' && input.karma >= floor)) {
    return { refuse: `r/${sub} waits for karma ${floor} before posting unattended; the posting account has ${input.karma ?? 'never measured'}` };
  }
  return null;
}

/** The inputs the certification alone decides on: no page, no gates, no karma. */
export type CertificationInput = Pick<UnattendedInput, 'enabled' | 'certVerdict' | 'certAt' | 'latestCert' | 'warmupBody'>;

/**
 * The part of the decision that needs no page, so src/commands/reply.ts can run it before the
 * thread opens: an unattended reply refused here never dwells 60-360 s on a thread it will not
 * answer (issue #33 item 2). It ONLY refuses. A pass hands the verdict, the bar and (REDDIT only)
 * the waived rules to unattendedPublishDecision, which calls this first, so the early refusal and
 * the full one are one code path and cannot word the same reason two ways.
 */
export function certificationOnlyRefusal(input: CertificationInput):
  { refuse: string } | { verdict: string; bar: VerdictBar; waived: string[] | null } {
  /* Off unless switched on explicitly, and only by exactly "1". A truthy-string check would
     make REDBOT_AUTO_PUBLISH=0 and =false both mean ON, which is the shape of switch that gets
     left on by accident. */
  if (input.enabled !== '1') {
    return { refuse: 'unattended publishing is off (REDBOT_AUTO_PUBLISH is not "1")' };
  }

  /* No certification at all is not the same as a failed one, and neither may publish. A draft
     that was never certified has had no claim checked against anything. */
  const verdict = (input.certVerdict ?? '').trim().toUpperCase();
  if (!verdict) {
    return { refuse: 'the draft carries no certification verdict — nothing has checked its claims' };
  }
  const bar = publishBar();
  /* ESCALATE gives a warmup REJECT the same second chance REDDIT does: a REJECT held ONLY by
     waivable rules clears, judged by the exact rule-filter REDDIT runs (certRuleBar), so the two
     bars cannot word a warmup refusal two different ways. A NON-warmup REJECT still fails
     clearsBar and refuses here; CERTIFIED and ESCALATE verdicts, and the REDDIT/CERTIFIED/ANY
     bars, are untouched. The filter keeps REDDIT's integrity checks, so a REJECT row from a
     different run is not waived under ESCALATE either. */
  const escalateWarmupReject = bar === 'ESCALATE' && verdict === 'REJECT' && warmupEligible(input.warmupBody);
  if (!clearsBar(verdict, bar) && !escalateWarmupReject) {
    return { refuse: `certification verdict is ${verdict}, and this install requires ${bar === 'ANY' || bar === 'REDDIT' ? 'a verdict' : bar} to publish unattended` };
  }
  const filtered = bar === 'REDDIT' || escalateWarmupReject ? certRuleBar(input, verdict) : null;
  if (filtered && 'refuse' in filtered) return { refuse: `${bar} bar: ${filtered.refuse}` };
  return { verdict, bar, waived: filtered ? filtered.waived : null };
}

export function unattendedPublishDecision(input: UnattendedInput): UnattendedDecision {
  const cert = certificationOnlyRefusal(input);
  if ('refuse' in cert) return { publish: false, why: cert.refuse };
  const { verdict, bar, waived } = cert;
  const placed = bar === 'REDDIT' ? redditPlacement(input) : null;
  if (placed) return { publish: false, why: `REDDIT bar: ${placed.refuse}` };

  /* Gates not run is a refusal, not a pass. `evaluateGates` is what knows about duplicates,
     locked and archived threads, the warming rules and the window — every live-page fact that
     does not exist until the thread has been probed. */
  if (!input.gates) {
    return { publish: false, why: 'the publish gates were not run, so nothing is known about the thread' };
  }
  if (!input.gates.allow) {
    const named = input.gates.blocks.map((b) => b.gate).join(', ') || 'unnamed';
    return { publish: false, why: `a hard gate refused: ${named}` };
  }

  /**
   * THE STRICTER RULE. An advisory is overrulable by a person who has read it; there is nobody
   * here to read it. See the header.
   *
   * ONE EXCEPTION, and it is not a loophole: the `certification` advisory. gates.ts:384-390 pushes
   * it for exactly the verdict already judged two checks above — a REJECT reaches here as an
   * advisory because `certification` is not in HARD_GATES. Refusing on it as well would mean the
   * bar above could never be lowered at all, since every ESCALATE and REJECT arrives carrying its
   * own advisory. So it is dropped from this check and only this check: the verdict decides the
   * verdict, once. Every OTHER advisory — duplicate, locked, archived, warming, window, health —
   * still refuses, because each is a live fact about the thread that nothing here has judged.
   */
  /* REDDIT and ESCALATE both: the 2026-11-05 drop-in moved production REDDIT -> ESCALATE, and with
     the waiver keyed to REDDIT alone every warmup that cleared the verdict (7 CERTIFIED + 18 ESCALATE,
     18-26 Nov) was refused on these contribution-only advisories. ESCALATE's verdict bar is the
     stricter of the two, so the same waiver is no looser there. CERTIFIED and ANY are untouched. */
  const warmupWaiver = (bar === 'REDDIT' || bar === 'ESCALATE') && warmupEligible(input.warmupBody);
  const unread = input.gates.advisories.filter((b) =>
    b.gate !== 'certification' && !(warmupWaiver && WARMUP_WAIVABLE_ADVISORIES.has(b.gate)));
  if (unread.length) {
    const named = unread.map((b) => b.gate).join(', ');
    return {
      publish: false,
      why: `${unread.length} advisory finding(s) nobody can overrule unattended: ${named}`
    };
  }

  /* Under REDDIT a REJECT here has no contradiction behind it (those rules refuse above), so the
     ANY caveat would be false; the record names what was waived instead. */
  const caveat = waived ? (waived.length ? ` — waived: ${waived.join(', ')}` : '')
    : verdict === PUBLISHABLE_VERDICT ? ''
    : verdict === 'ESCALATE'
      ? ' — ESCALATE means the checker wanted a person to confirm the facts and nobody did'
      : ' — REJECT means the checker found this CONTRADICTED and it is being published anyway';
  /* The record a person reviews an unattended publish from names every advisory it stepped over. */
  const waivedAdvisories = input.gates.advisories.filter((b) => b.gate !== 'certification' && !unread.includes(b)).map((b) => b.gate);
  const advisoryNote = waivedAdvisories.length ? `, warmup waived advisories: ${waivedAdvisories.join(', ')}` : '';
  return { publish: true, why: `certification ${verdict} clears the ${bar} bar, no hard block, no other advisory${advisoryNote}${caveat}` };
}
