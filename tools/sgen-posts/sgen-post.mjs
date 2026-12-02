#!/usr/bin/env node
/**
 * One disclosed SGEN post a day to r/sgencms, from an SGEN-role account.
 *
 * Jerome, 2 Dec 2026: "2 under sgen - 4 to support it then the rest we grow outside sgen", then
 * "approve- build the automation - it starts now" (after the hand-sent benchmark post).
 *
 * WHAT IT POSTS: the next sgen.com blog article not yet in the ledger. Title = the article's h1.
 * Body = the article's own opening paragraphs (SGEN's published words, not generated text), a
 * link to the article, and `brand.disclosureLine`. It must pass `postJobLintRefusal`, the lint
 * every queued post passes (src/runners.ts).
 *
 * WHAT STOPS IT, each logged:
 *   - outside SGEN_POST_HOURS (Asia/Manila, default 21-24);
 *   - every account in SGEN_POST_ACCOUNTS is at ceiling 0, already posted today, or held by
 *     health (Stop, or a removal cooldown: the same brake the auto cycle uses);
 *   - no article left that is not in the ledger.
 *
 * DUPLICATES: the article is written to the ledger as `attempting` BEFORE the send. Only a send
 * that never started (the console was busy) removes it again; a send that started and failed
 * stays `failed` and is never retried automatically, because it may have landed.
 *
 * SENDING: through the console's own /api/publish-post (127.0.0.1), which runs one action at a
 * time and refuses while the rotation holds the account. `confirm: SEND` there carries Jerome's
 * standing approval above, and the reason recorded in decisions.jsonl says so.
 *
 * Usage: node tools/sgen-posts/sgen-post.mjs [--dry-run]
 */
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ZONE = 'Asia/Manila';
const UA = 'SGEN-RedBot/1.0 (sgen.com owner; daily r/sgencms post)';

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: String.fromCharCode(39), nbsp: ' ', mdash: '—', ndash: '–',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…'
};

function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z0-9]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

const text = (html) => decode(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

/** A clause dash is refused by the linter (src/disclosure.ts CLAUSE_DASH); a comma reads the same. */
const undash = (s) => s.replace(/\s*—\s*/g, ', ').replace(/\s–\s/g, ', ').replace(/,\s*,/g, ',');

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
      kept.push(end > 80 ? cut.slice(0, end + 1) : cut.trimEnd() + '…');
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

/** Has this account posted or attempted an SGEN post on today's Manila date? */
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

/* ------------------------------------------------------------------ runtime ------ */

const LEDGER = join(ROOT, 'data', 'sgen-posts.json');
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

  const { config } = await import(join(ROOT, 'dist', 'config.js'));
  const { postJobLintRefusal } = await import(join(ROOT, 'dist', 'runners.js'));
  const { health } = await import(join(ROOT, 'dist', 'health.js'));
  const { removalBrake } = await import(join(ROOT, 'dist', 'commands', 'auto.js'));
  const { DatabaseSync } = await import('node:sqlite');

  const wanted = String(process.env.SGEN_POST_ACCOUNTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!wanted.length) return log('SGEN_POST_ACCOUNTS is empty, nothing to do');
  const db = new DatabaseSync(join(ROOT, 'data', 'redbot.db'), { readOnly: true });
  const ceiling = db.prepare('select daily_ceiling c from accounts where handle = ?');
  const ledger = readLedger();

  let account = null;
  for (const h of wanted) {
    const row = ceiling.get(h);
    if (!row || !(row.c > 0)) { log(`${h}: ceiling 0 or unknown, skipped`); continue; }
    if (postedToday(ledger, h)) { log(`${h}: already posted today`); continue; }
    const brake = removalBrake(await health(h));
    if (brake) { log(`${h}: held by health: ${brake}`); continue; }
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
    const res = await fetch(`http://127.0.0.1:${process.env.REDBOT_CONSOLE_PORT || 40547}/api/publish-post`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(900_000),
      body: JSON.stringify({
        account, subreddit: 'sgencms', title: post.title, body: post.body, confirm: 'SEND',
        reason: 'standing approval, Jerome 2026-12-02 "approve- build the automation - it starts now" (tools/sgen-posts)'
      })
    }).then((r) => r.json()).catch((e) => ({ ok: false, error: String(e.message || e) }));

    /* The console returns a numeric `code` only once the post command actually ran. */
    const started = res.ok || typeof res.code === 'number';
    if (!started) {
      ledger.posts = ledger.posts.filter((p) => p !== entry);
      writeLedger(ledger);
      return log(`not started, will retry next run: ${res.error}`);
    }
    const permalink = /Posted\s+\S+\s+(https:\/\/www\.reddit\.com\/r\/\S+)/.exec(res.output || '')?.[1] ?? null;
    entry.status = res.ok && res.code === 0 && permalink ? 'posted' : 'failed';
    entry.permalink = permalink;
    if (entry.status === 'failed') entry.detail = String(res.error || res.output || '').slice(-400);
    writeLedger(ledger);
    return log(`${entry.status}: ${account} ${url} ${permalink ?? ''}`);
  }
  log('three articles in a row were refused by the lint; stopping for today');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { log('error:', (e && e.stack) || e); process.exitCode = 1; });
}
