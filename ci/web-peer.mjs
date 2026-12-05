#!/usr/bin/env node
// Bluff Harbour iOS — the browser side of the lobby interop test, played by headless Chromium against the released
// web build while the XCUITest (UITests/BluffHarbourUITests.swift) drives the app in a simulator.
//
// Usage (from the repository root, after `npm ci` and `npx playwright install --only-shell chromium` in ci/):
//   node ci/web-peer.mjs --dir DIR [--site URL] [--timeout MINUTES] [--app-name NAME]
//
//   --dir       coordination directory shared with the UI test (BH_E2E_DIR there). Screenshots go to DIR/shots/,
//               page console errors to DIR/web-console.log.
//   --site      the web build to play on. Default: the public site https://veigapunk.github.io/bluff-harbour-online/
//               (the build web and Android players use, so this proves the app interoperates with them).
//   --timeout   overall limit in minutes (default 40). The app side starts late (the UI test build runs first), so
//               waits for the app's files run until this deadline.
//   --app-name  the name the app plays under (default iPhone).
//
// Start it BEFORE the UI test: it clears stale coordination files on start. Lobbies use the real public PeerJS
// signalling server, so the runner needs internet access. Set CHROMIUM to use a system Chromium instead of
// Playwright's.
//
// Coordination files in DIR (each written whole by one side, then only read by the other):
//   app-room.txt       app → web   test3: the room code of the lobby the app hosts
//   web-joined.txt     web → app   the browser joined that lobby and its lobby lists the app's player
//   app-left.txt       app → web   test3 finished (it closed its lobby, or failed)
//   web-room.txt       web → app   the room code of the lobby the browser hosts
//   web-saw-app.txt    web → app   test4: the browser's lobby lists the app's player, connected
//   app-left-b.txt     app → web   test4 finished (it left the browser's lobby, or failed)
//   web-saw-app-2.txt  web → app   test5: the app is back in the browser's lobby (through bluffharbour://join)
//   app-done.txt       app → web   test5 finished; the browser may close its lobby
//   stop               CI → web    the UI test run is over: stop waiting for app files
// Phase A (the app hosts) then phase B (the browser hosts). Each step prints PASS or FAIL; the exit code is 0 only
// when every step passed.

import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const PUBLIC_SITE = 'https://veigapunk.github.io/bluff-harbour-online/';
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;
const GUEST_NAME = 'WebGuest';
const HOST_NAME = 'WebHost';
const MARKERS = ['app-room.txt', 'web-joined.txt', 'app-left.txt', 'web-room.txt', 'web-saw-app.txt', 'app-left-b.txt',
  'web-saw-app-2.txt', 'app-done.txt', 'stop'];

// ---------- arguments ----------
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) usage(`unexpected argument ${a}`);
  const key = a.slice(2);
  if (key === 'help') usage();
  const val = process.argv[++i];
  if (val === undefined) usage(`${a} needs a value`);
  args[key] = val;
}
function usage(msg) {
  if (msg) console.error(`web-peer: ${msg}`);
  console.error('usage: node ci/web-peer.mjs --dir DIR [--site URL] [--timeout MINUTES] [--app-name NAME]');
  process.exit(2);
}
for (const k of Object.keys(args)) if (!['dir', 'site', 'timeout', 'app-name'].includes(k)) usage(`unknown option --${k}`);
if (!args.dir) usage('--dir is required');
const dir = args.dir;
const shots = join(dir, 'shots');
const site = new URL(args.site || PUBLIC_SITE).href;
const minutes = Number(args.timeout || 40);
if (!(minutes > 0)) usage('--timeout must be a positive number of minutes');
const APP_NAME = args['app-name'] || 'iPhone';
const deadline = Date.now() + minutes * 60000;

mkdirSync(shots, { recursive: true });
for (const m of MARKERS) rmSync(join(dir, m), { force: true });

// A last resort if something below hangs past every bounded wait.
setTimeout(() => { console.log(`FAIL  overall timeout of ${minutes} min`); process.exit(1); }, minutes * 60000 + 60000).unref();

// ---------- coordination files ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const has = name => existsSync(join(dir, name));
const stopped = () => has('stop');
function mark(name, text = new Date().toISOString()) {
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, `${text}\n`);
  renameSync(tmp, join(dir, name));
  console.log(`      wrote ${name}${text ? ` (${text})` : ''}`);
}
/** Waits for an app file; gives up at the deadline, on `stop`, or when one of `abortOn` appears first. */
async function waitFile(name, { abortOn = [], ms = Infinity } = {}) {
  const end = Math.min(deadline, Date.now() + ms);
  for (;;) {
    if (has(name)) return readFileSync(join(dir, name), 'utf8').trim();
    const gaveUp = abortOn.find(has);
    if (gaveUp) throw new Error(`the app wrote ${gaveUp} before ${name}`);
    if (stopped()) throw new Error(`the UI test run ended without writing ${name}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${name}`);
    await sleep(500);
  }
}

// ---------- steps ----------
const results = [];
const pages = new Map();
async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push([name, true]);
    console.log(`PASS  ${name}  (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    return true;
  } catch (e) {
    results.push([name, false]);
    console.log(`FAIL  ${name}: ${e.message}`);
    for (const [label, page] of pages) {
      await page.screenshot({ path: join(shots, `FAIL-${results.length}-${label}.png`) }).catch(() => {});
    }
    return false;
  }
}

// ---------- browser ----------
console.log(`site: ${site}\ndir: ${dir}\napp player: ${APP_NAME}\ntimeout: ${minutes} min`);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: [
    '--autoplay-policy=no-user-gesture-required',
    // Offer real host addresses instead of mDNS names, so the simulator's WebKit can reach this peer directly.
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--allow-loopback-in-peer-connection',
  ],
});
const pageErrors = [];
const consoleLog = join(dir, 'web-console.log');
async function newPage(label) {
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  page.on('pageerror', e => { pageErrors.push(`${label}: ${e}`); appendFileSync(consoleLog, `[${label}] pageerror ${e}\n`); });
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') appendFileSync(consoleLog, `[${label}] ${m.type()} ${m.text()} ${m.location()?.url || ''}\n`);
  });
  pages.set(label, page);
  return page;
}
async function closePage(label) {
  const page = pages.get(label);
  pages.delete(label);
  if (page) await page.close().catch(() => {});
}
const pageState = page => page.evaluate(() => window.__omGame && { ...window.__omGame.getState(), room: window.__omGame.getRoom() });
/** Polls the page's test hook until `pred` holds; also gives up on `stop` or when one of `abortOn` appears. */
async function waitPage(page, what, pred, ms = 30000, abortOn = []) {
  const end = Math.min(deadline, Date.now() + ms);
  let last = null;
  while (Date.now() < end) {
    last = await pageState(page).catch(() => null);
    if (last && pred(last)) return last;
    const gaveUp = abortOn.find(has);
    if (gaveUp) throw new Error(`the app wrote ${gaveUp} before ${what}`);
    if (stopped()) throw new Error(`the UI test run ended before ${what}`);
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${what} (screen ${last?.screen}, room ${JSON.stringify(last?.room)})`);
}
const lobbyPlayers = s => s?.room?.lobby?.players || [];
const appConnected = s => lobbyPlayers(s).some(p => p.name === APP_NAME && p.connected);
const shot = (page, name) => page.screenshot({ path: join(shots, `${name}.png`) });

try {
  // ---------- phase A: the app hosts, the browser joins through the invite ----------
  let appCode = '';
  await step('A1 the app hosts a lobby (app-room.txt)', async () => {
    appCode = (await waitFile('app-room.txt', { abortOn: ['app-left.txt'] })).toUpperCase();
    if (!CODE_RE.test(appCode)) throw new Error(`app-room.txt holds ${JSON.stringify(appCode)}, not a room code`);
    console.log(`      app room ${appCode}`);
  });

  if (appCode) {
    const guest = await newPage('guest');
    await step(`A2 the browser joins as ${GUEST_NAME} and its lobby lists ${APP_NAME}`, async () => {
      const url = new URL(site); url.searchParams.set('room', appCode);
      await guest.goto(url.href);
      await guest.waitForSelector('#join-name', { state: 'visible', timeout: 30000 });
      await guest.fill('#join-name', GUEST_NAME);
      await guest.click('#join-go');
      await waitPage(guest, 'the lobby', s => s.screen === 'lobby' && s.room.kind === 'guest', 60000, ['app-left.txt']);
      // The app sets its name after creating the lobby; give the rename time to reach the guest.
      await waitPage(guest, `${APP_NAME} in the browser's lobby`, s => lobbyPlayers(s).some(p => p.name === APP_NAME), 60000, ['app-left.txt']);
      const names = (await guest.locator('#lobby-players').innerText()).replace(/\s+/g, ' ');
      if (!names.includes(APP_NAME)) throw new Error(`#lobby-players does not list ${APP_NAME}: ${names}`);
      if (!names.includes(GUEST_NAME)) throw new Error(`#lobby-players does not list ${GUEST_NAME}: ${names}`);
      console.log(`      browser lobby: ${names}`);
      await shot(guest, 'a2-browser-in-app-lobby');
      mark('web-joined.txt');
    });

    await step('A3 the app closes its lobby and the browser is told', async () => {
      await waitFile('app-left.txt');
      const s = await waitPage(guest, 'the browser to leave the closed lobby', s => s.screen !== 'lobby' && s.screen !== 'join', 60000);
      const text = await guest.locator('#notice-title').innerText().catch(() => '');
      console.log(`      browser screen ${s.screen}${text ? `: ${text}` : ''}`);
      await shot(guest, 'a3-browser-after-app-left');
    });
    await closePage('guest');
  } else {
    // Keep the protocol moving: the app's phase-B test does not wait for phase A.
    await waitFile('app-left.txt', { ms: 1000 }).catch(() => {});
  }

  // ---------- phase B: the browser hosts, the app joins by code, then through the deep link ----------
  let host = null, hostCode = '';
  await step(`B1 the browser hosts a lobby as ${HOST_NAME} (web-room.txt)`, async () => {
    host = await newPage('host');
    await host.goto(site);
    await host.waitForSelector('#btn-lobby', { state: 'visible', timeout: 30000 });
    await host.click('#btn-lobby');
    const s = await waitPage(host, 'a room code', s => s.screen === 'lobby' && s.room.kind === 'host' && CODE_RE.test(s.room.code || ''), 60000);
    hostCode = s.room.code;
    await host.fill('#lobby-name', HOST_NAME);
    await host.locator('#lobby-name').dispatchEvent('change');
    await waitPage(host, `the host named ${HOST_NAME}`, s => lobbyPlayers(s).some(p => p.host && p.name === HOST_NAME), 10000);
    console.log(`      browser room ${hostCode}`);
    await shot(host, 'b1-browser-lobby');
    mark('web-room.txt', hostCode);
  });

  if (hostCode) {
    await step(`B2 the app joins by typing the code and the browser lists ${APP_NAME}`, async () => {
      await waitPage(host, `${APP_NAME} connected in the browser's lobby`, appConnected, Infinity, ['app-left-b.txt']);
      await shot(host, 'b2-browser-lobby-with-app');
      mark('web-saw-app.txt');
    });

    await step(`B3 the app leaves and the browser's lobby drops ${APP_NAME}`, async () => {
      await waitFile('app-left-b.txt');
      await waitPage(host, `${APP_NAME} gone from the browser's lobby`, s => !appConnected(s), 60000);
      await shot(host, 'b3-browser-lobby-after-app-left');
    });

    await step(`B4 the app comes back through bluffharbour://join?room=${hostCode}`, async () => {
      await waitPage(host, `${APP_NAME} back in the browser's lobby`, appConnected, Infinity, ['app-done.txt']);
      await shot(host, 'b4-browser-lobby-app-back');
      mark('web-saw-app-2.txt');
    });

    // Hold the lobby open while the app takes its screenshots and tries the malformed invite.
    await waitFile('app-done.txt', { ms: 5 * 60000 }).catch(e => console.log(`      note: ${e.message}`));
    await shot(host, 'b5-browser-lobby-end').catch(() => {});
  }

  await step('no page errors in the browser', async () => {
    if (pageErrors.length) throw new Error(pageErrors.join(' | '));
  });
} finally {
  // Bounded: a wedged browser must not keep the CI step waiting.
  await Promise.race([browser.close().catch(() => {}), sleep(10000)]);
}

const failed = results.filter(r => !r[1]).length;
console.log(`\n${results.length - failed} passed, ${failed} failed; screenshots in ${shots}`);
process.exit(failed ? 1 : 0);
