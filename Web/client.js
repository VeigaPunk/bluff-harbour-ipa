// Bluff Harbour client: era shell (fixed 960x540 stage, 60 Hz step), screens, seat plates, bid picker and input.
// One session interface drives the table: solo (rules run here from logic.js), host (rules run here, guests play
// over the network through src/room.js) or guest (views arrive from the host). The interface only ever reads a view.
import * as L from './logic.js';
import { createRenderer } from './src/render.js';
import { createAudio } from './src/audio.js';
import { SeatPlates, dieFace, TEMPER_LABEL } from './src/ui.js';
import { createMusicPlayer } from './src/music.js';
import { createHost, createGuest, cleanName, cleanSettings, botsFor, parseRoomCode, MAX_HUMANS } from './src/room.js';
import { lobbySupported, hostRoom, joinRoom, inviteLink, failureText } from './src/net.js';

const SLUG = 'bluff-harbour', KEY = k => `arcade.${SLUG}.${k}`;
const SELF = 'you';
const $ = id => document.getElementById(id);
const stage = $('stage'), canvas = $('game'), g = canvas.getContext('2d');
const RANKS = ['Harbour Master', 'First Mate', 'Bosun', 'Deckhand', 'Galley Hand', 'Landlubber'];
const ORD = n => n + (n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th');

// ---------- persistence ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem(KEY(k)); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(KEY(k), JSON.stringify(v)); } catch {} },
};
// Settings v2: ones are wild by default. Settings stored before v2 carry the old default (off), so they are
// switched on once; from then on the stored choice is respected.
const SETTINGS_VERSION = 2;
const settings = (() => {
  const saved = store.get('settings', {}) || {};
  const s = Object.assign({ bots: 3, onesWild: true, exactCall: false }, saved);
  if (!(saved.v >= SETTINGS_VERSION)) { s.onesWild = true; s.v = SETTINGS_VERSION; if (Object.keys(saved).length) store.set('settings', s); }
  return s;
})();
const record = Object.assign({ games: 0, wins: 0, bestPlace: 0, streak: 0, bestStreak: 0 }, store.get('record', {}));

// ---------- deterministic-per-table randomness for the local rules ----------
function mulberry(seed) { return () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const freshSeed = () => { try { return crypto.getRandomValues(new Uint32Array(1))[0]; } catch { return (performance.now() * 1000) >>> 0; } };
const ctx = { tick: 0, now: 0, random: mulberry(freshSeed()) };

// ---------- fit: crisp letterboxed stage ----------
// The stage fits inside the safe area (display cut-outs, rounded corners). While a text field has focus and an
// on-screen keyboard shrinks the viewport (the layout viewport or only the visual one), the stage keeps its size and
// slides so the field stays in view; it settles back when the keyboard closes.
let pxScale = 1, steady = null;
const frameEl = $('frame');
const insetProbe = document.createElement('div');
insetProbe.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;'
  + 'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
document.body.append(insetProbe);
const typingField = () => { const a = document.activeElement; return a instanceof HTMLInputElement && a.type === 'text' && stage.contains(a) ? a : null; };
function fit() {
  const pad = getComputedStyle(insetProbe), px = v => parseFloat(v) || 0;
  const it = px(pad.paddingTop), ir = px(pad.paddingRight), ib = px(pad.paddingBottom), il = px(pad.paddingLeft);
  const W = innerWidth, H = innerHeight, vv = window.visualViewport;
  const visTop = vv ? vv.offsetTop : 0, visH = vv ? Math.min(H - visTop, vv.height) : H;
  const field = typingField();
  const keyboard = !!field && !!steady && W === steady.w && visH < steady.h * 0.85;
  if (!keyboard) steady = { w: W, h: H };
  const aw = W - il - ir, ah = steady.h - it - ib;
  const s = Math.min(aw / 960, ah / 540);
  const x = Math.round(il + (aw - 960 * s) / 2);
  let y = Math.round(it + (ah - 540 * s) / 2);
  if (keyboard) {
    const fr = field.getBoundingClientRect(), sr = stage.getBoundingClientRect(), k = s / (sr.height / 540);
    const top = (fr.top - sr.top) * k, bottom = (fr.bottom - sr.top) * k;
    if (y + top < visTop + 8 || y + bottom > visTop + visH - 8) y = Math.round(visTop + visH / 2 - (top + bottom) / 2);
  }
  frameEl.scrollTop = 0; frameEl.scrollLeft = 0;
  stage.style.transform = `translate(${x}px,${y}px) scale(${s})`;
  Object.assign(canvas.style, { left: x + 'px', top: y + 'px', width: Math.round(960 * s) + 'px', height: Math.round(540 * s) + 'px' });
  const ps = Math.max(1, Math.min(3, s * (devicePixelRatio || 1)));
  if (ps !== pxScale || canvas.width !== Math.round(960 * ps)) { pxScale = ps; canvas.width = Math.round(960 * ps); canvas.height = Math.round(540 * ps); }
}
addEventListener('resize', fit);
window.visualViewport?.addEventListener('resize', fit);
window.visualViewport?.addEventListener('scroll', fit);
document.addEventListener('focusin', () => requestAnimationFrame(fit));
document.addEventListener('focusout', () => setTimeout(fit, 0));
// Focusing a field can scroll the clipped frame to reveal it; fit() places the stage instead.
frameEl.addEventListener('scroll', fit);
fit();
// A long press on a touch screen opens no menu (save image, select); text fields keep theirs.
addEventListener('contextmenu', e => { if (!(e.target instanceof HTMLInputElement) && (e.pointerType === 'touch' || matchMedia('(pointer: coarse)').matches)) e.preventDefault(); });

// ---------- modules ----------
const renderer = createRenderer(g);
const audio = createAudio();
const plates = new SeatPlates($('seats'));
audio.setMuted(store.get('muted', false));
const syncMute = () => { const m = audio.isMuted(); $('mute').classList.toggle('off', m); $('mute').setAttribute('aria-label', m ? 'Sound off' : 'Sound on'); };
syncMute();
// The OST player is the table's music; the synthesized shanty only plays when the OST cannot.
let tableMusic = false, ostAvailable = true;
const ost = createMusicPlayer({
  mount: $('music'), store,
  onState: s => { ostAvailable = s.available; audio.music(tableMusic && !ostAvailable); },
});
ost.setMuted(audio.isMuted());

// ---------- game state ----------
let state = null, view = null, lastEventId = 0, screen = 'loading', resultTimer = 0, sawOver = false;
let pick = { qty: 1, face: 2 }, adviceShown = null, lastClockSec = -1;
let tally = { calls: 0, callsRight: 0, bids: 0, caught: 0 };

const SCREENS = ['title', 'setup', 'howto', 'result', 'lobby', 'join', 'notice'];
function setScreen(name) {
  screen = name;
  stage.dataset.screen = name;
  for (const id of SCREENS) $(id).hidden = id !== name;
  const table = name === 'table' || name === 'result';
  $('seats').hidden = !table;
  if (!table) { $('picker').hidden = true; $('btn-continue').hidden = true; $('callout').hidden = true; }
  if (name === 'title') showRecord($('title-record'));
}

// ---------- sessions ----------
// Every session answers view(), act(action) and tickNow(frac). Solo also steps its own rules from the frame loop;
// host and guest sessions are paced by a clock worker (timers in a background tab are throttled, and the host
// derives its ticks from elapsed time anyway, so the table keeps its pace for everyone).
const solo = {
  kind: 'solo',
  view: () => L.viewFor(state, SELF, ctx),
  act(action) {
    if (!state) return false;
    ctx.now = ctx.tick * 100;
    if (!L.validateAction(state, SELF, action, ctx)) return false;
    state = L.applyAction(state, SELF, action, ctx);
    refresh();
    return true;
  },
  tickNow: frac => (state?.tick ?? 0) + frac,
};
const hostSession = room => ({ kind: 'host', room, view: () => room.view(), act: a => room.act(a), tickNow: () => room.tickNow() });
const guestSession = room => ({ kind: 'guest', room, view: () => room.view, act: a => room.act(a), tickNow: () => room.tickNow() });
let session = solo;
const inRoom = () => session.kind !== 'solo';

function startTable() {
  leaveRoom();
  ctx.random = mulberry(freshSeed()); ctx.tick = 0; ctx.now = 0;
  state = L.setup(ctx, [SELF]);
  const action = { type: 'newTable', bots: settings.bots, onesWild: settings.onesWild, exactCall: settings.exactCall };
  if (L.validateAction(state, SELF, action, ctx)) state = L.applyAction(state, SELF, action, ctx);
  ctx.tick = state.tick || 0;
  enterTable();
}
// Shared by every session: a freshly dealt table (only the newest round's events animate).
function enterTable() {
  clearTimeout(resultTimer); sawOver = false;
  tally = { calls: 0, callsRight: 0, bids: 0, caught: 0 };
  live.prev = null;
  view = session.view();
  if (!view) return;
  const evs = view.events || [];
  const lastRound = evs.findLastIndex(e => e.kind === 'round');
  lastEventId = lastRound > 0 ? evs[lastRound - 1].id : 0;
  plates.key = '';
  setScreen('table');
  audio.unlock(); tableMusic = true; audio.music(!ostAvailable); audio.setIntensity(0); ost.setScene('table'); ost.unlock();
  refresh();
}

function send(action) {
  if (!view || screen !== 'table') return false;
  return session.act(action);
}
function logicTick() {
  ctx.tick = (state.tick || 0) + 1; ctx.now = ctx.tick * 100;
  state = L.applyAction(state, null, { type: 'tick' }, ctx);
  refresh();
}

// ---------- view → interface ----------
const seatName = i => (i === view.you ? 'You' : view.seats[i]?.name ?? '?');
function callout(text, cls = '', ms = 1800) {
  const c = $('callout');
  c.className = cls; c.textContent = text; c.hidden = false;
  c.style.animation = 'none'; void c.offsetWidth; c.style.animation = '';
  clearTimeout(callout.t); callout.t = setTimeout(() => { c.hidden = true; }, ms);
}

function refresh() {
  const prevPhase = view?.phase;
  const next = session.view();
  if (!next) return;
  view = next;
  monitor(view);
  const fresh = (view.events || []).filter(e => e.id > lastEventId);
  if (fresh.length) lastEventId = fresh[fresh.length - 1].id;
  plates.update(view, view.rules.startDice);
  // The bots playing the table out after you are knocked out arrives as one burst: the table keeps showing the
  // reveal that knocked you out, so only the final 'over' animates. Any other oversized burst animates its tail.
  const playout = view.phase === 'over' && fresh.some(e => e.kind === 'round');
  const quiet = fresh.length > 10 ? fresh.length - 10 : 0;
  fresh.forEach((e, i) => {
    const skip = playout ? e.kind !== 'over' : i < quiet;
    if (!skip) renderer.onEvent(e, view);
    onEvent(e, skip);
  });
  updateHud();
  updatePicker(prevPhase);
  if (view.phase === 'over' && !sawOver) { sawOver = true; scheduleResult(); }
}

// Mirrors the renderer's sequence: cups lift 120 ms apart, then matching dice light up one by one.
const tallyStart = () => Math.max(0, view.seats.length - 1) * 120 + 340;
const tallyStep = m => Math.min(180, 1500 / Math.max(1, m));
function revealDelay() {
  const m = view.reveal?.count ?? 0;
  return tallyStart() + m * tallyStep(m) + 200;
}

// Live monitor of the table actually being played (reported by runSelfTests).
const live = { views: 0, challenges: 0, bidsFell: 0, diceUp: 0, leaks: 0, prev: null };
function monitor(v) {
  const p = live.prev;
  live.views++;
  if (v.phase === 'bidding' && v.seats.some((s, i) => i !== v.you && s.dice !== null)) live.leaks++;
  if (p && p.round === v.round && p.bid && v.bid && v.phase === 'bidding' && (v.bid.qty !== p.bid.qty || v.bid.face !== p.bid.face) && !L.isRaise(v.bid, p.bid, v.rules.onesWild)) live.bidsFell++;
  if (p && v.totalDice > p.totalDice && v.round >= p.round) live.diceUp++;
  live.prev = { round: v.round, bid: v.bid, totalDice: v.totalDice };
}

function onEvent(e, quiet) {
  if (e.kind === 'lift' || e.kind === 'timeout') live.challenges++;
  if (quiet) return;
  const me = view.you;
  switch (e.kind) {
    case 'round':
      plates.hushAll(); adviceShown = null; audio.setIntensity(0); audio.sfx('rattle');
      if (e.round > 1 || view.round === 1) callout(e.round === 1 ? 'The dice are cast' : `Round ${e.round}`, '', 1000);
      resetPick();
      break;
    case 'turn':
      if (e.seat === me) { audio.sfx('turn'); resetPick(); }
      break;
    case 'bid':
      plates.say(e.seat, [`${e.qty} \u00d7 `, dieFace(e.face)], '', 0);
      audio.sfx('bid');
      if (e.seat === me) tally.bids++;
      break;
    case 'call':
      plates.hushAll();
      plates.say(e.seat, 'Liar!', 'liar', 2600);
      audio.sfx('call');
      callout(`${seatName(e.seat)} ${e.seat === me ? 'call' : 'calls'} ${e.target === me ? 'you' : seatName(e.target)} a liar!`, 'red', 1500);
      if (e.seat === me) tally.calls++;
      break;
    case 'exact':
      plates.hushAll();
      plates.say(e.seat, 'Spot on!', 'spot', 2600);
      audio.sfx('exact');
      callout(`${seatName(e.seat)} ${e.seat === me ? 'say' : 'says'} it's spot on!`, 'good', 1500);
      if (e.seat === me) tally.calls++;
      break;
    case 'lift': {
      audio.sfx('lift'); audio.setIntensity(1);
      const d0 = tallyStart(), step = tallyStep(e.count);
      for (let k = 0; k < e.count; k++) setTimeout(() => audio.sfx('tally'), d0 + k * step);
      if (e.count === 0) setTimeout(() => audio.sfx('tallyMiss'), d0);
      const r = view.reveal;
      setTimeout(() => {
        if (screen !== 'table') return;
        if (e.kind === 'lift' && r?.kind === 'exact') callout(e.correct ? `Exactly ${e.count}! Spot on!` : `${e.count}, not ${e.qty}. Missed!`, e.correct ? 'good' : 'red', 2200);
        else callout(e.correct ? `${e.count} found. The bid holds!` : `Only ${e.count}. A bluff!`, e.correct ? 'good' : 'red', 2200);
      }, revealDelay());
      if (r && r.caller === me) {
        const won = r.kind === 'exact' ? e.correct : !e.correct;
        if (won) tally.callsRight++;
      }
      if (r && r.kind === 'call' && r.bidder === me && e.correct) tally.caught++;
      break;
    }
    case 'lose':
      setTimeout(() => { plates.shake(e.seat); audio.sfx('dieLost'); setTimeout(() => audio.sfx('splash'), 380); }, view.reveal?.kind === 'timeout' ? 0 : revealDelay());
      break;
    case 'out':
      setTimeout(() => { audio.sfx('out'); callout(e.seat === me ? 'Your cup is empty. You are out!' : `${seatName(e.seat)} is out!`, 'red', 2000); }, revealDelay() + 900);
      break;
    case 'timeout':
      audio.sfx('timeout');
      callout(e.seat === me ? 'Too slow! The clock takes a die.' : `${seatName(e.seat)} ran out of time.`, 'red', 2000);
      break;
  }
}

function updateHud() {
  $('hud-round').textContent = `Round ${view.round} \u00b7 ${view.totalDice} dice on the table`;
  const r = [view.rules.onesWild ? '<b>Ones wild</b> \u00b7 bid ones at half' : 'Ones not wild'];
  if (view.rules.exactCall) r.push('<b>Exact call</b>');
  if (view.you < 0) r.push('Watching: you are dealt in at the next table');
  $('hud-rules').innerHTML = r.join(' \u00b7 ');
}

// ---------- bid picker: only legal raises are selectable ----------
// Legality always comes from L.isRaise with the table's rule; a face's legal quantities run from minQty(face) up.
const myTurn = () => view && view.phase === 'bidding' && view.turn === view.you && view.you >= 0;
const raiseOK = (qty, face) => L.isRaise({ qty, face }, view.bid, view.rules.onesWild);
function minQty(face) {
  for (let q = 1; q <= view.totalDice; q++) if (raiseOK(q, face)) return q;
  return view.totalDice + 1;
}
const faceSelectable = f => minQty(f) <= view.totalDice;
const legal = p => Number.isInteger(p.qty) && p.qty >= 1 && p.qty <= view.totalDice && p.face >= 1 && p.face <= 6 && raiseOK(p.qty, p.face);
const ownCount = f => L.countFace([view.seats[view.you]?.dice || []], f, view.rules.onesWild);
function bestOwnFace() {
  let best = view.bid?.face ?? 6, n = -1;
  for (let f = 6; f >= 1; f--) {
    if (!faceSelectable(f)) continue;
    const c = ownCount(f);
    if (c > n) { n = c; best = f; }
  }
  return best;
}
function resetPick() {
  if (!view || view.you < 0) return;
  const f = view.bid && faceSelectable(view.bid.face) ? view.bid.face : bestOwnFace();
  pick = { face: f, qty: Math.max(1, minQty(f)) };
  clampPick();
}
function clampPick() {
  if (!faceSelectable(pick.face)) {
    for (let f = 1; f <= 6; f++) if (faceSelectable(f)) { pick.face = f; break; }
  }
  if (!faceSelectable(pick.face)) { pick.qty = Math.max(1, Math.min(view.totalDice, pick.qty)); return; }
  pick.qty = Math.max(minQty(pick.face), Math.min(view.totalDice, pick.qty));
}
// A pick sitting at its face's minimum moves to the new face's minimum (6 x 5 standing: sixes at 6 -> ones at 3);
// a pick above it keeps its quantity, raised to the new face's minimum if needed.
const switchFaceQty = (cur, f) => (cur.qty <= minQty(cur.face) ? minQty(f) : Math.max(cur.qty, minQty(f)));
function setFace(f) { if (!myTurn() || !faceSelectable(f)) return; pick = { face: f, qty: switchFaceQty(pick, f) }; clampPick(); audio.sfx('pick'); paintPicker(); }
function stepQty(d) {
  if (!myTurn()) return;
  const q = pick.qty + d;
  if (q < minQty(pick.face) || q > view.totalDice) return;
  pick.qty = q; audio.sfx('pick'); paintPicker();
}

const FACE_WORD = ['', 'one', 'two', 'three', 'four', 'five', 'six'];
const faceWord = (q, f) => FACE_WORD[f] + (q === 1 ? '' : f === 6 ? 'es' : 's');
// One short line of rule help for the current pick.
function pickHint() {
  const f = pick.face, b = view.bid, hold = `you hold ${ownCount(f)}`;
  if (!view.rules.onesWild) return `Only ${faceWord(2, f)} count \u00b7 ${hold}`;
  if (f === 1) {
    if (b && b.face !== 1 && faceSelectable(1)) return `Ones bid at half: ${minQty(1)} beats ${b.qty} ${faceWord(b.qty, b.face)}`;
    return `Ones count only as ones \u00b7 ${hold}`;
  }
  if (b && b.face === 1) return `Leaving ones takes double plus one: ${2 * b.qty + 1}+`;
  return `Wild ones count as ${faceWord(2, f)} \u00b7 ${hold}`;
}

const faceBtns = [];
for (let f = 1; f <= 6; f++) {
  const b = document.createElement('button');
  b.append(dieFace(f)); b.setAttribute('aria-label', `Face ${f}`);
  b.addEventListener('click', () => setFace(f));
  $('faces').append(b); faceBtns.push(b);
}

function updatePicker(prevPhase) {
  const alive = view.you >= 0 && view.seats[view.you].count > 0;
  const showPicker = screen === 'table' && alive && view.phase === 'bidding';
  $('picker').hidden = !showPicker;
  $('btn-continue').hidden = !(screen === 'table' && view.phase === 'reveal' && view.you >= 0);
  $('btn-continue').innerHTML = alive ? 'Next round &rsaquo;' : 'Final tally &rsaquo;';
  if (prevPhase !== 'bidding' && view.phase === 'bidding') resetPick();
  // Off-turn, the picker previews the smallest raise over the standing bid.
  if (showPicker) { if (!myTurn()) resetPick(); clampPick(); paintPicker(); }
}
function paintPicker() {
  const mine = myTurn();
  $('picker').classList.toggle('waiting', !mine);
  $('qty-val').textContent = pick.qty;
  faceBtns.forEach((b, i) => { const f = i + 1; b.disabled = !mine || !faceSelectable(f); b.classList.toggle('sel', f === pick.face); b.classList.toggle('wild', f === 1 && view.rules.onesWild); });
  $('pk-hint').textContent = pickHint();
  $('qty-down').disabled = !mine || pick.qty - 1 < minQty(pick.face);
  $('qty-up').disabled = !mine || pick.qty + 1 > view.totalDice;
  $('btn-bid').disabled = !mine || !legal(pick);
  $('btn-bid').textContent = view.bid ? 'Raise' : 'Bid';
  $('btn-call').disabled = !mine || !view.bid;
  $('btn-exact').hidden = !view.rules.exactCall;
  $('btn-exact').disabled = !mine || !view.bid;
  $('btn-advice').disabled = !mine || !view.advice;
  $('btn-advice').classList.toggle('said', !!adviceShown);
  $('btn-advice').textContent = adviceShown ? adviceLabel(adviceShown) : 'Ask the Old Salt';
}
const adviceLabel = a => a.type === 'bid' ? `Old Salt: bid ${a.qty} ${faceWord(a.qty, a.face)}` : a.type === 'exact' ? 'Old Salt: spot on!' : 'Old Salt: call it!';
function askAdvice() {
  if (!myTurn() || !view.advice) return;
  adviceShown = view.advice;
  if (adviceShown.type === 'bid') { pick = { qty: adviceShown.qty, face: adviceShown.face }; clampPick(); }
  audio.sfx('click'); paintPicker();
  const btn = adviceShown.type === 'call' ? $('btn-call') : adviceShown.type === 'exact' ? $('btn-exact') : $('btn-bid');
  btn.animate([{ transform: 'translateY(0)' }, { transform: 'translateY(-4px)' }, { transform: 'translateY(0)' }], { duration: 300, iterations: 2 });
}
function doBid() { if (myTurn() && legal(pick)) { audio.sfx('click'); send({ type: 'bid', qty: pick.qty, face: pick.face }); adviceShown = null; } }
function doCall() { if (myTurn() && view.bid) send({ type: 'call' }); }
function doExact() { if (myTurn() && view.bid && view.rules.exactCall) send({ type: 'exact' }); }
function doContinue() { if (view?.phase === 'reveal' && !renderer.revealBusy()) { audio.sfx('click'); send({ type: 'continue' }); } }

$('qty-down').addEventListener('click', () => stepQty(-1));
$('qty-up').addEventListener('click', () => stepQty(1));
$('btn-bid').addEventListener('click', doBid);
$('btn-call').addEventListener('click', doCall);
$('btn-exact').addEventListener('click', doExact);
$('btn-advice').addEventListener('click', askAdvice);
$('btn-continue').addEventListener('click', doContinue);
stage.addEventListener('wheel', e => { if (screen === 'table') { e.preventDefault(); stepQty(e.deltaY < 0 ? 1 : -1); } }, { passive: false });

function updateClock(frac) {
  if (!myTurn()) return;
  const left = Math.max(0, view.turnEndsAt - session.tickNow(frac));
  const total = view.rules.turnTimeoutTicks;
  $('clock-fill').style.transform = `scaleX(${Math.max(0, Math.min(1, left / total))})`;
  const sec = Math.ceil(left / view.rules.tickRate);
  $('clock').classList.toggle('hurry', sec <= 8);
  if (sec !== lastClockSec) { if (sec <= 5 && sec > 0) audio.sfx('tick'); lastClockSec = sec; }
}

// ---------- result ----------
function scheduleResult() {
  const wait = () => {
    if (screen !== 'table') return;
    if (renderer.revealBusy()) { resultTimer = setTimeout(wait, 150); return; }
    resultTimer = setTimeout(showResult, 900);
  };
  resultTimer = setTimeout(wait, 400);
}
function showResult() {
  if (screen !== 'table') return;
  const n = view.seats.length, watching = view.you < 0, place = view.place ?? n, win = view.result === 'win';
  // The personal record counts solo tables only.
  if (!inRoom()) {
    record.games++;
    if (win) { record.wins++; record.streak++; record.bestStreak = Math.max(record.bestStreak, record.streak); } else record.streak = 0;
    record.bestPlace = record.bestPlace ? Math.min(record.bestPlace, place) : place;
    store.set('record', record);
  }
  const winner = view.winner != null ? view.seats[view.winner] : null;
  const rankIdx = Math.min(RANKS.length - 1, Math.round(((place - 1) / Math.max(1, n - 1)) * (RANKS.length - 1)));
  $('medal').hidden = watching;
  $('medal').className = 'p' + Math.min(4, place); $('medal').textContent = place;
  $('res-title').textContent = watching ? 'The table is decided' : win ? 'You win the table!' : 'The table is lost';
  $('res-rank').textContent = watching ? (winner ? `${winner.name} took the table.` : '') : `${ORD(place)} of ${n} \u2014 ${RANKS[place === 1 ? 0 : Math.max(1, rankIdx)]}`;
  const parts = [];
  if (!watching && !win && winner) parts.push(`${winner.name} took the table.`);
  if (!watching) parts.push(`${view.round} round${view.round === 1 ? '' : 's'} \u00b7 ${tally.bids} bids \u00b7 ${tally.callsRight} of ${tally.calls} calls right`);
  $('res-detail').textContent = parts.join(' ');
  if (inRoom()) $('res-record').textContent = '';
  else showRecord($('res-record'));
  // Buttons: solo deals and changes the table; the host deals again or returns to the lobby; guests wait.
  const k = session.kind;
  $('again').hidden = k === 'guest';
  $('res-setup').hidden = k !== 'solo';
  $('res-lobby').hidden = k !== 'host';
  $('res-wait').hidden = k !== 'guest';
  $('res-title-btn').textContent = k === 'host' ? 'Close lobby' : k === 'guest' ? 'Leave table' : 'Title';
  if (!watching) audio.sfx(win ? 'win' : 'lose');
  audio.setIntensity(0);
  setScreen('result');
  (k === 'guest' ? $('res-title-btn') : $('again')).focus();
}
function showRecord(el) {
  el.textContent = record.games ? `Tables won ${record.wins} of ${record.games} \u00b7 best finish ${ORD(record.bestPlace)} \u00b7 best streak ${record.bestStreak}` : '';
}

// ---------- setup screen ----------
function buildSetup() {
  const roster = L.config.botRoster, root = $('setup-bots');
  root.textContent = '';
  roster.forEach((b, i) => {
    const el = document.createElement('button');
    el.className = 'botcard'; el.type = 'button';
    for (const c of ['nm', 'tp', 'ds']) { const d = document.createElement('div'); d.className = c; el.append(d); }
    el.querySelector('.nm').textContent = b.name;
    el.querySelector('.tp').textContent = TEMPER_LABEL[b.temper] || b.temper;
    el.querySelector('.ds').textContent = TEMPER_BLURB[b.temper] || '';
    el.addEventListener('click', () => { settings.bots = (settings.bots === i + 1 && i > 0) ? i : i + 1; audio.sfx('pick'); paintSetup(); });
    root.append(el);
  });
  paintSetup();
}
const TEMPER_BLURB = { cautious: 'Calls early, rarely bluffs.', bold: 'Pushes the bid high and dares you.', sly: 'Bids faces she does not hold.', steady: 'Plays the odds, little else.', reckless: 'Bluffs hard, calls late.' };
function paintSetup() {
  [...$('setup-bots').children].forEach((el, i) => el.classList.toggle('on', i < settings.bots));
  $('opt-wild').checked = settings.onesWild; $('opt-exact').checked = settings.exactCall;
  $('setup-go').textContent = `Sit down (${settings.bots + 1} seats)`;
}
$('opt-wild').addEventListener('change', e => { settings.onesWild = e.target.checked; audio.sfx('pick'); });
$('opt-exact').addEventListener('change', e => { settings.exactCall = e.target.checked; audio.sfx('pick'); });
$('setup-go').addEventListener('click', () => { store.set('settings', settings); audio.sfx('click'); startTable(); });
$('setup-back').addEventListener('click', () => { store.set('settings', settings); audio.sfx('click'); setScreen('title'); });

// ---------- lobby: create, join, leave ----------
const canLobby = lobbySupported();
const roomParam = new URLSearchParams(location.search).get('room');
let joinCode = roomParam === null ? null : parseRoomCode(roomParam).code || null;
let roomCode = null, roomNet = null, seenDeal = 0, clock = null, joinAttempt = 0, joinManual = false;
// Links to the Android app's download page (app/ on the site): hidden inside the app and wherever the lobby entry is (Studio sandbox).
const inApp = !!globalThis.BluffHarbourHost, onAndroid = /Android/i.test(navigator.userAgent);
const savedName = () => cleanName(store.get('name', ''), '');
const lobbySettings = () => cleanSettings(store.get('lobby', null), cleanSettings(settings));

// A worker timer keeps firing at 10 Hz in a background tab, where page timers are throttled; the host still derives
// its ticks from elapsed time, so a late timer only means a catch-up.
function startClock(fn) {
  stopClock();
  try {
    const url = URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 100);'], { type: 'text/javascript' }));
    const w = new Worker(url);
    URL.revokeObjectURL(url);
    w.onmessage = fn;
    clock = { stop: () => w.terminate() };
  } catch {
    const id = setInterval(fn, 100);
    clock = { stop: () => clearInterval(id) };
  }
}
function stopClock() { if (clock) { clock.stop(); clock = null; } }

// Ends any room session (closing it for guests when hosting) and returns to solo.
function leaveRoom() {
  if (!inRoom()) return;
  const r = session.room;
  r.onChange = null;
  if (session.kind === 'host') r.close(); else if (r.status !== 'closed' && r.status !== 'refused') r.leave();
  if (roomNet) { roomNet.close(); roomNet = null; }
  stopClock();
  session = solo; state = null; view = null; roomCode = null; seenDeal = 0;
  clearTimeout(resultTimer);
}
function toTitle() {
  leaveRoom(); joinAttempt++;
  // Back at the title the invite is spent: a reload should not rejoin.
  if (location.search) history.replaceState(null, '', location.pathname + location.hash);
  tableMusic = false; audio.music(false); ost.setScene('intro');
  view = null;
  setScreen('title'); $('start').focus();
}

function showNotice(title, text, retry) {
  $('notice-title').textContent = title;
  $('notice-text').textContent = text;
  $('notice-retry').hidden = !retry;
  noticeRetry = retry || null;
  tableMusic = false; audio.music(false);
  setScreen('notice');
  (retry ? $('notice-retry') : $('notice-ok')).focus();
}
let noticeRetry = null;

async function createLobby() {
  leaveRoom();
  const room = createHost({ L, hostName: savedName() || 'Host', settings: lobbySettings(), now: () => performance.now(), random: mulberry(freshSeed()) });
  session = hostSession(room); seenDeal = 0; roomCode = null;
  room.onChange = onRoom;
  startClock(() => room.pump());
  showLobby();
  try {
    const net = await hostRoom({ attach: ch => room.attach(ch), onTrouble: t => console.debug('Bluff Harbour lobby: ' + t) });
    if (session.room !== room) { net.close(); return; }
    roomNet = net; roomCode = net.code;
    paintLobby();
    $('invite-copy').focus();
  } catch (e) {
    if (session.room !== room) return;
    leaveRoom();
    showNotice('No lobby this time', failureText(e, 'host'), createLobby);
  }
}

// What the code field says when its text is not a room code.
const CODE_HELP = {
  empty: 'Type the room code first: six letters and digits, like K7MP2Q.',
  link: 'That link has no room code in it. Ask the host for the invite link or the six-character code.',
  format: 'That is not a room code. Codes are six letters and digits, like K7MP2Q (never 0, O, 1, I or L).',
};
async function joinLobby() {
  if (joinManual) {
    const r = parseRoomCode($('join-input').value);
    if (r.error) {
      $('join-status').textContent = CODE_HELP[r.error];
      $('join-input').setAttribute('aria-invalid', 'true'); $('join-input').focus();
      return;
    }
    joinCode = r.code; $('join-input').value = r.code; $('join-input').removeAttribute('aria-invalid');
  }
  const name = cleanName($('join-name').value, '');
  if (!name) { $('join-status').textContent = 'Pick a name first: the others see it at the table.'; $('join-name').focus(); return; }
  store.set('name', name);
  // A typed code becomes the page's invite: a reload rejoins the same seat, as from a link.
  if (joinManual) history.replaceState(null, '', location.pathname + '?room=' + joinCode + location.hash);
  leaveRoom();
  const attempt = ++joinAttempt;
  const saved = store.get('room', null);
  const resume = saved && saved.code === joinCode && typeof saved.secret === 'string' ? saved.secret : undefined;
  $('join-go').disabled = true; $('join-name').disabled = true; $('join-input').disabled = true;
  $('join-status').textContent = 'Rowing out to the table\u2026';
  let room = null;
  try {
    const ch = await joinRoom({ code: joinCode, onText: t => room?.receive(t), onClose: () => room?.dropped() });
    if (attempt !== joinAttempt) { ch.close(); return; }
    room = createGuest({ channel: ch, name, resume, now: () => performance.now() });
    roomNet = ch;
    session = guestSession(room); seenDeal = 0; roomCode = joinCode;
    room.onChange = onRoom;
    startClock(() => room.pulse());
    room.start();
  } catch (e) {
    if (attempt === joinAttempt) showNotice('Could not join', failureText(e, 'guest'), () => { setScreen('join'); joinLobby(); });
  } finally {
    $('join-go').disabled = false; $('join-name').disabled = false; $('join-input').disabled = false;
  }
}

// Host and guest rooms call this whenever something changed.
function onRoom() {
  const r = session.room;
  if (!r) return;
  if (session.kind === 'guest') {
    if (r.secret && r.secret !== store.get('room', null)?.secret) store.set('room', { code: roomCode, secret: r.secret });
    if (r.status === 'refused' || r.status === 'closed') return roomEnded(r);
    if (r.status === 'joining') return;
  }
  const table = session.kind === 'host' ? r.mode === 'table' : r.status === 'table';
  const deal = session.kind === 'host' ? r.deals : r.deal;
  if (table) {
    if (deal !== seenDeal) { seenDeal = deal; enterTable(); }
    else if (screen === 'table' || screen === 'result') refresh();
  } else if (screen !== 'lobby') showLobby();
  else paintLobby();
}

function roomEnded(r) {
  // A guest whose own network dropped sees the same close as a host leaving; its saved seat stays so the link rejoins.
  const reason = r.reason, offline = navigator.onLine === false;
  if ((reason === 'host-left' || reason === 'closed') && !offline) store.set('room', null);
  leaveRoom();
  if (reason === 'full') showNotice('The table is full', `Six people are already in this lobby. Ask the host to make room, or play solo.`);
  else if (reason === 'replaced') showNotice('Playing in another tab', 'You opened this table in another tab or window. Your seat moved there.');
  else if (reason === 'version') showNotice('Different version', 'The host is running a different version of Bluff Harbour. Reload the page and try again.');
  else if (reason === 'lost') showNotice('Could not join', 'The connection to the host closed before you got in. Try the link again.');
  else if (offline) showNotice('Connection lost', 'This device went offline, so it left the table. When you are back online, open the invite link again to take your seat back.');
  else showNotice('The host left', 'The table is closed. Thanks for playing!');
}

function showLobby() {
  clearTimeout(resultTimer);
  tableMusic = false; audio.music(false); ost.setScene('intro');
  view = null;
  $('lobby-name').value = session.kind === 'host' ? (savedName() || '') : savedName();
  setScreen('lobby');
  paintLobby();
}

function paintLobby() {
  if (!inRoom()) return;
  const host = session.kind === 'host', r = session.room;
  const l = host ? r.lobby() : r.lobby;
  $('lobby-title').textContent = host ? 'Your lobby' : 'The lobby';
  const link = roomCode ? inviteLink(roomCode) : '';
  $('invite-link').value = link || 'Opening the harbour\u2026';
  $('invite-copy').disabled = !link;
  $('invite-share').hidden = !canShare();
  $('invite-share').disabled = !link;
  $('lobby-code').textContent = roomCode || '\u2026';
  if (!l) { $('lobby-status').textContent = 'Getting the table list\u2026'; return; }
  const list = $('lobby-players');
  list.replaceChildren(...l.players.map(p => {
    const li = document.createElement('li');
    li.className = p.connected ? '' : 'away';
    const nm = document.createElement('span'); nm.className = 'pl-name'; nm.textContent = p.name;
    li.append(nm);
    const tag = (text, cls) => { const s = document.createElement('span'); s.className = 'pl-tag ' + cls; s.textContent = text; li.append(s); };
    if (p.host) tag('Host', 'host');
    if (p.you) tag('You', 'you');
    if (!p.connected) tag('Away', 'off');
    return li;
  }));
  const people = Math.min(MAX_HUMANS, l.players.filter(p => p.connected).length);
  $('lobby-count').textContent = `${l.players.length} of ${MAX_HUMANS}`;
  const bots = botsFor(people, l.settings.bots);
  $('bots-val').textContent = `${bots} computer player${bots === 1 ? '' : 's'}`;
  $('lobby-seats').textContent = `${people + bots} seats at the table`;
  $('bots-down').disabled = !host || bots <= Math.max(0, 2 - people);
  $('bots-up').disabled = !host || bots >= Math.min(5, MAX_HUMANS - people);
  $('lb-wild').checked = l.settings.onesWild; $('lb-exact').checked = l.settings.exactCall;
  $('lb-wild').disabled = !host; $('lb-exact').disabled = !host;
  $('lobby-settings').classList.toggle('readonly', !host);
  $('lobby-start').hidden = !host;
  $('lobby-start').disabled = !roomCode;
  $('lobby-leave').textContent = host ? 'Close lobby' : 'Leave';
  $('lobby-status').textContent = host
    ? (roomCode ? 'Send the link or read out the room code. Start when everyone is here; computer players fill the empty seats.' : 'Opening the harbour\u2026')
    : 'Waiting for the host to start the table.';
}

function hostSet(patch) {
  if (session.kind !== 'host') return;
  const s = cleanSettings(Object.assign(session.room.settings, patch));
  store.set('lobby', s);
  session.room.setSettings(s);
}
function stepBots(d) {
  if (session.kind !== 'host') return;
  const l = session.room.lobby(), people = Math.min(MAX_HUMANS, l.players.filter(p => p.connected).length);
  const next = botsFor(people, l.settings.bots) + d;
  if (next < Math.max(0, 2 - people) || next > Math.min(5, MAX_HUMANS - people)) return;
  audio.sfx('pick'); hostSet({ bots: next });
}
function commitName() {
  const name = cleanName($('lobby-name').value, '');
  if (!name) { $('lobby-name').value = savedName(); return; }
  $('lobby-name').value = name;
  if (name === savedName() && session.kind === 'guest') return;
  store.set('name', name);
  if (session.kind === 'host') session.room.setName(name);
  else if (session.kind === 'guest') session.room.setName(name);
}
async function copyInvite() {
  const link = $('invite-link').value;
  if (!roomCode) return;
  let ok = false;
  try { await navigator.clipboard.writeText(link); ok = true; } catch {
    try { $('invite-link').select(); ok = document.execCommand('copy'); } catch { ok = false; }
  }
  $('invite-copy').textContent = ok ? 'Copied!' : 'Select & copy';
  if (!ok) $('invite-link').select();
  clearTimeout(copyInvite.t); copyInvite.t = setTimeout(() => { $('invite-copy').textContent = 'Copy'; }, 1600);
}
// Inside the Android app the host's share sheet; otherwise the browser's, where there is one. Copy stays either way.
const canShare = () => typeof globalThis.BluffHarbourHost?.share === 'function' || typeof navigator.share === 'function';
async function shareInvite() {
  if (!roomCode) return;
  const text = `Join my Bluff Harbour table: ${inviteLink(roomCode)} (room ${roomCode})`;
  const host = globalThis.BluffHarbourHost;
  if (typeof host?.share === 'function') { host.share(text); return; }
  try { await navigator.share({ title: 'Bluff Harbour', text }); } catch { /* dismissed or refused: Copy still works */ }
}

$('bots-down').addEventListener('click', () => stepBots(-1));
$('bots-up').addEventListener('click', () => stepBots(1));
$('lb-wild').addEventListener('change', e => { audio.sfx('pick'); hostSet({ onesWild: e.target.checked }); });
$('lb-exact').addEventListener('change', e => { audio.sfx('pick'); hostSet({ exactCall: e.target.checked }); });
$('lobby-name').addEventListener('change', commitName);
$('invite-copy').addEventListener('click', () => { audio.sfx('click'); copyInvite(); });
$('invite-share').addEventListener('click', () => { audio.sfx('click'); shareInvite(); });
$('invite-link').addEventListener('focus', e => e.target.select());
$('lobby-start').addEventListener('click', () => { if (session.kind !== 'host') return; audio.unlock(); audio.sfx('click'); commitName(); session.room.deal(); });
$('lobby-leave').addEventListener('click', () => { audio.sfx('click'); toTitle(); });
$('join-go').addEventListener('click', () => { audio.unlock(); audio.sfx('click'); joinLobby(); });
$('join-back').addEventListener('click', () => { audio.sfx('click'); toTitle(); });
$('join-input').addEventListener('input', () => { $('join-input').removeAttribute('aria-invalid'); if (!$('join-go').disabled) $('join-status').textContent = ''; });
$('notice-ok').addEventListener('click', () => { audio.sfx('click'); toTitle(); });
$('notice-retry').addEventListener('click', () => { audio.sfx('click'); const f = noticeRetry; if (f) f(); });
$('res-lobby').addEventListener('click', () => { audio.sfx('click'); if (session.kind === 'host') session.room.toLobby(); });
// Closing the page: the host tells guests the table is closed; a guest frees its seat for the advisor at once.
addEventListener('pagehide', () => { if (inRoom()) { const r = session.room; if (session.kind === 'host') r.close(); else r.leave(); } });

// From an invite link the code is known; from the title's Join lobby the player types or pastes it.
function showJoin(manual = false) {
  joinManual = manual;
  $('join-app').hidden = true;
  $('join-invited').hidden = manual; $('join-ask').hidden = !manual; $('join-code-field').hidden = !manual;
  $('join-back').textContent = manual ? 'Back' : 'Play solo instead';
  $('join-code').textContent = joinCode || '';
  $('join-name').value = savedName();
  $('join-status').textContent = '';
  $('join-input').removeAttribute('aria-invalid');
  if (manual) { $('join-input').value = ''; setScreen('join'); $('join-input').focus(); return; }
  if (!joinCode) { showNotice('That link looks broken', 'The room code in the link is missing or malformed. Ask the host for a fresh link, or play solo.'); return; }
  if (!canLobby) { showNotice('Lobbies need a browser tab', 'This page cannot open network connections here. Open the invite link directly in your browser to join the table.'); return; }
  setScreen('join');
  $('join-app').href = 'app/?room=' + encodeURIComponent(joinCode);
  $('join-app').hidden = inApp || !onAndroid;
  // Coming back to a table you sat at: rejoin with the saved seat straight away.
  const saved = store.get('room', null);
  if (saved && saved.code === joinCode && saved.secret && savedName()) joinLobby();
  else $('join-name').focus();
}

// ---------- menus ----------
const gesture = () => audio.unlock();
$('lobby-pair').hidden = !canLobby;
$('app-link').hidden = inApp || !canLobby;
$('start').addEventListener('click', () => { gesture(); audio.sfx('click'); startTable(); });
$('btn-lobby').addEventListener('click', () => { gesture(); audio.sfx('click'); createLobby(); });
$('btn-join').addEventListener('click', () => { gesture(); audio.sfx('click'); showJoin(true); });
$('btn-setup').addEventListener('click', () => { gesture(); audio.sfx('click'); buildSetup(); setScreen('setup'); $('setup-go').focus(); });
$('btn-how').addEventListener('click', () => { gesture(); audio.sfx('click'); setScreen('howto'); $('how-back').focus(); });
$('how-back').addEventListener('click', () => { audio.sfx('click'); setScreen('title'); $('start').focus(); });
$('again').addEventListener('click', () => { audio.sfx('click'); if (session.kind === 'host') session.room.deal(); else startTable(); });
$('res-setup').addEventListener('click', () => { audio.sfx('click'); buildSetup(); setScreen('setup'); });
$('res-title-btn').addEventListener('click', () => { audio.sfx('click'); toTitle(); });
$('mute').addEventListener('click', e => { e.currentTarget.blur(); toggleMute(); });
function toggleMute() { audio.unlock(); audio.setMuted(!audio.isMuted()); ost.setMuted(audio.isMuted()); store.set('muted', audio.isMuted()); syncMute(); }

// ---------- keyboard ----------
addEventListener('keydown', e => {
  // Typing a name: keys belong to the field; Enter commits it.
  if (e.target instanceof HTMLInputElement && (e.target.type === 'text' || e.target.type === 'url')) {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.target.id === 'join-name') $('join-go').click();
      else if (e.target.id === 'join-input') { if ($('join-name').value.trim()) $('join-go').click(); else $('join-name').focus(); }
      else if (e.target.id === 'lobby-name') commitName();
    }
    return;
  }
  if (e.repeat && !/Arrow/.test(e.key)) return;
  const k = e.key;
  if (k === 'm' || k === 'M') { toggleMute(); return; }
  if (k === 'n' || k === 'N') { ost.next(); return; }
  if (k === 'p' || k === 'P') { ost.toggle(); return; }
  if (screen === 'title') {
    if (k === 'Enter' || k === ' ') { if (document.activeElement?.tagName !== 'BUTTON') { e.preventDefault(); $('start').click(); } }
    return;
  }
  if (screen === 'howto' && (k === 'Escape' || k === 'Enter')) { e.preventDefault(); $('how-back').click(); return; }
  if (screen === 'setup' && k === 'Escape') { $('setup-back').click(); return; }
  if (screen === 'notice' && k === 'Escape') { $('notice-ok').click(); return; }
  if (screen === 'result' && k === ' ' && session.kind !== 'guest') { e.preventDefault(); $('again').click(); return; }
  if (screen !== 'table' || !view) return;
  if (view.phase === 'reveal' && (k === ' ' || k === 'Enter')) { e.preventDefault(); doContinue(); return; }
  if (!myTurn()) return;
  if (k === 'ArrowUp') { e.preventDefault(); stepQty(1); }
  else if (k === 'ArrowDown') { e.preventDefault(); stepQty(-1); }
  else if (k === 'ArrowLeft' || k === 'ArrowRight') {
    e.preventDefault();
    const dir = k === 'ArrowLeft' ? -1 : 1;
    for (let f = pick.face + dir; f >= 1 && f <= 6; f += dir) if (faceSelectable(f)) { setFace(f); break; }
  }
  else if (/^[1-6]$/.test(k)) setFace(+k);
  else if (k === 'Enter') { e.preventDefault(); if (document.activeElement?.tagName === 'BUTTON' && document.activeElement !== document.body) return; doBid(); }
  else if (k === 'l' || k === 'L') doCall();
  else if (k === 's' || k === 'S') doExact();
  else if (k === 'a' || k === 'A') askAdvice();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) { paused = true; } else { paused = false; last = performance.now(); acc = 0; } });

// ---------- loop: fixed 60 Hz step, logic at meta.tickRate (solo; rooms are paced by their clock) ----------
const STEP = 1000 / 60, LOGIC_EVERY = Math.round(60 / L.meta.tickRate);
let acc = 0, last = performance.now(), steps = 0, paused = false, fps = 60, frames = 0, fpsT = last;
function frame(now) {
  const dt = Math.min(250, now - last); last = now;
  if (!paused) {
    acc += dt;
    while (acc >= STEP) {
      acc -= STEP; steps++;
      if (screen === 'table' && session === solo && state && view.phase !== 'over' && steps % LOGIC_EVERY === 0) logicTick();
    }
  }
  frames++; if (now - fpsT >= 1000) { fps = Math.round(frames * 1000 / (now - fpsT)); frames = 0; fpsT = now; }
  g.setTransform(pxScale, 0, 0, pxScale, 0, 0);
  if (view) {
    const hud = { ghost: myTurn() && legal(pick) ? { qty: pick.qty, face: pick.face } : null };
    renderer.draw(view, now, hud);
    if (screen === 'table') updateClock((steps % LOGIC_EVERY) / LOGIC_EVERY);
  } else renderer.draw(idleView, now, { ghost: null });
  requestAnimationFrame(frame);
}

// A quiet table behind the title screen.
const idleView = (() => {
  const s = L.setup({ tick: 0, now: 0, random: mulberry(7) }, ['title']);
  const v = L.viewFor(s, 'title', { tick: 0, now: 0 });
  return { ...v, phase: 'bidding', turn: -1, bid: null, events: [], seats: v.seats.map((seat, i) => ({ ...seat, dice: i === v.you ? seat.dice : null })) };
})();

// ---------- self-tests (deterministic invariants from design/plan.md) ----------
function scratchGames(n, seed) {
  const sctx = { tick: 0, now: 0, random: mulberry(seed) };
  const out = { games: 0, bidsRise: true, diceNeverUp: true, oneDiePerCall: true, outNeverActs: true, oneSurvivor: true, detail: '' };
  for (let gi = 0; gi < n; gi++) {
    const seats = 2 + (gi % 5), wild = gi % 2 === 1, exact = gi % 3 === 2;
    sctx.tick = 0;
    let s = L.setup(sctx, ['t']);
    s = L.applyAction(s, 't', { type: 'newTable', bots: seats - 1, onesWild: wild, exactCall: exact }, sctx);
    const total = st => st.seats.reduce((a, x) => a + x.count, 0);
    let guard = 0;
    while (!L.isGameOver(s, sctx).over && guard++ < 20000) {
      const before = { total: total(s), bid: s.bid ? { ...s.bid } : null, phase: s.phase, round: s.round, counts: s.seats.map(x => x.count) };
      sctx.tick = (s.tick || 0) + 1; sctx.now = sctx.tick * 100;
      s = L.applyAction(s, null, { type: 'tick' }, sctx);
      const me = s.seats.findIndex(x => x.id === 't');
      if (s.seats[me].count === 0) {
        for (const a of [{ type: 'bid', qty: 99, face: 6 }, { type: 'call' }, { type: 'auto' }, { type: 'exact' }]) if (L.validateAction(s, 't', a, sctx)) { out.outNeverActs = false; out.detail ||= `out seat accepted ${a.type}`; }
      }
      if (L.validateAction(s, 't', { type: 'auto' }, sctx)) s = L.applyAction(s, 't', { type: 'auto' }, sctx);
      if (L.validateAction(s, 't', { type: 'continue' }, sctx)) s = L.applyAction(s, 't', { type: 'continue' }, sctx);
      if (total(s) > before.total) { out.diceNeverUp = false; out.detail ||= 'dice increased'; }
      if (s.phase === 'bidding' && s.seats[s.turn]?.count === 0) { out.outNeverActs = false; out.detail ||= 'turn on an out seat'; }
      if (s.round === before.round && before.bid && s.bid && s.phase === 'bidding' && !(s.bid.qty === before.bid.qty && s.bid.face === before.bid.face) && !L.isRaise(s.bid, before.bid, s.rules.onesWild)) { out.bidsRise = false; out.detail ||= 'bid fell'; }
      if (s.reveal && s.reveal.kind === 'call' && before.phase === 'bidding' && s.phase !== 'bidding') {
        const lost = before.counts.reduce((a, c, i) => a + (c - s.seats[i].count), 0);
        if (lost !== 1 && s.phase === 'reveal') { out.oneDiePerCall = false; out.detail ||= `call removed ${lost} dice`; }
      }
    }
    const live = s.seats.filter(x => x.count > 0).length;
    if (live !== 1 || s.winner == null || s.seats[s.winner].count === 0) { out.oneSurvivor = false; out.detail ||= `ended with ${live} live seats`; }
    out.games++;
  }
  return out;
}
function hiddenCheck() {
  let s = state;
  const sctx = { tick: 0, now: 0, random: mulberry(99) };
  if (!s || s.phase !== 'bidding') { s = L.setup(sctx, [SELF]); s = L.applyAction(s, SELF, { type: 'newTable', bots: 5, onesWild: false, exactCall: true }, sctx); }
  const v1 = L.viewFor(s, SELF, sctx);
  const clone = JSON.parse(JSON.stringify(s)), rnd = mulberry(1234);
  clone.seats.forEach(x => { if (x.id !== SELF) x.dice = x.dice.map(() => 1 + Math.floor(rnd() * 6)); });
  const v2 = L.viewFor(clone, SELF, sctx);
  const othersNull = v1.seats.every((x, i) => i === v1.you || x.dice === null);
  return { pass: othersNull && JSON.stringify(v1) === JSON.stringify(v2), detail: `others' dice null: ${othersNull}; view unchanged when hidden dice change: ${JSON.stringify(v1) === JSON.stringify(v2)}` };
}
// Proves the picker offers exactly the legal raises (ones included): the live view, then fixed standing bids under
// both rule sets, including ceilings where a face has no legal quantity. Also checks the face-switch snap.
function pickerCheck() {
  const real = view, realPick = pick;
  let base = real;
  if (!base) { const sctx = { tick: 0, now: 0, random: mulberry(7) }; base = L.viewFor(L.setup(sctx, [SELF]), SELF, sctx); }
  let bad = 0, offered = 0, ones = 0, cases = 0, dead = 0;
  const notes = [];
  const probe = (bid, wild, total) => {
    view = { ...base, bid, totalDice: total, rules: { ...base.rules, onesWild: wild } };
    cases++;
    let any = false;
    for (let f = 1; f <= 6; f++) {
      if (!faceSelectable(f)) dead++;
      for (let q = 1; q <= total; q++) {
        const reachable = faceSelectable(f) && q >= minQty(f);
        const ok = L.isRaise({ qty: q, face: f }, bid, wild);
        if (reachable !== ok || reachable !== legal({ qty: q, face: f })) { bad++; notes.push(`${q}x${f} over ${bid ? bid.qty + 'x' + bid.face : '-'} wild=${wild}`); }
        if (reachable) { offered++; any = true; if (f === 1 && wild) ones++; }
      }
    }
    for (let f = 1; f <= 6; f++) for (const q of [1, total]) {
      pick = { qty: q, face: f }; clampPick();
      if (any ? !legal(pick) : (pick.qty < 1 || pick.qty > total)) { bad++; notes.push(`clamp ${q}x${f} -> ${pick.qty}x${pick.face}`); }
    }
  };
  try {
    if (real && real.phase === 'bidding') probe(real.bid, real.rules.onesWild, real.totalDice);
    const T = 30;
    const bids = [null, { qty: 5, face: 4 }, { qty: 4, face: 6 }, { qty: 3, face: 1 }, { qty: 6, face: 5 }, { qty: 15, face: 6 }, { qty: T, face: 6 }, { qty: 15, face: 1 }, { qty: T, face: 1 }];
    for (const wild of [true, false]) for (const bid of bids) probe(bid, wild, T);
    view = { ...base, bid: { qty: 6, face: 5 }, totalDice: T, rules: { ...base.rules, onesWild: true } };
    const snap = switchFaceQty({ qty: minQty(6), face: 6 }, 1);
    if (snap !== 3) { bad++; notes.push(`6x5 standing: tapping ones offered ${snap}`); }
  } finally { view = real; pick = realPick; }
  let btns = 0;
  if (view && myTurn()) for (let f = 1; f <= 6; f++) if (faceBtns[f - 1].disabled !== !faceSelectable(f) || faceBtns[f - 1].classList.contains('wild') !== (f === 1 && view.rules.onesWild)) btns++;
  return { pass: bad === 0 && btns === 0 && ones > 0 && dead > 0, detail: `${cases} tables, ${offered} selectable bids (${ones} on wild ones), ${dead} faces with no legal raise, ${bad} illegal, ${btns} button mismatches${notes.length ? ': ' + notes.slice(0, 3).join('; ') : ''}` };
}
function runSelfTests() {
  const t0 = performance.now();
  const sweep = scratchGames(25, 4242);
  return {
    hiddenDice: hiddenCheck(),
    bidsOnlyRise: { pass: sweep.bidsRise, detail: `${sweep.games} scratch games ${sweep.detail}` },
    oneDiePerChallenge: { pass: sweep.oneDiePerCall && sweep.diceNeverUp, detail: `dice never increased: ${sweep.diceNeverUp}` },
    eliminatedNeverAct: { pass: sweep.outNeverActs, detail: sweep.detail || 'ok' },
    endsWithOneSeat: { pass: sweep.oneSurvivor, detail: `${sweep.games} games in ${Math.round(performance.now() - t0)} ms` },
    pickerOnlyLegal: pickerCheck(),
    liveTable: {
      pass: live.leaks === 0 && live.bidsFell === 0 && live.diceUp === 0,
      detail: `${live.views} views, ${live.challenges} challenges resolved, leaks ${live.leaks}, falling bids ${live.bidsFell}, dice increases ${live.diceUp}`,
    },
  };
}

// ---------- test hook ----------
window.__omGame = {
  getState: () => ({
    selfId: view?.selfId ?? SELF,
    phase: screen === 'loading' ? 'loading' : (screen === 'table' || screen === 'result') ? (view?.result || 'playing') : 'ready',
    result: view?.result ?? null,
    screen,
    players: screen === 'table' || screen === 'result' ? (view?.players ?? {}) : {},
    view: view ? JSON.parse(JSON.stringify(view)) : null,
  }),
  getStats: () => ({ fps, tick: inRoom() ? Math.floor(session.tickNow(0)) : state?.tick ?? 0, entities: view?.seats.length ?? 0, round: view?.round ?? 0, drawCalls: 1 }),
  // Room status for tests: no state, no secrets.
  getRoom: () => (inRoom() ? { kind: session.kind, code: roomCode, deal: seenDeal, status: session.kind === 'guest' ? session.room.status : session.room.mode, lobby: session.kind === 'host' ? session.room.lobby() : session.room.lobby } : { kind: 'solo' }),
  sendAction: a => { if (session === solo && screen !== 'table') startTable(); return send(a); },
  runSelfTests,
};

// ---------- boot: short preloader, then the title (or the join screen for an invite link) ----------
setScreen('title'); screen = 'loading'; stage.dataset.screen = 'title';
$('start').disabled = true;
const bootT = performance.now();
(function preload() {
  const p = Math.min(1, (performance.now() - bootT) / 450);
  $('preload-fill').style.width = (p * 100).toFixed(0) + '%';
  if (p < 1) return requestAnimationFrame(preload);
  $('preload').classList.add('done'); $('start').disabled = false; screen = 'title'; $('start').focus({ preventScroll: true });
  if (roomParam !== null) showJoin();
  else if (new URLSearchParams(location.search).has('autostart')) startTable();
})();
requestAnimationFrame(frame);
