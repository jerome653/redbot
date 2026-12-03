import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { selectSignedOutVector, planAnonObservation } from '../commands/observe.js';
import type { VisibilityResult } from '../reddit/visibility.js';
import { config } from '../config.js';

/**
 * WHAT THIS PINS: the selection + mapping that wire the previously-dead `checkAnonymousVisibility`
 * into observe's signed-out vector (src/commands/observe.ts, src/reddit/visibility.ts, src/config.ts).
 *
 * The end-to-end signed-out read against reddit.com is UNTESTABLE here — the cardinal IP is blocked
 * by Reddit and nothing in this suite may touch the network — so the two pure seams the wiring turns
 * on are pinned instead: WHICH signed-out browser is chosen, and HOW a clean-profile reading maps to
 * observation kinds. The I/O between them (attach, recordObservation) is exercised live on cardinal.
 */

describe('selectSignedOutVector: the clean-profile Chrome is used only when configured AND up', () => {
  test('unset endpoint falls back to the in-browser context (the pre-wiring behaviour)', () => {
    assert.equal(selectSignedOutVector(null, false), 'in-browser-context');
    assert.equal(selectSignedOutVector(null, true), 'in-browser-context');
  });
  test('configured but not reachable falls back too — a missing sidecar is a non-regression', () => {
    assert.equal(selectSignedOutVector('http://127.0.0.1:9444', false), 'in-browser-context');
  });
  test('configured and reachable selects the clean-profile vector', () => {
    assert.equal(selectSignedOutVector('http://127.0.0.1:9444', true), 'anon-clean-profile');
  });
});

const base = (o: Partial<VisibilityResult>): VisibilityResult => ({
  visible: false, wasAnonymous: true, observed: '', clearedAfterSeconds: 3, ...o
});

describe('planAnonObservation: a clean-profile reading maps to the right observation kind', () => {
  test('visible -> reply-visible-signed-out (value true)', () => {
    const p = planAnonObservation(base({
      visible: true,
      observed: 'the comment is present and readable for a signed-out reader'
    }));
    assert.deepEqual(p, {
      recordable: true, visibilityKind: 'reply-visible-signed-out', value: true, removed: false
    });
  });

  test('absent -> reply-absent-signed-out (value false, not a removal)', () => {
    const p = planAnonObservation(base({
      visible: false,
      observed: 'the comment is absent for a signed-out reader — shadow removal, or it never landed publicly'
    }));
    assert.deepEqual(p, {
      recordable: true, visibilityKind: 'reply-absent-signed-out', value: false, removed: false
    });
  });

  test('present-but-removed -> reply-absent-signed-out AND flagged for reply-marked-removed', () => {
    const p = planAnonObservation(base({
      visible: false,
      observed: 'the comment renders as removed/deleted for a signed-out reader'
    }));
    assert.deepEqual(p, {
      recordable: true, visibilityKind: 'reply-absent-signed-out', value: false, removed: true
    });
  });

  test('reader was NOT anonymous -> nothing recorded (clean-profile UNAVAILABLE)', () => {
    const p = planAnonObservation({
      visible: false, wasAnonymous: false,
      observed: 'the "anonymous" browser was signed in — this profile is not clean'
    });
    assert.equal(p.recordable, false);
    assert.equal(p.visibilityKind, null);
    assert.equal(p.removed, false);
  });

  test('interstitial never cleared -> unestablished, nothing recorded (no false absence)', () => {
    const p = planAnonObservation({
      visible: false, wasAnonymous: true, clearedAfterSeconds: undefined,
      observed: "Reddit's verification page never cleared within 30s — visibility is unestablished, NOT disproven"
    });
    assert.equal(p.recordable, false);
    assert.equal(p.visibilityKind, null);
  });
});

describe('config.anonBrowser: unset is null, a loopback value is returned, non-loopback is refused', () => {
  test('unset REDBOT_ANON_CDP resolves to null, not a throw', () => {
    delete process.env.REDBOT_ANON_CDP;
    assert.equal(config.anonBrowser.cdpEndpoint, null);
  });
  test('a loopback value is returned verbatim', () => {
    process.env.REDBOT_ANON_CDP = 'http://127.0.0.1:9444';
    try {
      assert.equal(config.anonBrowser.cdpEndpoint, 'http://127.0.0.1:9444');
    } finally {
      delete process.env.REDBOT_ANON_CDP;
    }
  });
  test('a non-loopback value is refused (H5 parity with REDBOT_CDP)', () => {
    process.env.REDBOT_ANON_CDP = 'http://10.0.0.5:9444';
    try {
      assert.throws(() => config.anonBrowser.cdpEndpoint, /not a loopback|refusing/i);
    } finally {
      delete process.env.REDBOT_ANON_CDP;
    }
  });
});
