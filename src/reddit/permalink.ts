/**
 * The stable Reddit post id in a permalink: the `/comments/<id>/` segment.
 *
 * It is present and identical in BOTH a listing href (what `collectPermalinks` scrapes) and the
 * permalink the opened page finally settles on (what gets stored). `store.ts threadId()` cannot
 * be used to recognise a thread before opening it: it is a sha1 of the NORMALISED permalink, and
 * the listing href and the settled permalink differ (slug, query, trailing slash), so their
 * hashes differ. The `/comments/<id>/` id does not — so this is what a pre-open "do we already
 * have this thread" check keys on.
 *
 * Null when the url is not a comments permalink (a profile post, an ad, a malformed href): the
 * caller opens those, failing safe toward collecting rather than skipping.
 */
export function redditPostId(url: string): string | null {
  const m = /\/comments\/([a-z0-9]+)/i.exec(url);
  return m ? m[1]!.toLowerCase() : null;
}
