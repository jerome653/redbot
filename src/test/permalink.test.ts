import test from 'node:test';
import assert from 'node:assert/strict';
import { redditPostId } from '../reddit/permalink.js';

// redditPostId keys on the /comments/<id>/ path only, so these use neutral hosts and relative
// hrefs deliberately: the host is irrelevant to the id, and that is the point being asserted.
test('redditPostId: the /comments/<id>/ segment, from a full permalink', () => {
  assert.equal(redditPostId('https://reddit.example/r/Wordpress/comments/1v7kvj2/a_title/'), '1v7kvj2');
});

test('redditPostId: the same id from a listing href (relative, no slug, no trailing slash)', () => {
  assert.equal(redditPostId('/r/Wordpress/comments/1v7kvj2'), '1v7kvj2');
});

test('redditPostId: case-insensitive, lowercased', () => {
  assert.equal(redditPostId('/r/X/Comments/ABC123/t/'), 'abc123');
});

test('redditPostId: null when the url is not a comments permalink', () => {
  assert.equal(redditPostId('https://reddit.example/r/Wordpress/'), null);
  assert.equal(redditPostId('/user/someone/'), null);
  assert.equal(redditPostId(''), null);
});

test('redditPostId: a listing href and the settled permalink for the same post give the same id', () => {
  const href = '/r/Wordpress/comments/1v7kvj2';
  const settled = 'https://reddit.example/r/Wordpress/comments/1v7kvj2/full_slug_here/';
  assert.equal(redditPostId(href), redditPostId(settled));
});
