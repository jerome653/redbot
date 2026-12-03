#!/usr/bin/env node
/**
 * tools/anon-sidecar.mjs - standalone clean-profile anon browser for the shadowban probe.
 *
 * WHAT IT IS. PR #127 reads REDBOT_ANON_CDP -> config.anonBrowser.cdpEndpoint and attaches a
 * SEPARATE, signed-out Chrome (src/browser.ts attach(): connectOverCDP {noDefaults:true}, headed
 * only) to run checkAnonymousVisibility (src/reddit/visibility.ts) - the honest "what does a
 * logged-out viewer see" reading that the account's own signed-in browser cannot give. This
 * script stands that browser up.
 *
 * HOW. It starts ONE standalone credential-injecting relay (src/proxy/relay.ts startRelay) on an
 * EXISTING, already-vetted exit reused from account_proxies - NO new IP is provisioned, NO proxy
 * is bought (the vendor is flat/unlimited, so reusing an exit is free). It then launches a headed,
 * throwaway-profile, NOT-signed-in Chrome pointed at that relay on its own loopback CDP port.
 *
 * It is deliberately NOT account-scoped: the probe never signs in, so it ties no account to the
 * exit (Reddit fixes an account to the IP of its FIRST sign-in; a read-only, never-signed-in
 * browser creates no such tie). It holds the relay in its OWN process for the same fail-closed
 * reason the engine does (src/proxy/manager.ts): if this process dies, the exit dies with it, and
 * Chrome - spawned as its child - goes with it.
 *
 * ENV (all optional):
 *   REDBOT_ANON_EXIT_HANDLE  which existing exit to reuse (default: first enabled+pinned)
 *   REDBOT_ANON_RELAY_PORT   loopback relay port (default 9390, outside the engine's 9400-9499)
 *   REDBOT_ANON_CDP_PORT     Chrome CDP port (default 9333)
 *   REDBOT_ANON_PROFILE_DIR  throwaway user-data-dir (default $HOME/.redbot-anon-profile)
 *   CHROME_PATH              chrome binary (default /opt/google/chrome/chrome)
 * Requires REDBOT_VAULT_KEY in env (the same key the engine uses) to read the proxy credential.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const d = (p) => join(ROOT, 'dist', p);

const RELAY_PORT = Number(process.env.REDBOT_ANON_RELAY_PORT || 9390);
const CDP_PORT = Number(process.env.REDBOT_ANON_CDP_PORT || 9333);
const PROFILE = process.env.REDBOT_ANON_PROFILE_DIR || join(process.env.HOME || '/tmp', '.redbot-anon-profile');
const CHROME = process.env.CHROME_PATH || '/opt/google/chrome/chrome';

const log = (...a) => console.log(new Date().toISOString(), '[anon-sidecar]', ...a);

const { getPool, closePool } = await import(d('db.js'));
const { loadAccountProxies } = await import(d('db/proxies.js'));
const { loadProxyCredential, upstreamFrom } = await import(d('proxy/credential.js'));
const { startRelay, assertUsableUpstream } = await import(d('proxy/relay.js'));

const rows = await loadAccountProxies(getPool());
const want = process.env.REDBOT_ANON_EXIT_HANDLE;
const pick = want
  ? rows.find((r) => r.handle.toLowerCase() === want.toLowerCase())
  : rows.find((r) => r.enabled && r.pinnedExitIp);

if (!pick) {
  log('FATAL: no', want ? `exit named ${want}` : 'enabled+pinned exit', 'to reuse');
  await closePool().catch(() => {});
  process.exit(1);
}
if (!pick.enabled || !pick.pinnedExitIp) {
  log('FATAL: exit', pick.handle, 'is not a usable vetted exit (disabled or no pinned IP) - refusing');
  await closePool().catch(() => {});
  process.exit(1);
}

const cred = await loadProxyCredential(pick.handle);
if (!cred) {
  log('FATAL: no stored credential for', pick.handle);
  await closePool().catch(() => {});
  process.exit(1);
}
const upstream = upstreamFrom(pick, cred);
assertUsableUpstream(upstream);

const relay = await startRelay({ port: RELAY_PORT, upstream });
log(`relay up on 127.0.0.1:${RELAY_PORT} -> exit ${pick.host}:${pick.port} (reusing "${pick.handle}", pinned ${pick.pinnedExitIp})`);

// Confirm the exit answers, via a non-Reddit IP echo - never touches reddit.com.
try {
  const { checkThroughRelay } = await import(d('proxy/health.js'));
  const h = await checkThroughRelay(RELAY_PORT, { timeoutMs: 15000 });
  log('relay health:', h.ok ? `OK, exit seen as ${h.exitIp}` : `NOT OK: ${h.detail || h.via || ''}`);
} catch (e) {
  log('relay health check skipped:', e.message);
}

const args = [
  `--remote-debugging-port=${CDP_PORT}`,
  '--remote-debugging-address=127.0.0.1',
  `--user-data-dir=${PROFILE}`,
  `--proxy-server=http://127.0.0.1:${RELAY_PORT}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--no-service-autorun',
  '--disable-sync',
  '--disable-background-networking',
  '--password-store=basic',
  '--use-mock-keychain',
  'about:blank',
];
log('launching chrome:', CHROME, args.join(' '));
const chrome = spawn(CHROME, args, { stdio: 'ignore', detached: false });

let down = false;
async function shutdown(code) {
  if (down) return;
  down = true;
  try { if (chrome && chrome.exitCode === null) chrome.kill('SIGTERM'); } catch { /* gone */ }
  try { await relay.close(); } catch { /* gone */ }
  try { await closePool(); } catch { /* gone */ }
  process.exit(code ?? 0);
}
chrome.on('exit', (code, sig) => { log('chrome exited', code, sig, '- tearing down relay'); shutdown(1); });
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

log('sidecar ready; holding relay + chrome. sidecar PID', process.pid, 'chrome PID', chrome.pid);
