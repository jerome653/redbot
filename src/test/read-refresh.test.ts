import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.REDBOT_DATA = mkdtempSync(join(tmpdir(), 'redbot-refresh-'));
delete process.env.REDBOT_ACCOUNT;
const { refreshMinutes } = await import('../commands/read.js');
const { config } = await import('../config.js');

test('refreshMinutes: defaults to config.limits.threadRefreshMinutes', () => {
  assert.equal(refreshMinutes({}), config.limits.threadRefreshMinutes);
});

test('refreshMinutes: REDBOT_REREAD_AFTER_MINUTES overrides, including 0', () => {
  assert.equal(refreshMinutes({ REDBOT_REREAD_AFTER_MINUTES: '30' }), 30);
  assert.equal(refreshMinutes({ REDBOT_REREAD_AFTER_MINUTES: '0' }), 0);
});

test('refreshMinutes: a non-numeric or negative value falls back to the default', () => {
  assert.equal(refreshMinutes({ REDBOT_REREAD_AFTER_MINUTES: 'soon' }), config.limits.threadRefreshMinutes);
  assert.equal(refreshMinutes({ REDBOT_REREAD_AFTER_MINUTES: '-5' }), config.limits.threadRefreshMinutes);
});
