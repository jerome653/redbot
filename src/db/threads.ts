/**
 * threads — threads + thread_comments.
 *
 * Upsert by id, newest wins, which is the contract saveThreads has always had.
 * Comments are replaced rather than merged: they have no stable
 * Reddit id in the collected shape (src/types.ts:18), so their only identity is their
 * position in the list, and merging two lists by position would silently interleave
 * two different readings of the same thread.
 */
import type { Db } from '../db.js';
import type { Thread, Comment } from '../types.js';
import { redditPostId } from '../reddit/permalink.js';

interface ThreadRow {
  id: string;
  permalink: string;
  title: string;
  subreddit: string;
  author: string | null;
  upvotes: number | null;
  comment_count: number | null;
  age_text: string | null;
  age_minutes: number | null;
  body: string | null;
  collected_at: Date;
  source: 'read' | 'search';
  query: string | null;
}

interface CommentRow {
  thread_id: string;
  author: string | null;
  body: string;
  depth: number;
}

export async function upsertThreads(db: Db, threads: Thread[]): Promise<number> {
  for (const t of threads) {
    await db.query(
      `INSERT INTO threads
         (id, permalink, title, subreddit, author, upvotes, comment_count,
          age_text, age_minutes, body, collected_at, source, query)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (id) DO UPDATE SET
         permalink     = EXCLUDED.permalink,
         title         = EXCLUDED.title,
         subreddit     = EXCLUDED.subreddit,
         author        = EXCLUDED.author,
         upvotes       = EXCLUDED.upvotes,
         comment_count = EXCLUDED.comment_count,
         age_text      = EXCLUDED.age_text,
         age_minutes   = EXCLUDED.age_minutes,
         body          = EXCLUDED.body,
         collected_at  = EXCLUDED.collected_at,
         source        = EXCLUDED.source,
         query         = EXCLUDED.query`,
      [
        t.id, t.permalink, t.title, t.subreddit, t.author, t.upvotes, t.commentCount,
        t.ageText, t.ageMinutes, t.body, t.collectedAt, t.source, t.query ?? null
      ]
    );

    await db.query('DELETE FROM thread_comments WHERE thread_id = $1', [t.id]);
    for (const [i, cm] of (t.comments ?? []).entries()) {
      await db.query(
        `INSERT INTO thread_comments (thread_id, position, author, body, depth)
         VALUES ($1,$2,$3,$4,$5)`,
        [t.id, i, cm.author, cm.body, cm.depth]
      );
    }
  }
  return threads.length;
}

/**
 * Threads, with their comments.
 *
 * `ids` narrows BOTH queries. Without it this is two full table scans, and the comments one is
 * the heavier of the pair — a collected thread carries every comment redbot read on it, so the
 * child table outgrows the parent by an order of magnitude. The console only ever needs the
 * threads behind the drafts on one page, and passing the ids is what keeps that true of the
 * work as well as of the answer.
 */
/**
 * How many threads are collected. A COUNT, not `loadThreadsFromDb(db).length`.
 *
 * MEASURED 2026-10-17 against a database seeded to one year of collection at this install's own
 * rate (12.3 threads and 102.6 comments per cycle, 12 cycles a day -> 53,688 threads / 429,504
 * comments):
 *
 *     loadThreadsFromDb(db)    2,044 ms   366 MB heap
 *     SELECT count(*)              1 ms
 *
 * `src/commands/auto.ts` called `(await loadThreads()).length` TWICE per cycle — once before
 * collecting and once after — purely to subtract the two and report how many threads were added.
 * Two full corpus loads, both discarded, for one integer. The two values are identical by
 * definition, so this is a 2000x substitution with no change in meaning.
 */
export async function countThreadsInDb(db: Db): Promise<number> {
  const r = await db.query<{ n: number }>('SELECT count(*) AS n FROM threads');
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Reddit post id -> the most recent `collected_at` for it, in epoch ms, for every thread in the
 * corpus. Two columns, no comment rows, no JSON deserialisation: the cost profile of
 * `countThreadsInDb`, not `loadThreadsFromDb` (which is 2,044 ms / 366 MB at a year — see above).
 *
 * `read` uses this to skip a listing link whose thread is already collected and still fresh,
 * instead of opening its page again. Keyed on the `/comments/<id>/` id (src/reddit/permalink.ts),
 * not `threadId()`, because the listing href and the stored permalink hash differently; the
 * `/comments/` id is the one key that survives the open.
 */
export async function collectedRedditFreshnessInDb(db: Db): Promise<Map<string, number>> {
  const r = await db.query<{ permalink: string; collected_at: string | Date }>(
    'SELECT permalink, collected_at FROM threads'
  );
  const fresh = new Map<string, number>();
  for (const row of r.rows) {
    const id = redditPostId(row.permalink);
    if (!id) continue;
    const ms = row.collected_at instanceof Date ? row.collected_at.getTime() : Date.parse(String(row.collected_at));
    if (Number.isNaN(ms)) continue;
    const prev = fresh.get(id);
    if (prev === undefined || ms > prev) fresh.set(id, ms);
  }
  return fresh;
}

/**
 * `excludeRetired` leaves out the threads `thread_retirement` names (0025).
 *
 * Off by default, deliberately: every surface that REPORTS on the corpus — the console, the
 * reports, doctor — must keep seeing the whole of it, because retiring a thread archives it
 * rather than deleting it. Only the stages that would spend work re-reading the backlog pass
 * it, which is the opportunity scan and the draft pick. Measured 2026-11-04: 1,274 of 1,913
 * threads are over a week old with nothing ever drafted from them, and the scan re-read all of
 * them every cycle.
 *
 * Applied to BOTH queries, not just the parent one. The comments query is the heavier of the
 * pair — a collected thread carries every comment redbot read on it — so filtering only the
 * threads would leave the expensive half of the work exactly where it was.
 */
export async function loadThreadsFromDb(
  db: Db, ids?: string[], opts: { excludeRetired?: boolean } = {}
): Promise<Thread[]> {
  if (ids && !ids.length) return [];
  const live = opts.excludeRetired
    ? 'NOT EXISTS (SELECT 1 FROM thread_retirement r WHERE r.thread_id = $$ID$$)' : '';
  const clause = (idCol: string, byId: string): string => {
    const parts = [ids ? byId : '', live.replace('$$ID$$', idCol)].filter(Boolean);
    return parts.length ? `WHERE ${parts.join(' AND ')}` : '';
  };
  /* FULLY QUALIFIED ON PURPOSE. `thread_retirement` has a column called `thread_id` too, so a
     bare `thread_id` inside the subquery resolves to the SUBQUERY's own column: the correlation
     collapses to `r.thread_id = r.thread_id`, true for every row, and the comments query then
     returns NOTHING as soon as one thread is retired. Measured on node:sqlite — the bare form
     returned 0 of 2 comment rows, the qualified form the correct 1. */
  const where = clause('threads.id', 'threads.id IN (SELECT j.value FROM json_each($1) j)');
  const commentWhere = clause(
    'thread_comments.thread_id',
    'thread_comments.thread_id IN (SELECT j.value FROM json_each($1) j)');
  const params = ids ? [JSON.stringify(ids)] : [];

  const t = await db.query<ThreadRow>(
    `SELECT id, permalink, title, subreddit, author, upvotes, comment_count,
            age_text, age_minutes, body, collected_at, source, query
       FROM threads ${where} ORDER BY collected_at DESC, id`,
    params
  );
  const cm = await db.query<CommentRow>(
    `SELECT thread_id, author, body, depth
       FROM thread_comments ${commentWhere} ORDER BY thread_id, position`,
    params
  );

  const byThread = new Map<string, Comment[]>();
  for (const row of cm.rows) {
    const list = byThread.get(row.thread_id) ?? [];
    list.push({ author: row.author, body: row.body, depth: row.depth });
    byThread.set(row.thread_id, list);
  }

  return t.rows.map((r) => {
    const out: Thread = {
      id: r.id,
      permalink: r.permalink,
      title: r.title,
      subreddit: r.subreddit,
      author: r.author,
      upvotes: r.upvotes,
      commentCount: r.comment_count,
      ageText: r.age_text,
      ageMinutes: r.age_minutes,
      body: r.body,
      comments: byThread.get(r.id) ?? [],
      collectedAt: r.collected_at.toISOString(),
      source: r.source
    };
    if (r.query !== null) out.query = r.query;
    return out;
  });
}

export async function countThreads(db: Db): Promise<number> {
  const r = await db.query<{ n: number }>('SELECT count(*) AS n FROM threads');
  return Number(r.rows[0]?.n ?? 0);
}

