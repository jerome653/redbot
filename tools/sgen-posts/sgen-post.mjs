#!/usr/bin/env node
/**
 * One disclosed SGEN post a day to r/sgencms, from an SGEN-role account (owner's decision,
 * 2 Dec 2026, after a hand-approved benchmark post).
 *
 * WHAT IT POSTS: the next sgen.com blog article not yet in the ledger. Title = the article's h1.
 * Body = the article's own opening paragraphs (SGEN's published words, not generated text), a
 * link to the article, and `brand.disclosureLine`. It must pass `postJobLintRefusal`, the lint
 * every queued post passes (src/runners.ts).
 *
 * WHAT STOPS IT, each logged:
 *   - outside SGEN_POST_HOURS (Asia/Manila, default 21-24);
 *   - every account in SGEN_POST_ACCOUNTS is at ceiling 0, already posted or attempted today, or
 *     held by health (`holdReason`: Stop, a removal cooldown, or any verdict with mayPublish
 *     false, which covers rate-limit and ceiling cooldowns);
 *   - the console is not answering;
 *   - another run holds the lock;
 *   - no article left that is not in the ledger.
 *
 * DUPLICATES: the article is written to the ledger as `attempting` BEFORE the send. Only a
 * console answer that proves the post command never started (`sendOutcome` = not-started: an
 * HTTP answer with neither `code` nor `output`) takes it back. A run that started, was killed,
 * timed out, or whose answer never arrived stays in the ledger and is never retried
 * automatically, because it may have landed.
 *
 * SENDING: through the console's own /api/publish-post (127.0.0.1), which runs one action at a
 * time and refuses while the rotation holds the account. `confirm: SEND` there carries the
 * owner's standing approval, and the reason recorded in decisions.jsonl says so.
 *
 * Usage: node tools/sgen-posts/sgen-post.mjs [--dry-run]
 */
import { readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ZONE = 'Asia/Manila';
const UA = 'SGEN-RedBot/1.0 (sgen.com owner; daily r/sgencms post)';
const APOS = String.fromCharCode(39);
const EMDASH = String.fromCharCode(0x2014);
const ENDASH = String.fromCharCode(0x2013);

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: APOS, nbsp: ' ', mdash: EMDASH, ndash: ENDASH,
  rsquo: String.fromCharCode(0x2019), lsquo: String.fromCharCode(0x2018),
  rdquo: String.fromCharCode(0x201d), ldquo: String.fromCharCode(0x201c), hellip: String.fromCharCode(0x2026)
};

function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z0-9]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

const text = (html) => decode(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

/** A clause dash is refused by the linter (src/disclosure.ts CLAUSE_DASH); a comma reads the same. */
const undash = (s) => s.split(EMDASH).map((x) => x.trim()).join(', ')
  .split(` ${ENDASH} `).join(', ').replace(/,\s*,/g, ',');

/** Article links on the blog index, absolute, de-duplicated, in page order. */
export function articleUrls(indexHtml, origin = 'https://sgen.com') {
  const out = [];
  for (const m of indexHtml.matchAll(/href="((?:https?:\/\/(?:www\.)?sgen\.com)?\/blog\/[a-z0-9-]+)\/?"/gi)) {
    const url = origin + m[1].replace(/^https?:\/\/(?:www\.)?sgen\.com/i, '');
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/** Title + body from an article page, or { error }. */
export function buildPost(html, url, { budget = 900, disclosure } = {}) {
  const line = disclosure ?? 'Disclosure: I work on SGEN.';
  const clean = html.replace(/<(script|style|nav|footer|header|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(clean);
  if (!h1) return { error: 'no h1 on the page' };
  const title = undash(text(h1[1]));
  if (!title) return { error: 'empty h1' };
  const paras = [...clean.slice(h1.index).matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => undash(text(m[1]))).filter((p) => p.length >= 80);
  if (!paras.length) return { error: 'no paragraph of 80+ characters after the h1' };
  const kept = [];
  let used = 0;
  for (const p of paras) {
    if (kept.length && used + p.length > budget) break;
    if (!kept.length && p.length > budget) {
      const cut = p.slice(0, budget);
      const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
      kept.push(end > 80 ? cut.slice(0, end + 1) : cut.trimEnd() + '...');
      break;
    }
    kept.push(p);
    used += p.length;
    if (used >= 350) break;
  }
  const body = `${kept.join('\n\n')}\n\nThe full article: ${url}\n\n${line}`;
  return { title, body };
}

/** The first article not already in the ledger, whatever its state there. */
export function pickNext(urls, ledger) {
  const seen = new Set((ledger.posts || []).map((p) => p.url));
  return urls.find((u) => !seen.has(u)) ?? null;
}

const dayIn = (d, zone = ZONE) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/** Has this account posted, attempted, or failed an SGEN post on today's Manila date? */
export function postedToday(ledger, account, now = new Date()) {
  const today = dayIn(now);
  return (ledger.posts || []).some((p) => p.account === account && p.at && dayIn(new Date(p.at)) === today
    && p.status !== 'skipped-lint');
}

/** "HH-HH" (end exclusive, 24 allowed) in Manila time. */
export function inHours(spec, now = new Date()) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(String(spec).trim());
  if (!m) return false;
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', hourCycle: 'h23' }).format(now));
  return h >= Number(m[1]) && h < Number(m[2]);
}

/**
 * Why health holds this account, or null. `removalBrake` is the auto cycle's own brake (Stop and
 * removal cooldown); any other verdict that says mayPublish false (rate-limit or ceiling
 * cooldown) holds too, because `redbot post` itself only prints health (src/commands/post.ts).
 */
export function holdReason(verdict, removalBrake, now = new Date()) {
  const brake = removalBrake(verdict, now);
  if (brake) return brake;
  if (verdict && verdict.mayPublish === false) return `health ${verdict.state}: ${verdict.reasons?.[0] ?? 'may not publish'}`;
  return null;
}

/**
 * What the console's answer proves.
 *   not-started  an HTTP answer with neither `code` nor `output`: a refusal before the console
 *                reserved its run slot (busy, loop hold, bad request). Safe to retry.
 *   posted       the command ran, exited 0, and printed the permalink.
 *   failed       the command ran (it has `code` or `output`, null code included: killed).
 *   unknown      no HTTP answer (timeout, console died). The post may have landed.
 */
export function sendOutcome(answer) {
  if (!answer || answer.transport) return { status: 'unknown', permalink: null };
  const ran = Object.prototype.hasOwnProperty.call(answer, 'code') || Object.prototype.hasOwnProperty.call(answer, 'output');
  if (!ran) return { status: 'not-started', permalink: null };
  const permalink = /Posted\s+\S+\s+(https:\/\/www\.reddit\.com\/r\/\S+)/.exec(answer.output || '')?.[1] ?? null;
  return { status: answer.ok && answer.code === 0 && permalink ? 'posted' : 'failed', permalink };
}

/**
 * Why an account's daily_ceiling row stops the SGEN post, or null when it may post.
 *
 * NULL is NOT "unknown": src/db/ceilings.ts graduates a mature stage pin 3 -> NULL so the account
 * rides the global cap, and src/window.ts dailyCeilingFor reads a non-integer ceiling as that cap.
 * Treating NULL as 0 here skipped every graduated SGEN account (ethanwebspace14, karma 17, from
 * 3 Dec). Only an explicit 0 (or below) parks an account; a missing row is unknown.
 */
export function ceilingSkip(row) {
  if (!row) return 'account unknown';
  if (row.c === null || row.c === undefined) return null;
  return row.c > 0 ? null : 'ceiling 0';
}

/** An exclusive lock file; a lock older than `staleMs` is taken over. Returns a release fn or null. */
export function takeLock(path, staleMs = 45 * 60_000, now = Date.now()) {
  try {
    if (existsSync(path) && now - statSync(path).mtimeMs > staleMs) unlinkSync(path);
  } catch { /* someone else removed it */ }
  try {
    const fd = openSync(path, 'wx');
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    return () => { try { unlinkSync(path); } catch { /* already gone */ } };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ runtime ------ */

const LEDGER = join(ROOT, 'data', 'sgen-posts.json');
const LOCK = join(ROOT, 'data', 'sgen-posts.lock');
const log = (...a) => console.log(`[sgen-post ${new Date().toISOString()}]`, ...a);

function readLedger() {
  return existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) : { posts: [] };
}
function writeLedger(l) {
  const tmp = `${LEDGER}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(l, null, 2) + '\n', 'utf8');
  renameSync(tmp, LEDGER);
}

async function get(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.text();
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  const hours = process.env.SGEN_POST_HOURS || '21-24';
  if (!dry && !inHours(hours)) return log(`outside ${hours} ${ZONE}, nothing to do`);
  const wanted = String(process.env.SGEN_POST_ACCOUNTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!wanted.length) return log('SGEN_POST_ACCOUNTS is empty, nothing to do');

  const base = `http://127.0.0.1:${process.env.REDBOT_CONSOLE_PORT || 40547}`;
  if (!dry) {
    const up = await fetch(base + '/', { signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);
    if (!up) return log(`the console at ${base} is not answering, nothing to do`);
  }

  const release = dry ? () => {} : takeLock(LOCK);
  if (!release) return log('another run holds the lock, nothing to do');
  try {
    await run({ dry, wanted, base });
  } finally {
    release();
  }
}

async function run({ dry, wanted, base }) {
  const { config } = await import(join(ROOT, 'dist', 'config.js'));
  const { postJobLintRefusal } = await import(join(ROOT, 'dist', 'runners.js'));
  const { health } = await import(join(ROOT, 'dist', 'health.js'));
  const { removalBrake } = await import(join(ROOT, 'dist', 'commands', 'auto.js'));
  const { DatabaseSync } = await import('node:sqlite');

  const db = new DatabaseSync(join(ROOT, 'data', 'redbot.db'), { readOnly: true });
  const ceiling = db.prepare('select daily_ceiling c from accounts where handle = ?');
  const ledger = readLedger();

  let account = null;
  for (const h of wanted) {
    const skip = ceilingSkip(ceiling.get(h));
    if (skip) { log(`${h}: ${skip}, skipped`); continue; }
    if (postedToday(ledger, h)) { log(`${h}: already posted or attempted today`); continue; }
    const hold = holdReason(await health(h), removalBrake);
    if (hold) { log(`${h}: held by health: ${hold}`); continue; }
    account = h;
    break;
  }
  db.close();
  if (!account) return log('no SGEN account may post now');

  const urls = articleUrls(await get('https://sgen.com/blog'));
  for (let tries = 0; tries < 3; tries++) {
    const url = pickNext(urls, ledger);
    if (!url) return log(`no new article (${urls.length} on the index, all in the ledger)`);
    const post = buildPost(await get(url), url, { disclosure: config.brand.disclosureLine });
    const refusal = post.error ?? postJobLintRefusal(post.title, post.body);
    if (refusal) {
      log(`${url}: skipped, ${refusal}`);
      ledger.posts.push({ url, account, status: 'skipped-lint', reason: refusal, at: new Date().toISOString() });
      if (!dry) writeLedger(ledger);
      continue;
    }
    if (dry) return log(`DRY RUN as ${account} to r/sgencms\n--- ${post.title}\n${post.body}\n---`);

    const entry = { url, account, title: post.title, status: 'attempting', at: new Date().toISOString() };
    ledger.posts.push(entry);
    writeLedger(ledger);
    /* Longer than the console's own 20-minute run limit, so its answer arrives first. */
    const answer = await fetch(`${base}/api/publish-post`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(25 * 60_000),
      body: JSON.stringify({
        account, subreddit: 'sgencms', title: post.title, body: post.body, confirm: 'SEND',
        reason: 'standing owner approval 2026-12-02 for the daily disclosed post (tools/sgen-posts)'
      })
    }).then((r) => r.json()).catch((e) => ({ transport: String(e.message || e) }));

    const out = sendOutcome(answer);
    if (out.status === 'not-started') {
      ledger.posts = ledger.posts.filter((p) => p !== entry);
      writeLedger(ledger);
      return log(`not started, will retry next run: ${answer.error}`);
    }
    entry.status = out.status;
    entry.permalink = out.permalink;
    if (out.status !== 'posted') entry.detail = String(answer.transport || answer.error || answer.output || '').slice(-400);
    writeLedger(ledger);
    return log(`${entry.status}: ${account} ${url} ${out.permalink ?? ''}`);
  }
  log('three articles in a row were refused by the lint; stopping for today');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { log('error:', (e && e.stack) || e); process.exitCode = 1; });
}
