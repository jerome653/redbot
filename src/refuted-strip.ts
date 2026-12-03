/**
 * Fix-and-recheck, the pure half: take out of a REJECTED draft every sentence that carries a claim
 * the certification proved false, and say exactly why when that cannot be done safely.
 *
 * Jerome, 2026-10-18: a draft whose certification found a claim proven false gets that claim taken
 * out and is certified ONCE more. 24 of 34 production drafts carried a fatal-contradiction.
 *
 * DELETION, NEVER REWRITING. A model asked to rewrite the reply can restate the refuted claim in new
 * words, and the re-certification has no way to link the new wording back to the claim it already
 * refuted. Deleting the sentence that holds the claim's own quote cannot reintroduce it. Measured by
 * the plan critic on the July log: a refuted claim's quote appears verbatim in the body 79 of 82
 * times, a dependent's 31 of 32 — so locating by quote is the common case, and the misses refuse.
 *
 * Nothing here touches the database, the browser or a model; src/refuted-recheck.ts does the I/O.
 */
import type { Certification } from './argus/types.js';
import { FALSIFIABLE_TYPES } from './argus/types.js';

/** The hard rules a deletion can answer: a claim proven false, and claims resting on it. */
export const STRIP_RULES: ReadonlySet<string> = new Set(['fatal-contradiction', 'invalidated-dependency']);
/** Present alongside them without stopping the strip. The re-certification judges these again. */
export const SOFT_RULES: ReadonlySet<string> = new Set([
  'overconfident-language', 'low-confidence-as-fact', 'no-provenance', 'falsifiable-claim-weak-evidence'
]);
/**
 * Every rule a deletion can answer: a claim proven false (STRIP_RULES) and a claim that merely fails
 * to support itself (SOFT_RULES). Both name a specific claim, so both are fixed by deleting the
 * sentence that claim came from. A REJECT or ESCALATE made of these alone is the shape the pipeline
 * otherwise discards — a sound diagnostic spine with an unsupported behavioural tail. Deleting the
 * tail leaves the spine the certifier accepts. (Measured 2026-11-18: of 572 non-CERTIFIED drafts the
 * dominant reasons are low-confidence-as-fact and no-provenance, not fatal-contradiction.)
 */
export const STRIPPABLE_RULES: ReadonlySet<string> = new Set([...STRIP_RULES, ...SOFT_RULES]);
/**
 * What is left must still be a reply: at least this many sentences (disclosure lines not counted)…
 * One, not two: replayed on cardinal's 24 drafts carrying a refuted claim (18 Oct), a floor of 2
 * refused 16 of them and let 6 through; 1 lets 10 through. The drafting prompt writes one-sentence
 * replies itself, and a remainder still faces the 40% share below, the draft-time length check,
 * the re-certification and the publish bar.
 */
export const MIN_SENTENCES = 1;
/** …and at least this share of the original length. */
export const MIN_KEEP_RATIO = 0.4;
/**
 * A quote shorter than this, once normalised, matches too much of any body to locate a claim by. A
 * quote holding such a piece refuses: stripping around it could leave that part of a false claim.
 */
const MIN_QUOTE = 8;

/** On unless REDBOT_STRIP_REFUTED=0. Each strip costs one more certification (12-19 model calls). */
export function stripRefutedEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.REDBOT_STRIP_REFUTED !== '0';
}

/**
 * The SOFT half — deleting an unsupported (not proven-false) tail claim — on unless REDBOT_STRIP_SOFT=0.
 * Independent of REDBOT_STRIP_REFUTED so the proven-false strip and the unsupported-tail strip can be
 * turned off separately. Each soft strip, like a refuted one, costs one more certification.
 */
export function stripSoftEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.REDBOT_STRIP_SOFT !== '0';
}

/** A REJECT that names a claim proven false. Anything else has nothing to strip, so nothing is refused. */
export function hasRefutedClaim(cert: Certification | undefined): boolean {
  return cert?.verdict === 'REJECT' && cert.reasons.some((r) => r.rule === 'fatal-contradiction');
}

/**
 * A certification a deletion could answer: a verdict short of CERTIFIED whose blocking reasons name a
 * claim and are deletion-answerable. A proven-false claim (STRIP_RULES) always qualifies; an
 * unsupported tail claim (SOFT_RULES) qualifies only when `stripSoftEnabled`, so the soft half keeps
 * its own kill switch. The which-sentences decision stays in planStrip; this is only the cheap "is it
 * worth loading the draft" gate the recheck entry uses.
 */
export function hasStrippableClaim(
  cert: Certification | undefined, env: Record<string, string | undefined> = process.env
): boolean {
  if (!cert || cert.verdict === 'CERTIFIED') return false;
  const soft = stripSoftEnabled(env);
  return cert.reasons.some(
    (r) => !!r.claimId && (r.rule === 'fatal-contradiction' || (soft && SOFT_RULES.has(r.rule)))
  );
}

export type Eligibility = { ok: true; refuted: string[]; dependents: string[] } | { ok: false; why: string };

export function stripEligibility(cert: Certification | undefined): Eligibility {
  if (!cert) return { ok: false, why: 'the draft has no certification' };
  if (cert.verdict === 'CERTIFIED') return { ok: false, why: 'the verdict is CERTIFIED, nothing to strip' };
  const hard = [...new Set(cert.reasons.map((r) => r.rule))].filter((r) => !STRIPPABLE_RULES.has(r));
  if (hard.length) return { ok: false, why: `${hard.join(', ')} cannot be fixed by deleting a sentence` };
  // A fatal contradiction with no claim is a hard stop: there is a proven-false claim we cannot
  // locate. A soft reason with no claim is merely skipped — another reason may name a locatable one.
  if (cert.reasons.some((r) => r.rule === 'fatal-contradiction' && !r.claimId)) {
    return { ok: false, why: 'a fatal contradiction names no claim' };
  }
  // A fatal contradiction strips exactly as before: only the proven-false claim and its dependents,
  // leaving any soft reason on a KEPT claim for the bar check to weigh (#30). Only when NOTHING was
  // proven false do the soft reasons seed the strip themselves — the unsupported-tail case.
  const fatalIds = cert.reasons.filter((r) => r.rule === 'fatal-contradiction' && r.claimId).map((r) => r.claimId!);
  const refuted = fatalIds.length
    ? [...new Set(fatalIds)]
    : [...new Set(cert.reasons.filter((r) => r.claimId && SOFT_RULES.has(r.rule)).map((r) => r.claimId!))];
  if (!refuted.length) return { ok: false, why: 'no strippable claim names a sentence to delete' };

  /* Everything resting on a refuted claim, transitively, by the certification's own graph — plus the
     checker's own invalidations of it, which name the same claims by the first failed root found. */
  const gone = new Set(refuted);
  for (let grew = true; grew;) {
    grew = false;
    for (const c of cert.claims) {
      if (!gone.has(c.id) && c.dependsOn.some((d) => gone.has(d))) { gone.add(c.id); grew = true; }
    }
  }
  for (const v of cert.invalidated) if (refuted.includes(v.becauseOf)) gone.add(v.claimId);
  return { ok: true, refuted, dependents: [...gone].filter((id) => !refuted.includes(id)) };
}

/* ------------------------------------------------------------------ *
 * Sentences, with their offsets in the body
 * ------------------------------------------------------------------ */

export interface Span { start: number; end: number }

const FENCE = /```[\s\S]*?(?:```|$)/g;
const LIST_MARK = /^[ \t]*(?:[-*+>]|\d+[.)])[ \t]+/;
const MARK_ONLY = /^[ \t]*(?:[-*+>]|\d+[.)])[ \t]*$/;
/**
 * A boundary needs whitespace after it, so a URL ("…/6.4.2/") and a version number ("6.4.2") can
 * never be cut: neither contains a space. Inline code can, so it is masked before boundaries are found.
 */
const NO_SPLIT = /`[^`\n]*`/g;
const BOUNDARY = /[.!?]+["'”’)\]]*(?=\s)/g;
const ABBREV = /^(?:e\.g|i\.e|etc|vs|cf|approx|incl)\.$/i;
/** Titles (Dr./Prof./Mr./Mrs./Ms./St./Jr./Sr.) and dotted initialisms, single-letter (J.) or multi (U.S., a.m.), any case; so "40 ms." still ends. */
const TITLE = /^(?:Dr|Mrs?|Ms|Prof|St|Jr|Sr|\p{L}(?:\.\p{L})*)\.$/u;
/** Only before a number: "No. 5" is an abbreviation, "No. You need…" is a one-word sentence. */
const NUMBERED = /^(?:No|Fig|[Vv]ol)\.$/;
/** An INLINE enumerator ("1.", "2." mid-line, opening a listed item after a colon or a prior boundary):
 *  not a sentence end. A list marker at line start is already stripped by LIST_MARK; this is the mid-line case. */
const ENUM = /^\d+\.$/;

/**
 * A boundary that does not end the sentence: an abbreviation, or a next word starting in lowercase.
 * Only the word before and the character after are read, so a long run of boundaries that do not end
 * a sentence costs each one its own word, not the whole sentence again (100k chars: 8.6 s before).
 */
function continues(line: string, start: number, end: number): boolean {
  let w = end;
  while (w > start && !/[\s(]/.test(line[w - 1]!)) w--;
  let n = end;
  while (n < line.length && /\s/.test(line[n]!)) n++;
  const word = line.slice(w, end), next = line.slice(n, n + 2);
  const before = line.slice(start, w).trim();
  const enumOpener = ENUM.test(word) && (before === '' || before.endsWith(':'));
  return enumOpener || ABBREV.test(word) || TITLE.test(word) || /^\p{Ll}/u.test(next) || (NUMBERED.test(word) && /^\d/.test(next));
}

/** Every sentence in the body, in order. A fenced code block is one unit; a list marker is not prose. */
export function sentenceSpans(body: string): Span[] {
  const out: Span[] = [];
  const push = (s: number, e: number) => {
    while (s < e && /\s/.test(body[s]!)) s++;
    while (e > s && /\s/.test(body[e - 1]!)) e--;
    if (e > s) out.push({ start: s, end: e });
  };
  const prose = (from: number, to: number) => {
    for (let s = from; s <= to;) {
      let e = body.indexOf('\n', s);
      if (e === -1 || e > to) e = to;
      const line = body.slice(s, e);
      const masked = line.replace(NO_SPLIT, (m) => '_'.repeat(m.length));
      let start = LIST_MARK.exec(line)?.[0].length ?? 0;
      for (const m of masked.matchAll(BOUNDARY)) {
        const end = m.index + m[0].length;
        if (m.index < start || continues(masked, start, end)) continue;
        push(s + start, s + end);
        start = end;
      }
      push(s + start, e);
      s = e + 1;
    }
  };
  let pos = 0;
  for (const m of body.matchAll(FENCE)) {
    prose(pos, m.index);
    out.push({ start: m.index, end: m.index + m[0].length });
    pos = m.index + m[0].length;
  }
  prose(pos, body.length);
  return out;
}

/* ------------------------------------------------------------------ *
 * Finding a quote
 * ------------------------------------------------------------------ */

/**
 * Case, runs of whitespace and dashes folded; markdown `*`/backticks and every quote mark dropped, with
 * offsets back. Quote marks go because the claim extractor changes them: in the July log every quote
 * miss was 'not indexed' for "not indexed", or "sticky sidebar" quoted without its marks.
 */
function fold(s: string): { text: string; at: number[] } {
  let text = '';
  const at: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '*' || c === '`' || QUOTE_MARK.test(c)) continue;
    if (/\s/.test(c)) {
      if (text && !text.endsWith(' ')) { text += ' '; at.push(i); }
      continue;
    }
    const f = c === '–' || c === '—' ? '-' : c.toLowerCase();
    text += f.length === 1 ? f : c;
    at.push(i);
  }
  return { text, at };
}

const QUOTE_MARK = /["'‘’“”]/;

/**
 * A quote as searchable fragments: split at any ellipsis, wrapping brackets and end punctuation off.
 * A piece with no letter or digit is dropped; a short one is kept, so planStrip can refuse it.
 */
function fragments(quote: string): string[] {
  return quote.split(/\.{3}|…/)
    .map((f) => fold(f).text.trim().replace(/^[(\[]+|[)\].,;:!?]+$/g, '').trim())
    .filter((f) => /[\p{L}\p{N}]/u.test(f));
}

/** Letters and digits only: what a restatement in other punctuation or spacing still shares. */
const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/**
 * bare(), but keeping each surviving character's index in the source, so a bared match can be read
 * back on its word edges in the source. Mirrors fold's 1:1 rule when lowercasing changes length.
 */
function bareAt(s: string): { text: string; at: number[] } {
  let text = '';
  const at: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (/[^\p{L}\p{N}]/u.test(c)) continue;
    const lc = c.toLowerCase();
    text += lc.length === 1 ? lc : c;
    at.push(i);
  }
  return { text, at };
}

/**
 * A match counts only on a word boundary: no letter, digit or combining mark against either edge, so
 * "utf8" is not found in "utf8mb4". Read in the body itself, where an apostrophe the fold drops
 * ("the server’s") still separates words. Two code units each way, so an astral letter is read whole.
 */
const WORD_END = /[\p{L}\p{N}\p{M}]$/u;
const WORD_START = /^[\p{L}\p{N}\p{M}]/u;
const onWordEdges = (s: string, from: number, to: number) =>
  !WORD_END.test(s.slice(Math.max(0, from - 2), from)) && !WORD_START.test(s.slice(to, to + 2));

/* ------------------------------------------------------------------ *
 * The plan
 * ------------------------------------------------------------------ */

export interface StripInput {
  body: string;
  /** Every certification of this draft, oldest first. Only the LAST one is read. */
  certs: Certification[];
  /** Lines that must survive untouched — the disclosure lines. */
  protect?: readonly string[];
  /** True when this draft was itself cut by a strip. It is never cut again. */
  fromStrip?: boolean;
  /** The publish bar in force (REDBOT_PUBLISH_MIN_VERDICT). Unset, no bar is checked. */
  bar?: StripBar;
  minSentences?: number;
  minKeepRatio?: number;
}

export type StripPlan =
  | { ok: true; body: string; removed: number; quotes: string[] }
  | { ok: false; why: string };

export type StripBar = 'CERTIFIED' | 'ESCALATE' | 'REDDIT' | 'ANY';

/**
 * A reason the strip leaves standing that the bar in force still refuses on, so the
 * re-certification could only end below that bar (#30). A reason on a deleted claim goes with it.
 *
 * Under CERTIFIED every remaining reason refuses. Under ESCALATE only the ones Argus files as REJECT
 * reasons do (src/argus/certify.ts): `no-provenance` always, `overconfident-language` when its claim
 * is falsifiable, and an `invalidated-dependency` resting on a claim nobody refuted. REDDIT and ANY
 * already publish on soft rules, so nothing is predicted there.
 */
export function reasonBelowBar(
  cert: Certification, gone: ReadonlySet<string>, bar: StripBar | undefined
): Certification['reasons'][number] | null {
  if (bar !== 'CERTIFIED' && bar !== 'ESCALATE') return null;
  for (const r of cert.reasons) {
    if (r.claimId && gone.has(r.claimId)) continue;
    if (bar === 'CERTIFIED' || STRIP_RULES.has(r.rule) || r.rule === 'no-provenance') return r;
    const claim = cert.claims.find((c) => c.id === r.claimId);
    if (r.rule === 'overconfident-language' && claim && FALSIFIABLE_TYPES.has(claim.type)) return r;
  }
  return null;
}

export function planStrip(input: StripInput): StripPlan {
  const no = (why: string): StripPlan => ({ ok: false, why });
  if (input.fromStrip) return no('this draft is already the product of a strip');
  const cert = input.certs[input.certs.length - 1];
  const e = stripEligibility(cert);
  if (!e.ok) return no(e.why);
  const standing = reasonBelowBar(cert!, new Set([...e.refuted, ...e.dependents]), input.bar);
  if (standing) {
    return no(`under the ${input.bar} bar the shorter reply would still carry ${standing.rule}` +
      `${standing.claimId ? ` on claim ${standing.claimId}` : ''}, so its certification could only refuse again`);
  }

  const { body } = input;
  const spans = sentenceSpans(body);
  const folded = fold(body);
  const guarded = new Set<Span>();
  for (const line of input.protect ?? []) {
    for (let i = body.indexOf(line); line && i !== -1; i = body.indexOf(line, i + 1)) {
      for (const s of spans) if (s.start < i + line.length && i < s.end) guarded.add(s);
    }
  }

  const doomed = new Set<Span>();
  const quotes: string[] = [];
  const refutedFragments: string[] = [];
  for (const id of [...e.refuted, ...e.dependents]) {
    const claim = cert!.claims.find((c) => c.id === id);
    const frags = claim ? fragments(claim.sourceQuote) : [];
    if (!frags.length) return no(`quote of claim ${id} not found in the body: it is missing or holds no words`);
    /* The long pieces locate and doom the sentences; each must be found at least once. */
    const claimDoomed = new Set<Span>();
    for (const f of frags) {
      if (f.length < MIN_QUOTE) continue;
      let found = 0;
      for (let i = folded.text.indexOf(f); i !== -1; i = folded.text.indexOf(f, i + 1)) {
        const from = folded.at[i]!, to = folded.at[i + f.length - 1]! + 1;
        if (!onWordEdges(body, from, to)) continue;
        for (const s of spans) {
          if (s.start < to && from < s.end) { doomed.add(s); claimDoomed.add(s); found++; }
        }
      }
      if (!found) return no(`quote of claim ${id} not found in the body: "${claim!.sourceQuote.slice(0, 80)}"`);
    }
    /* A short piece matches too much of any body to locate a sentence on its own, so it never seeds a
       deletion (#30). It is safe ONLY when its text already lies inside a sentence a long sibling piece
       doomed: then it is redundant, removed with that sentence and adding nothing. A short piece that
       would reach a sentence no long piece named still refuses — we cannot place it without over-matching. */
    for (const f of frags) {
      if (f.length >= MIN_QUOTE) continue;
      let covered = false;
      for (let i = folded.text.indexOf(f); i !== -1 && !covered; i = folded.text.indexOf(f, i + 1)) {
        const from = folded.at[i]!, to = folded.at[i + f.length - 1]! + 1;
        if (!onWordEdges(body, from, to)) continue;
        if ([...claimDoomed].some((s) => s.start <= from && to <= s.end)) covered = true;
      }
      if (!covered) {
        return no(`quote of claim ${id} has a piece too short to locate ("${f}"): "${claim!.sourceQuote.slice(0, 80)}"`);
      }
    }
    if (e.refuted.includes(id)) refutedFragments.push(...frags);
    if (!quotes.includes(claim!.sourceQuote)) quotes.push(claim!.sourceQuote);
  }
  if ([...doomed].some((s) => guarded.has(s))) return no('it would remove the disclosure line');

  /* Delete back to front so earlier offsets stay valid. A sentence takes the spaces after it on its
     line with it; a line left holding only a list marker goes, and blank runs fold to one. */
  let out = body;
  for (const s of [...doomed].sort((a, b) => b.start - a.start)) {
    let end = s.end;
    while (end < out.length && (out[end] === ' ' || out[end] === '\t')) end++;
    out = out.slice(0, s.start) + out.slice(end);
  }
  out = out.split('\n').filter((l) => !MARK_ONLY.test(l)).map((l) => l.trimEnd())
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();

  /* The net for a restatement the located deletion missed: letters and digits only, so a restatement in
     other punctuation or spacing ("set max-allowed-packet to 64 M") is still caught. But read back on the
     source's word edges, so a refuted phrase surviving only INSIDE a larger word of a kept sentence
     ("set the charset to utf8" inside "utf8mb4") no longer refuses and aborts the whole strip (#30
     finding 2) - that would leave the refuted claim in the draft. Reuses onWordEdges, the same guard the
     locating search above uses. */
  const outBare = bareAt(out);
  for (const f of refutedFragments) {
    const fb = bare(f);
    if (!fb) continue;
    for (let i = outBare.text.indexOf(fb); i !== -1; i = outBare.text.indexOf(fb, i + 1)) {
      const from = outBare.at[i]!, to = outBare.at[i + fb.length - 1]! + 1;
      if (onWordEdges(out, from, to)) {
        return no(`the refuted claim is still in the body after deletion: "${f.slice(0, 80)}"`);
      }
    }
  }
  for (const line of input.protect ?? []) {
    if (line && body.includes(line) && !out.includes(line)) return no('it would remove the disclosure line');
  }
  const minSentences = input.minSentences ?? MIN_SENTENCES;
  const minKeepRatio = input.minKeepRatio ?? MIN_KEEP_RATIO;
  const left = sentenceSpans(out).filter((s) => !(input.protect ?? []).some((p) => p && out.slice(s.start, s.end).includes(p))).length;
  if (left < minSentences) return no(`only ${left} sentence(s) would be left (the floor is ${minSentences})`);
  if (out.length < minKeepRatio * body.trim().length) {
    return no(`only ${Math.floor((100 * out.length) / body.trim().length)}% of the original length would be left (the floor is ${Math.round(100 * minKeepRatio)}%)`);
  }
  return { ok: true, body: out, removed: doomed.size, quotes };
}
