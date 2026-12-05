#!/usr/bin/env node
// Bluff Harbour — standalone rules harness (Node ESM, no dependencies).
//
// Run from the worktree root:
//   node bluff-harbour/design/tests/harness.mjs
//
// Plays 5,000+ complete games against ../../logic.js, sweeping seat counts 2–6,
// all four house-rule combinations, one to four human seats and four human
// policies (advisor, random legal, always-call, idle). It checks the hard
// invariants from design/plan.md and design/lanes.md, including a differential
// hidden-information test: every human view must be byte-identical after every
// other seat's dice are replaced with fresh values.
//
// Exit code 0 = every invariant held and coverage was met; 1 = failure.

import * as logic from '../../logic.js';

// ---------------------------------------------------------------------------
// Contract guard — fail loudly when logic.js is still the starter scaffold.
// ---------------------------------------------------------------------------

const REQUIRED_FUNCTIONS = ['setup', 'validateAction', 'applyAction', 'isGameOver', 'viewFor'];

if (!logic.meta || typeof logic.meta !== 'object') {
  console.error('harness: logic.js does not export a meta object; cannot run.');
  process.exit(1);
}
for (const name of REQUIRED_FUNCTIONS) {
  if (typeof logic[name] !== 'function') {
    console.error(`harness: logic.js is missing the required export ${name}(); cannot run.`);
    process.exit(1);
  }
}
if (!Number.isInteger(logic.meta.maxPlayers) || logic.meta.maxPlayers < 6) {
  console.error(
    `harness: logic.js is still the starter scaffold (meta.maxPlayers=${logic.meta.maxPlayers}); ` +
    'Bluff Harbour needs maxPlayers 6 with the liar\'s-dice rules. Nothing was run.',
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Constants and shared counters
// ---------------------------------------------------------------------------

const LIMIT_MS = 50;
const MAX_TICKS = 20000;
const SOLO_GAMES_PER_SEAT = 1050;       // margin over the >= 1000 requirement
const GAMES_PER_SESSION = 6;            // first game from setup(), rest via newTable
const HIDDEN_SAMPLES_PER_GAME = 6;      // one per round, first six rounds
const HIDDEN_SAMPLES_MIN = 20000;
const MIN_GAMES = 5000;
const MIN_GAMES_PER_SEAT = 1000;

const POLICIES = ['auto', 'random', 'always-call', 'idle'];
const RULE_COMBOS = [
  { onesWild: false, exactCall: false },
  { onesWild: true, exactCall: false },
  { onesWild: false, exactCall: true },
  { onesWild: true, exactCall: true },
];

const TICK_RATE = Number.isFinite(logic.meta.tickRate) && logic.meta.tickRate > 0
  ? logic.meta.tickRate
  : 10;
const TICK_MS = 1000 / TICK_RATE;

const stats = {
  gamesStarted: 0,
  gamesCompleted: 0,
  gamesAborted: 0,
  startedBySeats: new Map(),
  completedBySeats: new Map(),
  byRules: new Map(),
  byPolicy: new Map(),
  actions: {
    auto: 0,
    randomBid: 0,
    randomCall: 0,
    randomExact: 0,
    alwaysOpen: 0,
    alwaysCall: 0,
    idleTurns: 0,
    continueApplied: 0,
    newTable: 0,
    appliedBid: 0,
    appliedCall: 0,
    appliedExact: 0,
  },
  reveals: { call: 0, exact: 0, timeout: 0, exactCorrect: 0, exactWrong: 0 },
  hiddenSamples: 0,
  hiddenViewCalls: 0,
  calls: { setup: 0, validateAction: 0, applyAction: 0, viewFor: 0 },
  maxMs: { setup: 0, validateAction: 0, applyAction: 0, viewFor: 0 },
  totalTicks: 0,
  maxTicksPerGame: 0,
  instantPlayouts: 0,
  v2: {
    botViewChecks: 0,
    setupIdCollisionChecks: 0,
    lastHumanCallExactReveals: 0,
    lastHumanRevealsVerified: 0,
    lastHumanRevealMissing: 0,
    timeoutLastHumanPlayouts: 0,
  },
  failures: { total: 0, byCode: Object.create(null) },
  ones: {
    wildOnesBids: 0,
    wildOnesReveals: 0,
    legalityProbes: 0,
    legalityBids: 0,
    isRaiseCases: 0,
    scenarioChecks: 0,
  },
  bots: {
    decisionChecks: 0,
    decisionsByKind: { bid: 0, call: 0, exact: 0 },
    readsChecks: 0,
    setupOptionChecks: 0,
  },
};

const failureDetails = [];
const FAILURE_DETAIL_LIMIT = 30;

function seedText(seed) {
  return `0x${(seed >>> 0).toString(16).padStart(8, '0')}`;
}

function fail(g, code, message) {
  stats.failures.total += 1;
  stats.failures.byCode[code] = (stats.failures.byCode[code] || 0) + 1;
  if (failureDetails.length < FAILURE_DETAIL_LIMIT) {
    const seed = g && Number.isFinite(g.seed) ? seedText(g.seed) : '?';
    const seats = g && Number.isFinite(g.seatCount) ? g.seatCount : '?';
    const tick = g && g.state && Number.isFinite(g.state.tick) ? g.state.tick : '?';
    const round = g && g.state && Number.isFinite(g.state.round) ? g.state.round : '?';
    failureDetails.push(`[${code}] seed=${seed} seats=${seats} tick=${tick} round=${round} :: ${message}`);
  }
}

function errText(err) {
  if (!err) return String(err);
  const stack = err.stack ? String(err.stack).split('\n').slice(0, 3).join(' | ') : '';
  return `${err.name || 'Error'}: ${err.message}${stack ? ` (${stack})` : ''}`;
}

// ---------------------------------------------------------------------------
// Deterministic randomness
// ---------------------------------------------------------------------------

function makeRng(seed) {
  let s = seed >>> 0;
  return function random() {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeCtx(seed) {
  const random = makeRng(seed);
  return {
    tick: 0,
    now: 0,
    random() {
      return random();
    },
  };
}

function syncCtx(ctx, state) {
  if (state && Number.isFinite(state.tick)) ctx.tick = state.tick;
  ctx.now = ctx.tick * TICK_MS;
}

let seedCounter = 0x1a2b3c4d;
function nextSeed() {
  seedCounter = (Math.imul(seedCounter, 1664525) + 1013904223) >>> 0;
  return seedCounter || 1;
}

// ---------------------------------------------------------------------------
// Timing wrappers — every call must stay under 50 ms, and we record the max.
// ---------------------------------------------------------------------------

function timed(g, kind, fn) {
  const t0 = performance.now();
  let value;
  try {
    value = fn();
  } catch (err) {
    const ms = performance.now() - t0;
    stats.calls[kind] += 1;
    stats.maxMs[kind] = Math.max(stats.maxMs[kind], ms);
    fail(g, 'callThrew', `${kind} threw after ${ms.toFixed(2)} ms: ${errText(err)}`);
    throw err;
  }
  const ms = performance.now() - t0;
  stats.calls[kind] += 1;
  stats.maxMs[kind] = Math.max(stats.maxMs[kind], ms);
  if (ms >= LIMIT_MS) {
    fail(g, 'slowCall', `${kind} took ${ms.toFixed(2)} ms (limit ${LIMIT_MS} ms)`);
  }
  return value;
}

function callSetup(g) {
  return timed(g, 'setup', () => logic.setup(g.ctx, g.humanIds));
}

function callValidate(g, state, playerId, action) {
  const value = timed(g, 'validateAction', () => logic.validateAction(state, playerId, action, g.ctx));
  if (typeof value !== 'boolean') {
    fail(g, 'validateNotBoolean', `validateAction returned ${typeof value} (${String(value)}), expected boolean`);
    return false;
  }
  return value;
}

function callApply(g, state, playerId, action) {
  const next = timed(g, 'applyAction', () => logic.applyAction(state, playerId, action, g.ctx));
  if (next === null || typeof next !== 'object' || typeof next.then === 'function') {
    const what = next === null ? 'null' : typeof next;
    throw new Error(`applyAction returned ${what}; it must return the synchronous state object`);
  }
  return next;
}

function callView(g, state, playerId) {
  const view = timed(g, 'viewFor', () => logic.viewFor(state, playerId, g.ctx));
  if (view === null || typeof view !== 'object') {
    fail(g, 'viewNotObject', `viewFor(${playerId}) returned ${view === null ? 'null' : typeof view}`);
    return null;
  }
  return view;
}

// ---------------------------------------------------------------------------
// Small state helpers
// ---------------------------------------------------------------------------

function rulesOf(state) {
  const r = (state && state.rules) || {};
  return { onesWild: !!r.onesWild, exactCall: !!r.exactCall };
}

function rulesKey(rules) {
  return `${rules.onesWild ? 'wild' : 'plain'}/${rules.exactCall ? 'exact' : 'call'}`;
}

function totalDice(state) {
  if (!state || !Array.isArray(state.seats)) return 0;
  let total = 0;
  for (const seat of state.seats) total += Number.isInteger(seat.count) ? seat.count : 0;
  return total;
}

function countsOf(state) {
  return state.seats.map((seat) => seat.count);
}

function seatIndexOf(state, id) {
  if (!state || !Array.isArray(state.seats)) return -1;
  for (let i = 0; i < state.seats.length; i += 1) {
    if (state.seats[i].id === id) return i;
  }
  return -1;
}

// Independent raise oracle. Under wild ones a bid on ones ranks as
// [2*qty, 7] and any other face as [qty, face]; otherwise plain [qty, face].
function oracleKey(bid, onesWild) {
  if (onesWild && bid.face === 1) return [2 * bid.qty, 7];
  return [bid.qty, bid.face];
}

function isStrictRaise(bid, previous, onesWild) {
  if (!previous) return true;
  if (!bid) return false;
  const a = oracleKey(bid, onesWild);
  const b = oracleKey(previous, onesWild);
  return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}

function oracleLegalBid(state, qty, face) {
  if (qty < 1 || qty > totalDice(state) || face < 1 || face > 6) return false;
  return isStrictRaise({ qty, face }, state.bid, rulesOf(state).onesWild);
}

function countFace(state, face, onesWild) {
  let count = 0;
  for (const seat of state.seats) {
    if (!Array.isArray(seat.dice)) continue;
    for (const die of seat.dice) {
      if (die === face || (onesWild && face !== 1 && die === 1)) count += 1;
    }
  }
  return count;
}

function revealKey(reveal) {
  if (!reveal || typeof reveal !== 'object') return null;
  const bid = reveal.bid || {};
  const losers = Array.isArray(reveal.losers) ? reveal.losers.join(',') : '';
  return [
    reveal.kind,
    reveal.caller,
    reveal.bidder,
    bid.qty,
    bid.face,
    reveal.count,
    reveal.correct,
    losers,
  ].join('|');
}

function hasDiceKey(value) {
  if (!value || typeof value !== 'object') return false;
  if (!Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, 'dice')) return true;
  for (const child of Object.values(value)) {
    if (hasDiceKey(child)) return true;
  }
  return false;
}

function sameSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const left = [...new Set(a)].sort((x, y) => x - y);
  const right = [...new Set(b)].sort((x, y) => x - y);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function snapshot(state) {
  return {
    phase: state.phase,
    round: state.round,
    tick: state.tick,
    turn: state.turn,
    bid: state.bid
      ? { qty: state.bid.qty, face: state.bid.face, seat: state.bid.seat }
      : null,
    counts: countsOf(state),
    seatCount: state.seats.length,
    seatIds: state.seats.map((seat) => seat.id),
    liveHumans: state.seats.filter((seat) => seat.kind === 'human' && seat.count > 0).map((seat) => seat.id),
    liveBots: state.seats.filter((seat) => seat.kind === 'bot' && seat.count > 0).map((seat) => seat.id),
  };
}

function jsonDiff(a, b) {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  const start = Math.max(0, i - 70);
  const endA = Math.min(a.length, i + 110);
  const endB = Math.min(b.length, i + 110);
  return `views differ at JSON index ${i}; original …${a.slice(start, endA)}; clone …${b.slice(start, endB)}`;
}

// ---------------------------------------------------------------------------
// Invariant checks
// ---------------------------------------------------------------------------

function checkSeats(g, state, where) {
  if (!Array.isArray(state.seats) || state.seats.length < 2 || state.seats.length > 6) {
    fail(g, 'seatCountRange', `${where}: seats is ${Array.isArray(state.seats) ? `length ${state.seats.length}` : 'not an array'}`);
    return;
  }
  for (let i = 0; i < state.seats.length; i += 1) {
    const seat = state.seats[i];
    if (!seat || typeof seat !== 'object') {
      fail(g, 'seatShape', `${where}: seat ${i} is not an object`);
      continue;
    }
    if (typeof seat.id !== 'string' || seat.id.length === 0) {
      fail(g, 'seatShape', `${where}: seat ${i} has no string id`);
    }
    if (seat.kind !== 'human' && seat.kind !== 'bot') {
      fail(g, 'seatShape', `${where}: seat ${i} kind=${String(seat.kind)}`);
    }
    if (!Number.isInteger(seat.count) || seat.count < 0) {
      fail(g, 'seatShape', `${where}: seat ${i} count=${String(seat.count)}`);
    }
  }
  if (!state.rules || typeof state.rules.onesWild !== 'boolean' || typeof state.rules.exactCall !== 'boolean') {
    fail(g, 'rulesShape', `${where}: state.rules must hold boolean onesWild and exactCall`);
  }
}

function checkTurn(g, state, where) {
  if (state.phase !== 'bidding') return;
  if (!Number.isInteger(state.turn) || state.turn < 0 || state.turn >= state.seats.length) {
    fail(g, 'turnRange', `${where}: turn=${String(state.turn)} in ${state.seats.length} seats`);
    return;
  }
  if (state.seats[state.turn].count <= 0) {
    fail(
      g,
      'turnOnEliminated',
      `${where}: turn points at seat ${state.turn} (${state.seats[state.turn].id}) with count 0`,
    );
  }
}

function checkEvents(g, state) {
  if (!Array.isArray(state.events)) {
    fail(g, 'eventsShape', 'state.events is not an array');
    return;
  }
  const events = state.events;
  const last = events.length > 0 ? events[events.length - 1] : null;
  const signature = `${events.length}:${last ? last.id : 'none'}`;
  if (g.eventSig === signature) return;
  g.eventSig = signature;

  let previousId = -Infinity;
  for (const event of events) {
    if (!event || typeof event !== 'object') {
      fail(g, 'eventShape', 'event is not an object');
      continue;
    }
    if (!Number.isInteger(event.id)) {
      fail(g, 'eventIdShape', `event kind=${String(event.kind)} has id=${String(event.id)}`);
    } else {
      if (event.id <= previousId) {
        fail(g, 'eventIdsNotIncreasing', `event id ${event.id} follows ${previousId}`);
      }
      previousId = event.id;
    }
    if (hasDiceKey(event)) {
      fail(g, 'eventHasDiceKey', `event kind=${String(event.kind)} id=${String(event.id)} contains a dice key`);
    }
    if (event.kind === 'lift' && event.liftKind !== 'call' && event.liftKind !== 'exact') {
      fail(
        g,
        'liftKind',
        `lift event id ${String(event.id)} has liftKind=${String(event.liftKind)}, expected 'call' or 'exact'`,
      );
    }
  }
  if (last && Number.isInteger(last.id)) {
    if (g.lastEventId !== null && last.id < g.lastEventId) {
      fail(g, 'eventIdsBackwards', `newest event id ${last.id} < last observed ${g.lastEventId}`);
    }
    g.lastEventId = Math.max(g.lastEventId ?? -Infinity, last.id);
  }
}

function checkHistory(g, state, where) {
  if (!Array.isArray(state.history)) {
    fail(g, 'historyShape', `${where}: state.history is not an array`);
    return;
  }
  const history = state.history;
  const signature = `${state.round}:${history.length}`;
  if (g.historySig === signature) return;
  g.historySig = signature;

  for (let i = 0; i < history.length; i += 1) {
    const entry = history[i];
    if (!entry || typeof entry !== 'object') {
      fail(g, 'historyShape', `${where}: history[${i}] is not an object`);
      continue;
    }
    if (!Number.isInteger(entry.qty) || entry.qty < 1) {
      fail(g, 'historyShape', `${where}: history[${i}].qty=${String(entry.qty)}`);
    }
    if (!Number.isInteger(entry.face) || entry.face < 1 || entry.face > 6) {
      fail(g, 'historyShape', `${where}: history[${i}].face=${String(entry.face)}`);
    }
    if (i > 0 && !isStrictRaise(entry, history[i - 1], rulesOf(state).onesWild)) {
      fail(
        g,
        'bidDidNotRise',
        `${where}: history[${i}] ${entry.qty}x${entry.face} does not beat history[${i - 1}] ${history[i - 1].qty}x${history[i - 1].face}`,
      );
    }
  }
  const tail = history[history.length - 1];
  if (tail && tail.face === 1 && rulesOf(state).onesWild) stats.ones.wildOnesBids += 1;

  if (state.bid && state.phase === 'bidding') {
    const lastEntry = history[history.length - 1];
    if (!lastEntry) {
      fail(g, 'bidWithoutHistory', `${where}: bid ${state.bid.qty}x${state.bid.face} with empty history`);
    } else if (
      lastEntry.qty !== state.bid.qty ||
      lastEntry.face !== state.bid.face ||
      lastEntry.seat !== state.bid.seat
    ) {
      fail(
        g,
        'bidHistoryMismatch',
        `${where}: bid ${state.bid.qty}x${state.bid.face}@${state.bid.seat} vs history tail ${lastEntry.qty}x${lastEntry.face}@${lastEntry.seat}`,
      );
    }
  } else if (!state.bid && history.length > 0 && state.phase === 'bidding') {
    fail(g, 'bidNullWithHistory', `${where}: bidding with ${history.length} bid(s) but state.bid is null`);
  }
}

function checkBidTransition(g, state, where) {
  const current = state.bid
    ? { qty: state.bid.qty, face: state.bid.face, seat: state.bid.seat }
    : null;
  if (
    g.lastBid &&
    g.lastBid.round === state.round &&
    g.lastBid.value &&
    current &&
    (g.lastBid.value.qty !== current.qty ||
      g.lastBid.value.face !== current.face ||
      g.lastBid.value.seat !== current.seat)
  ) {
    if (!isStrictRaise(current, g.lastBid.value, rulesOf(state).onesWild)) {
      fail(
        g,
        'bidDidNotRiseTransition',
        `${where}: bid changed ${g.lastBid.value.qty}x${g.lastBid.value.face} -> ${current.qty}x${current.face} (round ${state.round})`,
      );
    }
  }
  g.lastBid = { round: state.round, value: current };
  void where;
}

function recordLoss(g, state, loser) {
  if (g.round && g.round.round === state.round) g.round.losses.add(loser);
}

function checkReveal(g, state, where) {
  const reveal = state.reveal;
  if (!reveal) return;
  const key = revealKey(reveal);
  // Contract v2 keeps the human-eliminating reveal into phase over even though
  // the round advanced while the bots finished, so skip that one retained
  // reveal; every other reveal is validated once, in its own tick.
  const retainedLastHumanReveal =
    state.phase === 'over' && g.lastHumanReveal && g.lastHumanReveal.key === key;
  if (
    (g.lastReveal && g.lastReveal.round === state.round && g.lastReveal.key === key) ||
    retainedLastHumanReveal
  ) {
    return;
  }
  g.lastReveal = { round: state.round, key };

  const rules = rulesOf(state);
  if (reveal.kind !== 'call' && reveal.kind !== 'exact' && reveal.kind !== 'timeout') {
    fail(g, 'revealKind', `${where}: unknown reveal kind ${String(reveal.kind)}`);
    return;
  }
  stats.reveals[reveal.kind] += 1;

  if (reveal.kind === 'timeout') {
    if (!Array.isArray(reveal.losers) || reveal.losers.length !== 1) {
      fail(g, 'timeoutLosers', `${where}: timeout losers=${JSON.stringify(reveal.losers)}`);
      return;
    }
    const loser = reveal.losers[0];
    if (!Number.isInteger(loser) || loser < 0 || loser >= state.seats.length) {
      fail(g, 'timeoutLosers', `${where}: timeout loser index ${String(loser)} out of range`);
      return;
    }
    const seat = state.seats[loser];
    if (seat.kind !== 'human') {
      fail(g, 'timeoutOnBot', `${where}: timeout loser seat ${loser} (${seat.id}) is a ${seat.kind}`);
    }
    if (seat.connected === false) {
      fail(g, 'timeoutOnDisconnected', `${where}: disconnected human ${seat.id} was timed out`);
    }
    recordLoss(g, state, loser);
    return;
  }

  const bid = reveal.bid;
  if (!bid || !Number.isInteger(bid.qty) || !Number.isInteger(bid.face) || bid.face < 1 || bid.face > 6) {
    fail(g, 'revealBid', `${where}: ${reveal.kind} reveal has bad bid ${JSON.stringify(bid)}`);
    return;
  }
  if (state.bid && (state.bid.qty !== bid.qty || state.bid.face !== bid.face || state.bid.seat !== bid.seat)) {
    fail(
      g,
      'revealBidMismatch',
      `${where}: ${reveal.kind} reveal challenges ${bid.qty}x${bid.face}@${bid.seat}, standing bid is ${state.bid.qty}x${state.bid.face}@${state.bid.seat}`,
    );
  }
  if (!Number.isInteger(reveal.caller) || reveal.caller < 0 || reveal.caller >= state.seats.length) {
    fail(g, 'revealCaller', `${where}: ${reveal.kind} caller=${String(reveal.caller)} out of range`);
    return;
  }
  if (!Number.isInteger(reveal.bidder) || reveal.bidder < 0 || reveal.bidder >= state.seats.length) {
    fail(g, 'revealBidder', `${where}: ${reveal.kind} bidder=${String(reveal.bidder)} out of range`);
    return;
  }

  let missingDice = false;
  for (let i = 0; i < state.seats.length; i += 1) {
    const seat = state.seats[i];
    if (seat.count > 0 && !Array.isArray(seat.dice)) {
      missingDice = true;
      fail(g, 'missingInternalDice', `${where}: live seat ${i} (${seat.id}) has no dice array during reveal`);
    }
  }
  const computed = missingDice ? reveal.count : countFace(state, bid.face, rules.onesWild);
  if (rules.onesWild && bid.face === 1) stats.ones.wildOnesReveals += 1;
  if (!missingDice && reveal.count !== computed) {
    fail(
      g,
      'revealCountWrong',
      `${where}: reveal.count=${reveal.count} but ${computed} dice show ${bid.qty}x${bid.face} (onesWild=${rules.onesWild})`,
    );
  }
  const count = missingDice ? reveal.count : computed;
  const loserList = Array.isArray(reveal.losers) ? reveal.losers : [];
  const bidderLive = Number.isInteger(reveal.bidder) && state.seats[reveal.bidder].count > 0;

  if (reveal.kind === 'call') {
    const correct = count >= bid.qty;
    const expectedLoser = correct ? reveal.caller : reveal.bidder;
    if (reveal.correct !== correct) {
      fail(g, 'callCorrectFlag', `${where}: call correct=${reveal.correct}, expected ${correct} (${count} vs ${bid.qty})`);
    }
    if (!sameSet(loserList, [expectedLoser])) {
      fail(
        g,
        'callLosers',
        `${where}: call losers=${JSON.stringify(loserList)}, expected [${expectedLoser}] (bidderLive=${bidderLive})`,
      );
    } else {
      recordLoss(g, state, expectedLoser);
    }
    return;
  }

  // exact
  if (!rules.exactCall) {
    fail(g, 'exactWithoutRule', `${where}: exact reveal while rules.exactCall is false`);
  }
  const correct = count === bid.qty;
  if (reveal.correct !== correct) {
    fail(g, 'exactCorrectFlag', `${where}: exact correct=${reveal.correct}, expected ${correct} (${count} vs ${bid.qty})`);
  }
  if (correct) {
    stats.reveals.exactCorrect += 1;
    const expected = [];
    for (let i = 0; i < state.seats.length; i += 1) {
      if (i === reveal.caller) continue;
      if (state.seats[i].count > 0 || loserList.includes(i)) expected.push(i);
    }
    if (!sameSet(loserList, expected)) {
      fail(
        g,
        'exactCorrectLosers',
        `${where}: correct exact losers=${JSON.stringify(loserList)}, expected every other live seat ${JSON.stringify(expected)}`,
      );
    } else {
      for (const loser of expected) recordLoss(g, state, loser);
    }
  } else {
    stats.reveals.exactWrong += 1;
    if (!sameSet(loserList, [reveal.caller])) {
      fail(g, 'exactWrongLosers', `${where}: wrong exact losers=${JSON.stringify(loserList)}, expected caller [${reveal.caller}]`);
    } else {
      recordLoss(g, state, reveal.caller);
    }
  }
}

// ---------------------------------------------------------------------------
// Contract v2: spectator bot views, unique setup ids, the last-human reveal
// ---------------------------------------------------------------------------

function checkBotViews(g, state, where) {
  if (!state || !Array.isArray(state.seats)) return;
  const reveal = state.reveal;
  const revealed = !!(reveal && (reveal.kind === 'call' || reveal.kind === 'exact'));
  for (let i = 0; i < state.seats.length; i += 1) {
    const seat = state.seats[i];
    if (seat.kind !== 'bot') continue;
    let view;
    try {
      view = callView(g, state, seat.id);
    } catch {
      continue;
    }
    if (!view) continue;
    stats.v2.botViewChecks += 1;

    if (view.you !== -1) {
      fail(g, 'botViewYou', `${where}: viewFor(${seat.id}).you=${String(view.you)}, expected -1 for a bot seat`);
    }
    if (view.advice !== null) {
      fail(g, 'botViewAdvice', `${where}: viewFor(${seat.id}).advice=${JSON.stringify(view.advice)}, expected null for a bot seat`);
    }
    if (!Array.isArray(view.seats) || view.seats.length !== state.seats.length) {
      fail(g, 'botViewSeats', `${where}: viewFor(${seat.id}).seats is not a ${state.seats.length}-entry array`);
      continue;
    }
    for (let j = 0; j < view.seats.length; j += 1) {
      const dice = view.seats[j] ? view.seats[j].dice : undefined;
      if (revealed) {
        if (!Array.isArray(dice)) {
          fail(
            g,
            'botViewDice',
            `${where}: viewFor(${seat.id}).seats[${j}].dice=${JSON.stringify(dice)} during a ${reveal.kind} reveal; expected revealed dice`,
          );
        }
      } else if (dice !== null) {
        fail(
          g,
          'botViewDiceLeak',
          `${where}: viewFor(${seat.id}).seats[${j}].dice=${JSON.stringify(dice)} outside a call/exact reveal; expected null`,
        );
      }
    }
  }
}

function checkHumanRevealViews(g, state, captured, where) {
  if (!captured || !Array.isArray(captured.dice)) return;
  for (const humanId of g.humanIds) {
    let view;
    try {
      view = callView(g, state, humanId);
    } catch {
      continue;
    }
    if (!view) continue;
    if (!view.reveal) {
      fail(g, 'humanRevealViewMissing', `${where}: viewFor(${humanId}).reveal is null after the ${captured.kind} knockout reveal`);
      continue;
    }
    if (view.reveal.caller !== captured.caller) {
      fail(
        g,
        'humanRevealViewCaller',
        `${where}: viewFor(${humanId}).reveal.caller=${String(view.reveal.caller)}, expected ${captured.caller}`,
      );
    }
    if (view.reveal.bidder !== captured.bidder) {
      fail(
        g,
        'humanRevealViewBidder',
        `${where}: viewFor(${humanId}).reveal.bidder=${String(view.reveal.bidder)}, expected ${captured.bidder}`,
      );
    }
    if (!Array.isArray(view.seats) || view.seats.length !== state.seats.length) {
      fail(g, 'humanRevealViewSeats', `${where}: viewFor(${humanId}).seats shape`);
      continue;
    }
    for (let j = 0; j < view.seats.length; j += 1) {
      const expected = captured.dice[j];
      if (expected === null || expected === undefined) continue;
      const actual = view.seats[j] ? view.seats[j].dice : undefined;
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        fail(
          g,
          'humanRevealViewDice',
          `${where}: viewFor(${humanId}).seats[${j}].dice=${JSON.stringify(actual)}, expected reveal dice ${JSON.stringify(expected)}`,
        );
      }
    }
  }
}

function noteLastHumanReveal(g, state, reveal, pre, where) {
  if (!reveal || (reveal.kind !== 'call' && reveal.kind !== 'exact')) return;
  if (!pre || !Array.isArray(pre.liveHumans) || pre.liveHumans.length === 0) return;
  const losers = Array.isArray(reveal.losers) ? reveal.losers : [];
  const projectedHumans = [];
  const projectedBots = [];
  for (let i = 0; i < state.seats.length; i += 1) {
    const before = Array.isArray(pre.counts) ? pre.counts[i] : state.seats[i].count;
    const after = before - (losers.includes(i) ? 1 : 0);
    if (after <= 0) continue;
    if (state.seats[i].kind === 'human') projectedHumans.push(state.seats[i].id);
    else projectedBots.push(state.seats[i].id);
  }
  if (projectedHumans.length !== 0 || projectedBots.length < 2) return;

  stats.v2.lastHumanCallExactReveals += 1;
  const captured = {
    key: revealKey(reveal),
    kind: reveal.kind,
    caller: reveal.caller,
    bidder: reveal.bidder,
    dice: Array.isArray(reveal.dice)
      ? reveal.dice.map((entry) => (Array.isArray(entry) ? entry.slice() : null))
      : null,
    round: state.round,
  };
  g.lastHumanReveal = captured;

  if (state.phase !== 'reveal') {
    fail(
      g,
      'lastHumanNotRevealPhase',
      `${where}: the ${reveal.kind} reveal knocked out the last human while ${projectedBots.length} bots still hold dice, but phase=${String(state.phase)} (expected reveal)`,
    );
  }
  if (!captured.dice) {
    fail(g, 'lastHumanRevealDice', `${where}: the ${reveal.kind} knockout reveal has no dice snapshot`);
    return;
  }
  checkHumanRevealViews(g, state, captured, where);
}

function classifyHumanLoss(events, humanIndex) {
  if (!Array.isArray(events) || !Number.isInteger(humanIndex) || humanIndex < 0) return null;
  let position = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event && (event.kind === 'lose' || event.kind === 'out') && event.seat === humanIndex) {
      position = i;
      break;
    }
  }
  if (position < 0) return null;
  for (let i = position - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event) continue;
    if (event.kind === 'call' || event.kind === 'exact' || event.kind === 'timeout') return event.kind;
    if (event.kind === 'round') return null;
  }
  return null;
}

// A v1 rules module resolves the last-human knockout and plays the remaining
// bots out in the same applyAction, so the knockout reveal never becomes
// observable. Contract v2 requires that reveal to play normally first.
function detectSwallowedLastHuman(g, pre, state, priorEventId, where) {
  if (!pre || pre.phase === 'over' || state.phase !== 'over') return;
  if (!Array.isArray(pre.liveHumans) || pre.liveHumans.length === 0) return;
  const liveHumansNow = state.seats.filter((seat) => seat.kind === 'human' && seat.count > 0);
  if (liveHumansNow.length !== 0) return;
  const liveBots = state.seats.filter((seat) => seat.kind === 'bot' && seat.count > 0);
  if (liveBots.length < 2) return;
  if (g.lastHumanReveal) return;

  const lastHumanId = pre.liveHumans[pre.liveHumans.length - 1];
  const humanIndex = Array.isArray(pre.seatIds) ? pre.seatIds.indexOf(lastHumanId) : -1;
  const fresh = Array.isArray(state.events)
    ? state.events.filter((event) => event && Number.isInteger(event.id) && event.id > (priorEventId ?? -1))
    : [];
  const kind = classifyHumanLoss(fresh, humanIndex);
  if (kind === 'timeout') {
    stats.v2.timeoutLastHumanPlayouts += 1;
    return;
  }
  stats.v2.lastHumanRevealMissing += 1;
  fail(
    g,
    'lastHumanRevealMissing',
    `${where}: last human ${lastHumanId} went out${kind ? ` by ${kind}` : ' (cause truncated from the event buffer)'} with ${liveBots.length} bots still holding dice, but the state jumped straight to over instead of showing the knockout reveal`,
  );
}

function verifyRoundLosses(g, round, state, final) {
  if (!round) return;
  if (state.seats.length !== round.counts.length) {
    fail(g, 'roundSeatCount', `round ${round.round}: seat count changed ${round.counts.length} -> ${state.seats.length}`);
    return;
  }
  for (let i = 0; i < state.seats.length; i += 1) {
    const before = round.counts[i];
    const after = state.seats[i].count;
    const expectedLoss = round.losses.has(i) ? 1 : 0;
    const actualLoss = before - after;
    if (actualLoss !== expectedLoss) {
      fail(
        g,
        'roundLossMismatch',
        `round ${round.round}${final ? ' (final)' : ''} seat ${i} (${state.seats[i].id}): count ${before} -> ${after} (lost ${actualLoss}), reveals say lost ${expectedLoss}`,
      );
    }
  }
  const expectedTotal = round.losses.size;
  const actualTotal = round.counts.reduce((a, b) => a + b, 0) - totalDice(state);
  if (actualTotal !== expectedTotal) {
    fail(
      g,
      'roundLossTotal',
      `round ${round.round}${final ? ' (final)' : ''}: total dice fell by ${actualTotal}, expected ${expectedTotal} from reveal losers`,
    );
  }
}

function checkRoundStart(g, state, where) {
  if (state.phase !== 'bidding') {
    fail(g, 'roundStartPhase', `${where}: round ${state.round} starts in phase ${String(state.phase)}`);
  }
  if (state.bid !== null) {
    fail(g, 'roundStartBid', `${where}: round ${state.round} starts with bid ${JSON.stringify(state.bid)}`);
  }
  if (!Array.isArray(state.history) || state.history.length !== 0) {
    fail(g, 'roundStartHistory', `${where}: round ${state.round} starts with ${Array.isArray(state.history) ? state.history.length : 'non-array'} history entries`);
  }
  let total = 0;
  for (let i = 0; i < state.seats.length; i += 1) {
    const seat = state.seats[i];
    total += seat.count;
    if (seat.count > 0) {
      if (!Array.isArray(seat.dice) || seat.dice.length !== seat.count) {
        fail(
          g,
          'roundDiceLength',
          `${where}: seat ${i} (${seat.id}) count=${seat.count} dice=${Array.isArray(seat.dice) ? `length ${seat.dice.length}` : 'not an array'}`,
        );
      } else {
        for (const die of seat.dice) {
          if (!Number.isInteger(die) || die < 1 || die > 6) {
            fail(g, 'dieValue', `${where}: seat ${i} (${seat.id}) die=${String(die)}`);
            break;
          }
        }
      }
    }
  }
  if (state.seats.length > 0 && total < 2) {
    fail(g, 'roundDiceTotal', `${where}: round ${state.round} starts with ${total} dice`);
  }
  checkTurn(g, state, where);
}

function checkRound(g, state, where) {
  if (!g.round) {
    g.round = { round: state.round, counts: countsOf(state), losses: new Set() };
    return;
  }
  if (state.round === g.round.round) return;
  const jump = state.round - g.round.round;
  if (state.phase === 'over' && jump >= 1) {
    // All humans were knocked out and the remaining bots played the game out
    // inside the same applyAction (design/lanes.md). Intermediate rounds are
    // not observable; the totals and the final one-seat check still apply.
    stats.instantPlayouts += 1;
    g.round = { round: state.round, counts: countsOf(state), losses: new Set() };
    return;
  }
  if (jump === 1) {
    verifyRoundLosses(g, g.round, state, false);
    checkRoundStart(g, state, where);
    g.round = { round: state.round, counts: countsOf(state), losses: new Set() };
  } else if (jump > 1) {
    // The remaining bots play out the game instantly when every human is out;
    // intermediate rounds are not observable, so only the totals are checked.
    stats.instantPlayouts += 1;
    g.round = { round: state.round, counts: countsOf(state), losses: new Set() };
  } else {
    fail(g, 'roundWentBackwards', `${where}: round ${g.round.round} -> ${state.round}`);
    g.round = { round: state.round, counts: countsOf(state), losses: new Set() };
  }
}

function probeEliminatedSeats(g, state) {
  if (!state || !Array.isArray(state.seats)) return;
  const rules = rulesOf(state);
  for (let i = 0; i < state.seats.length; i += 1) {
    const seat = state.seats[i];
    if (seat.kind !== 'human' || seat.count !== 0) continue;
    const key = `${state.round}:${seat.id}`;
    if (g.probedOut.has(key)) continue;
    g.probedOut.add(key);
    // `continue` and `newTable` are readiness/host actions with their own
    // phase rules in design/lanes.md (continue is legal for any seat in a
    // reveal; newTable is legal in 'over'), so the eliminated-seat rule is
    // probed with the four in-game actions.
    const probes = [
      { type: 'bid', qty: 1, face: rules.onesWild ? 2 : 1 },
      { type: 'bid', qty: 2, face: 3 },
      { type: 'call' },
      { type: 'exact' },
      { type: 'auto' },
    ];
    for (const action of probes) {
      let accepted;
      try {
        accepted = callValidate(g, state, seat.id, action);
      } catch {
        continue; // the throw was already recorded
      }
      if (accepted !== false) {
        fail(
          g,
          'eliminatedSeatActed',
          `eliminated human ${seat.id} (seat ${i}, count 0) had ${JSON.stringify(action)} accepted by validateAction`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Hidden information: differential cloning
// ---------------------------------------------------------------------------

function checkHiddenViews(g, state) {
  const baseline = new Map();
  const seatIndexes = new Map();

  for (const humanId of g.humanIds) {
    const you = seatIndexOf(state, humanId);
    if (you < 0) {
      fail(g, 'viewHumanMissing', `human ${humanId} has no seat in a ${state.seats.length}-seat table`);
      continue;
    }
    seatIndexes.set(humanId, you);
    let view;
    try {
      view = callView(g, state, humanId);
    } catch {
      continue;
    }
    stats.hiddenViewCalls += 1;
    if (!view) continue;

    if (view.selfId !== humanId) {
      fail(g, 'viewSelfId', `viewFor(${humanId}).selfId=${String(view.selfId)}`);
    }
    if (view.you !== you) {
      fail(g, 'viewYou', `viewFor(${humanId}).you=${String(view.you)}, expected ${you}`);
    }
    if (view.phase !== 'bidding') {
      fail(g, 'viewPhase', `viewFor(${humanId}).phase=${String(view.phase)} sampled in bidding`);
    }
    if (!Array.isArray(view.seats) || view.seats.length !== state.seats.length) {
      fail(g, 'viewSeatsShape', `viewFor(${humanId}).seats length=${Array.isArray(view.seats) ? view.seats.length : 'n/a'}`);
      continue;
    }
    for (let j = 0; j < view.seats.length; j += 1) {
      if (view.seats[j].id !== state.seats[j].id) {
        fail(g, 'viewSeatOrder', `viewFor(${humanId}).seats[${j}].id=${String(view.seats[j].id)} vs ${state.seats[j].id}`);
      }
      if (j !== you && view.seats[j].dice !== null) {
        fail(
          g,
          'viewLeakNull',
          `viewFor(${humanId}).seats[${j}] (${view.seats[j].id}) dice=${JSON.stringify(view.seats[j].dice)} in bidding; must be null`,
        );
      }
    }
    if (Array.isArray(state.seats[you].dice)) {
      if (JSON.stringify(view.seats[you].dice) !== JSON.stringify(state.seats[you].dice)) {
        fail(g, 'viewOwnDice', `viewFor(${humanId}) hides or alters the viewer's own dice`);
      }
    }
    if (view.totalDice !== totalDice(state)) {
      fail(g, 'viewTotalDice', `viewFor(${humanId}).totalDice=${String(view.totalDice)}, expected ${totalDice(state)}`);
    }
    baseline.set(humanId, JSON.stringify(view));
  }

  // For each viewer, clone the state and replace every OTHER seat's dice with
  // fresh random values of the same length. The serialized view must not move.
  for (const humanId of g.humanIds) {
    const you = seatIndexes.get(humanId);
    const original = baseline.get(humanId);
    if (you === undefined || original === undefined) continue;

    let clone;
    try {
      clone = JSON.parse(JSON.stringify(state));
    } catch (err) {
      fail(g, 'cloneState', `could not JSON-clone state: ${errText(err)}`);
      continue;
    }
    for (let j = 0; j < clone.seats.length; j += 1) {
      if (j === you) continue;
      const seat = clone.seats[j];
      const length = Array.isArray(seat.dice)
        ? seat.dice.length
        : (Number.isInteger(seat.count) ? seat.count : 0);
      const fresh = new Array(length);
      for (let k = 0; k < length; k += 1) fresh[k] = 1 + Math.floor(g.hiddenRng() * 6);
      seat.dice = fresh;
    }

    let cloneView;
    try {
      cloneView = callView(g, clone, humanId);
    } catch {
      continue;
    }
    stats.hiddenViewCalls += 1;
    if (!cloneView) continue;
    const after = JSON.stringify(cloneView);
    if (after !== original) {
      fail(g, 'viewLeakDiff', `viewFor(${humanId}) changed when other seats' dice changed; ${jsonDiff(original, after)}`);
    }
  }
}

function maybeSampleHidden(g, state) {
  if (state.phase !== 'bidding') return;
  if (g.hiddenSamples >= HIDDEN_SAMPLES_PER_GAME) return;
  if (g.sampledRounds.has(state.round)) return;
  g.sampledRounds.add(state.round);
  g.hiddenSamples += 1;
  stats.hiddenSamples += 1;
  checkHiddenViews(g, state);
  checkBotViews(g, state, 'hidden-sample');
}

// ---------------------------------------------------------------------------
// Bots: legal decisions from own dice only, and the public reveal memory
// ---------------------------------------------------------------------------

const BOT_DECISIONS_PER_GAME = 8;
const READ_KEYS = ['bids', 'called', 'faced', 'lean'];
const READ_BINS = 5;

function lastEventId(state) {
  const events = Array.isArray(state.events) ? state.events : [];
  return events.length ? events[events.length - 1].id : 0;
}

function decisionOf(state, seat, since) {
  for (const e of state.events || []) {
    if (e.id <= since || e.seat !== seat) continue;
    if (e.kind === 'bid') return { kind: 'bid', qty: e.qty, face: e.face };
    if (e.kind === 'call' || e.kind === 'exact') return { kind: e.kind };
  }
  return null;
}

// A generated seat (bot, or a disconnected human played by the advisor) about
// to act: run its tick on two clones with the same ctx randomness, one with
// every other seat's dice re-rolled. It must act (an illegal choice would be
// dropped and stall the table), its bid must be a legal raise, and it must make
// the same decision on both clones: it may read only its own dice.
function maybeCheckBotDecision(g, state) {
  if (state.phase !== 'bidding' || g.botDecisionChecks >= BOT_DECISIONS_PER_GAME) return;
  const idx = state.turn;
  const seat = state.seats[idx];
  if (!seat || seat.count <= 0 || !(seat.kind === 'bot' || seat.connected === false)) return;
  const nextTick = (Number.isFinite(state.tick) ? state.tick : 0) + 1;
  if (!Number.isFinite(state.botActAt) || state.botActAt <= 0 || nextTick < state.botActAt) return;
  g.botDecisionChecks += 1;
  stats.bots.decisionChecks += 1;
  const seed = ((g.seed ^ Math.imul(nextTick, 0x9e3779b1)) >>> 0) || 1;
  const run = (clone) => {
    const ctx = makeCtx(seed);
    ctx.tick = nextTick;
    ctx.now = nextTick * TICK_MS;
    const since = lastEventId(clone);
    const after = timed(g, 'applyAction', () => logic.applyAction(clone, null, { type: 'tick' }, ctx));
    return decisionOf(after, idx, since);
  };
  const plain = JSON.parse(JSON.stringify(state));
  const mixed = JSON.parse(JSON.stringify(state));
  for (let j = 0; j < mixed.seats.length; j += 1) {
    if (j === idx) continue;
    const length = Array.isArray(mixed.seats[j].dice) ? mixed.seats[j].dice.length : 0;
    mixed.seats[j].dice = Array.from({ length }, () => 1 + Math.floor(g.hiddenRng() * 6));
  }
  let a;
  let b;
  try {
    a = run(plain);
    b = run(mixed);
  } catch {
    return;
  }
  const who = `${seat.kind} seat ${idx} (${seat.temper || 'advisor'}) round ${state.round}`;
  if (!a) {
    fail(g, 'botNoDecision', `${who} reached its act tick but no bid/call/exact was applied`);
    return;
  }
  stats.bots.decisionsByKind[a.kind] += 1;
  if (a.kind === 'bid' && !oracleLegalBid(state, a.qty, a.face)) {
    fail(g, 'botIllegalBid', `${who} bid ${a.qty}x${a.face} over ${JSON.stringify(state.bid)}`);
  }
  if (a.kind === 'exact' && !rulesOf(state).exactCall) {
    fail(g, 'botIllegalExact', `${who} called exact with the exact rule off`);
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    fail(g, 'botDiceLeak', `${who} chose ${JSON.stringify(a)} but ${JSON.stringify(b)} once other seats' dice changed`);
  }
}

// Every reads update adds to `bids` or `faced`, so this sum moves whenever the
// reads do; the full shape check then runs only on those transitions.
function readsSig(state) {
  if (!Array.isArray(state.reads)) return 'missing';
  let sum = 0;
  for (const r of state.reads) {
    if (!r || !Array.isArray(r.faced) || !Array.isArray(r.called)) return 'malformed';
    sum += r.bids * 7 + r.lean;
    for (let b = 0; b < r.faced.length; b += 1) sum += (r.faced[b] * 13 + r.called[b] * 17) * (b + 1);
  }
  return `${state.reads.length}:${sum}`;
}

// `state.reads` (one per seat) holds only counters learned from call/exact
// reveals: { bids, lean, faced[5], called[5] }. No dice values, finite JSON.
function checkReads(g, state, where, fresh) {
  stats.bots.readsChecks += 1;
  const reads = state.reads;
  if (!Array.isArray(reads) || reads.length !== state.seats.length) {
    fail(g, 'readsShape', `${where}: state.reads must be an array with one entry per seat`);
    return;
  }
  for (let i = 0; i < reads.length; i += 1) {
    const r = reads[i];
    const keys = r && typeof r === 'object' ? Object.keys(r).sort() : [];
    const bins = (a) => Array.isArray(a) && a.length === READ_BINS && a.every((v) => Number.isInteger(v) && v >= 0);
    if (
      JSON.stringify(keys) !== JSON.stringify(READ_KEYS) ||
      !Number.isInteger(r.bids) || r.bids < 0 ||
      !Number.isFinite(r.lean) ||
      !bins(r.faced) || !bins(r.called) ||
      r.called.some((v, b) => v > r.faced[b])
    ) {
      fail(g, 'readsShape', `${where}: reads[${i}]=${JSON.stringify(r)}`);
      continue;
    }
    if (fresh && (r.bids !== 0 || r.lean !== 0 || r.faced.some((v) => v) || r.called.some((v) => v))) {
      fail(g, 'readsNotFresh', `${where}: a new table must start with empty reads, seat ${i} has ${JSON.stringify(r)}`);
    }
  }
}

// Reads may only move when a call/exact reveal lifts the cups (or inside the
// instant bot play-out that ends a game).
function checkReadsTransition(g, state, via, newReveal) {
  const sig = readsSig(state);
  if (sig === g.readsSig) return;
  checkReads(g, state, via, false);
  if (state.phase !== 'over') {
    const lifted = newReveal && state.reveal && state.reveal.kind !== 'timeout';
    if (!lifted) fail(g, 'readsWithoutReveal', `${via}: state.reads changed without a call/exact reveal`);
  }
  g.readsSig = sig;
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

function afterTransition(g, pre, state, via) {
  const priorEventId = g.lastEventId;
  g.state = state;
  if (!state || typeof state !== 'object') {
    fail(g, 'stateShape', `${via}: applyAction did not produce a state object`);
    return;
  }
  if (!Array.isArray(state.seats) || state.seats.length !== pre.seatCount) {
    fail(
      g,
      'seatCountChanged',
      `${via}: seat count ${pre.seatCount} -> ${Array.isArray(state.seats) ? state.seats.length : 'n/a'} outside newTable`,
    );
    return;
  }
  if (!['bidding', 'reveal', 'over'].includes(state.phase)) {
    fail(g, 'phaseValue', `${via}: phase=${String(state.phase)}`);
  }

  const total = totalDice(state);
  if (total > g.lastTotal) {
    fail(g, 'diceIncreased', `${via}: total dice rose ${g.lastTotal} -> ${total}`);
  }
  g.lastTotal = total;

  checkSeats(g, state, via);
  checkTurn(g, state, via);
  checkEvents(g, state);
  checkHistory(g, state, via);
  checkBidTransition(g, state, via);
  const revealBefore = g.lastReveal;
  checkReveal(g, state, via);
  const newReveal = g.lastReveal !== revealBefore;
  if (newReveal) {
    checkBotViews(g, state, `${via}:reveal`);
    noteLastHumanReveal(g, state, state.reveal, pre, via);
  }
  checkRound(g, state, via);
  checkReadsTransition(g, state, via, newReveal);
  detectSwallowedLastHuman(g, pre, state, priorEventId, via);
  probeEliminatedSeats(g, state);
}

function initTrackers(g, state) {
  g.state = state;
  g.lastTotal = totalDice(state);
  g.lastEventId = null;
  g.eventSig = null;
  g.historySig = null;
  g.lastBid = null;
  g.lastReveal = state.reveal
    ? { round: state.round, key: revealKey(state.reveal) }
    : null;
  g.round = null;
  g.hiddenSamples = 0;
  g.sampledRounds = new Set();
  g.probedOut = new Set();
  g.lastHumanReveal = null;
  g.hiddenRng = makeRng((g.seed ^ 0x9e3779b9) >>> 0);

  checkSeats(g, state, 'start');
  checkTurn(g, state, 'start');
  checkEvents(g, state);
  checkHistory(g, state, 'start');
  checkBidTransition(g, state, 'start');
  g.round = { round: state.round, counts: countsOf(state), losses: new Set() };
  checkRoundStart(g, state, 'start');
  checkReads(g, state, 'start', true);
  g.readsSig = readsSig(state);
  g.botDecisionChecks = 0;
  probeEliminatedSeats(g, state);
}

// ---------------------------------------------------------------------------
// Human policies
// ---------------------------------------------------------------------------

function randomLegalAction(g, state) {
  const rules = rulesOf(state);
  const actions = [];
  if (state.bid) {
    actions.push({ type: 'call' });
    if (rules.exactCall) actions.push({ type: 'exact' });
  }
  const total = totalDice(state);
  for (let qty = 1; qty <= total; qty += 1) {
    for (let face = 1; face <= 6; face += 1) {
      if (!isStrictRaise({ qty, face }, state.bid, rules.onesWild)) continue;
      actions.push({ type: 'bid', qty, face });
    }
  }
  if (actions.length === 0) return null;
  const index = Math.floor(g.ctx.random() * actions.length);
  return actions[Math.min(actions.length - 1, index)];
}

function choosePolicyAction(g, state, policy) {
  const rules = rulesOf(state);
  if (policy === 'idle') {
    stats.actions.idleTurns += 1;
    return null;
  }
  if (policy === 'auto') {
    stats.actions.auto += 1;
    return { type: 'auto' };
  }
  if (policy === 'always-call') {
    if (state.bid) {
      stats.actions.alwaysCall += 1;
      return { type: 'call' };
    }
    stats.actions.alwaysOpen += 1;
    return { type: 'bid', qty: 1, face: rules.onesWild ? 2 : 1 };
  }
  const action = randomLegalAction(g, state);
  if (!action) return null;
  if (action.type === 'call') stats.actions.randomCall += 1;
  else if (action.type === 'exact') stats.actions.randomExact += 1;
  else stats.actions.randomBid += 1;
  return action;
}

// ---------------------------------------------------------------------------
// Game over
// ---------------------------------------------------------------------------

function finishGame(g) {
  const state = g.state;
  let over;
  try {
    over = logic.isGameOver(state, g.ctx);
  } catch (err) {
    fail(g, 'isGameOverThrew', errText(err));
    return;
  }
  if (!over || typeof over !== 'object') {
    fail(g, 'isGameOverShape', `isGameOver returned ${String(over)}`);
    return;
  }
  if (over.over !== true) {
    fail(g, 'notOver', `isGameOver returned ${JSON.stringify(over)} at phase ${String(state.phase)}`);
    return;
  }
  if (state.phase !== 'over') {
    fail(g, 'phaseNotOver', `isGameOver says over but state.phase=${String(state.phase)}`);
  }

  const live = [];
  for (let i = 0; i < state.seats.length; i += 1) {
    if (state.seats[i].count > 0) live.push(i);
  }
  if (live.length !== 1) {
    fail(g, 'endSeatCount', `game over with ${live.length} seats holding dice: ${JSON.stringify(live.map((i) => state.seats[i].id))}`);
    return;
  }
  const winner = live[0];
  if (state.winner !== winner) {
    fail(g, 'winnerMismatch', `state.winner=${String(state.winner)}, the only live seat is ${winner} (${state.seats[winner].id})`);
  }

  const expectedWinners = state.seats[winner].kind === 'human' ? [state.seats[winner].id] : [];
  if (!Array.isArray(over.winners)) {
    fail(g, 'winnersShape', `isGameOver().winners=${String(over.winners)} for winner ${state.seats[winner].id}`);
  } else if (
    over.winners.length !== expectedWinners.length ||
    over.winners.some((id, i) => id !== expectedWinners[i])
  ) {
    fail(
      g,
      'winnersMismatch',
      `isGameOver().winners=${JSON.stringify(over.winners)}, expected ${JSON.stringify(expectedWinners)} for ${state.seats[winner].kind} winner ${state.seats[winner].id}`,
    );
  }

  if (Array.isArray(state.outOrder)) {
    const unique = new Set(state.outOrder);
    if (unique.size !== state.outOrder.length) {
      fail(g, 'outOrderDuplicates', `outOrder=${JSON.stringify(state.outOrder)}`);
    }
    for (const index of state.outOrder) {
      if (!Number.isInteger(index) || index < 0 || index >= state.seats.length) {
        fail(g, 'outOrderRange', `outOrder contains ${String(index)}`);
      }
    }
    if (state.outOrder.length !== state.seats.length - 1) {
      fail(g, 'outOrderLength', `outOrder has ${state.outOrder.length} entries for ${state.seats.length} seats`);
    }
    for (let i = 0; i < state.seats.length; i += 1) {
      if (i !== winner && state.seats[i].count === 0 && !unique.has(i)) {
        fail(g, 'outOrderMissing', `eliminated seat ${i} (${state.seats[i].id}) missing from outOrder`);
      }
    }
    if (unique.has(winner)) {
      fail(g, 'winnerInOutOrder', `winner seat ${winner} appears in outOrder`);
    }
  } else {
    fail(g, 'outOrderShape', 'state.outOrder is not an array');
  }

  // Contract v2: a game reached by playing the last-human knockout reveal and
  // then letting the bots finish must keep that reveal and its dice at over.
  if (g.lastHumanReveal) {
    const captured = g.lastHumanReveal;
    stats.v2.lastHumanRevealsVerified += 1;
    if (!state.reveal) {
      fail(g, 'lastHumanRevealLost', 'phase over after the last-human knockout does not retain the knockout reveal');
    } else {
      if (state.reveal.kind !== captured.kind) {
        fail(g, 'lastHumanRevealKind', `over reveal kind=${String(state.reveal.kind)}, expected ${captured.kind}`);
      }
      if (state.reveal.caller !== captured.caller) {
        fail(g, 'lastHumanRevealCaller', `over reveal caller=${String(state.reveal.caller)}, expected ${captured.caller}`);
      }
      if (state.reveal.bidder !== captured.bidder) {
        fail(g, 'lastHumanRevealBidder', `over reveal bidder=${String(state.reveal.bidder)}, expected ${captured.bidder}`);
      }
      const finalDice = Array.isArray(state.reveal.dice)
        ? state.reveal.dice.map((entry) => (Array.isArray(entry) ? entry.slice() : null))
        : null;
      if (JSON.stringify(finalDice) !== JSON.stringify(captured.dice)) {
        fail(g, 'lastHumanRevealDiceChanged', 'over reveal dice differ from the human-eliminating reveal');
      }
      checkHumanRevealViews(g, state, captured, 'over');
    }
  }
  checkBotViews(g, state, 'over');

  if (g.round) {
    if (state.round === g.round.round) {
      verifyRoundLosses(g, g.round, state, true);
    } else if (state.round - g.round.round > 1) {
      stats.instantPlayouts += 1;
    }
  }

  for (const humanId of g.humanIds) {
    let view;
    try {
      view = callView(g, state, humanId);
    } catch {
      continue;
    }
    if (!view) continue;
    const you = seatIndexOf(state, humanId);
    const expected = you === winner ? 'win' : 'loss';
    if (view.result !== expected) {
      fail(g, 'viewResult', `viewFor(${humanId}).result=${String(view.result)}, expected ${expected}`);
    }
    if (view.phase !== 'over') {
      fail(g, 'viewPhaseOver', `viewFor(${humanId}).phase=${String(view.phase)} at game end`);
    }
  }
}

// ---------------------------------------------------------------------------
// One complete game
// ---------------------------------------------------------------------------

function playGame(g) {
  stats.gamesStarted += 1;
  const seatCount = g.state.seats.length;
  g.seatCount = seatCount;
  stats.startedBySeats.set(seatCount, (stats.startedBySeats.get(seatCount) || 0) + 1);
  stats.byRules.set(rulesKey(rulesOf(g.state)), (stats.byRules.get(rulesKey(rulesOf(g.state))) || 0) + 1);
  for (const humanId of g.humanIds) {
    const policy = g.policies[humanId] || 'auto';
    stats.byPolicy.set(policy, (stats.byPolicy.get(policy) || 0) + 1);
  }

  try {
    initTrackers(g, g.state);
  } catch (err) {
    fail(g, 'startCheckThrew', errText(err));
    stats.gamesAborted += 1;
    return false;
  }
  maybeSampleHidden(g, g.state);

  let ticks = 0;
  let aborted = false;

  while (true) {
    if (g.state.phase === 'over') break;
    if (ticks >= MAX_TICKS) {
      fail(g, 'maxTicks', `game did not end within ${MAX_TICKS} ticks (phase ${String(g.state.phase)}, round ${String(g.state.round)})`);
      aborted = true;
      break;
    }
    ticks += 1;
    stats.totalTicks += 1;
    stats.maxTicksPerGame = Math.max(stats.maxTicksPerGame, ticks);

    maybeCheckBotDecision(g, g.state);
    const preTick = snapshot(g.state);
    // The runtime advances the clock before each tick: ctx.tick is the new
    // tick number and applyAction copies it onto state.tick.
    const nextTick = (Number.isFinite(g.state.tick) ? g.state.tick : 0) + 1;
    g.ctx.tick = nextTick;
    g.ctx.now = nextTick * TICK_MS;
    let next;
    try {
      next = callApply(g, g.state, null, { type: 'tick' });
    } catch (err) {
      fail(g, 'tickThrew', errText(err));
      aborted = true;
      break;
    }
    afterTransition(g, preTick, next, 'tick');
    if (g.state.phase === 'over') break;

    // One action from each human whose seat is on turn, according to policy.
    for (const humanId of g.humanIds) {
      if (g.state.phase !== 'bidding') break;
      const you = seatIndexOf(g.state, humanId);
      if (you < 0) {
        fail(g, 'humanSeatMissing', `human ${humanId} lost their seat`);
        continue;
      }
      if (g.state.turn !== you) continue;
      checkBidLegality(g, g.state, humanId);

      const policy = g.policies[humanId] || 'auto';
      const action = choosePolicyAction(g, g.state, policy);
      if (!action) continue;

      const preAction = snapshot(g.state);
      syncCtx(g.ctx, g.state);
      let valid;
      try {
        valid = callValidate(g, g.state, humanId, action);
      } catch {
        aborted = true;
        break;
      }
      if (!valid) {
        fail(g, 'policyActionRejected', `${policy} produced ${JSON.stringify(action)} for ${humanId}; validateAction returned false`);
        continue;
      }
      try {
        next = callApply(g, g.state, humanId, action);
      } catch (err) {
        fail(g, 'actionThrew', `${policy} ${JSON.stringify(action)}: ${errText(err)}`);
        aborted = true;
        break;
      }
      stats.actions.appliedBid += action.type === 'bid' ? 1 : 0;
      stats.actions.appliedCall += action.type === 'call' ? 1 : 0;
      stats.actions.appliedExact += action.type === 'exact' ? 1 : 0;
      afterTransition(g, preAction, next, `human:${policy}:${action.type}`);
      if (g.state.phase === 'over') break;
    }
    if (aborted || g.state.phase === 'over') break;

    // Every human always also tries to send `continue`; the runtime only
    // applies it when validateAction accepts it (reveal with a seat).
    for (const humanId of g.humanIds) {
      if (g.state.phase === 'over') break;
      const preContinue = snapshot(g.state);
      syncCtx(g.ctx, g.state);
      let valid;
      try {
        valid = callValidate(g, g.state, humanId, { type: 'continue' });
      } catch {
        aborted = true;
        break;
      }
      if (!valid) continue;
      try {
        next = callApply(g, g.state, humanId, { type: 'continue' });
      } catch (err) {
        fail(g, 'continueThrew', `${humanId}: ${errText(err)}`);
        aborted = true;
        break;
      }
      stats.actions.continueApplied += 1;
      afterTransition(g, preContinue, next, `continue:${humanId}`);
    }
    if (aborted || g.state.phase === 'over') break;

    probeEliminatedSeats(g, g.state);
    maybeSampleHidden(g, g.state);
  }

  if (aborted || g.state.phase !== 'over') {
    stats.gamesAborted += 1;
    return false;
  }

  finishGame(g);
  stats.gamesCompleted += 1;
  stats.completedBySeats.set(seatCount, (stats.completedBySeats.get(seatCount) || 0) + 1);
  return true;
}

// ---------------------------------------------------------------------------
// Fresh tables: solo setup + newTable, and multi-human sessions
// ---------------------------------------------------------------------------

function policyMap(humanIds, gameIndex) {
  const policies = Object.create(null);
  for (let k = 0; k < humanIds.length; k += 1) {
    policies[humanIds[k]] = POLICIES[(gameIndex + k) % POLICIES.length];
  }
  return policies;
}

function assertTable(g, state, expectedSeats, expectedHumans, rules, requireRules) {
  g.state = state;
  if (!Array.isArray(state.seats)) {
    fail(g, 'newTableShape', 'newTable state has no seats array');
    return false;
  }
  if (state.seats.length !== expectedSeats) {
    fail(g, 'newTableSeatCount', `newTable gave ${state.seats.length} seats, expected ${expectedSeats}`);
  }
  const humans = state.seats.filter((seat) => seat.kind === 'human');
  if (humans.length !== expectedHumans) {
    fail(g, 'newTableHumanCount', `newTable gave ${humans.length} human seats, expected ${expectedHumans}`);
  }
  for (const humanId of g.humanIds) {
    if (seatIndexOf(state, humanId) < 0) {
      fail(g, 'newTableHumanMissing', `human ${humanId} missing after newTable`);
    }
  }
  if (requireRules) {
    const actual = rulesOf(state);
    if (actual.onesWild !== rules.onesWild || actual.exactCall !== rules.exactCall) {
      fail(
        g,
        'newTableRules',
        `newTable rules ${JSON.stringify(actual)}, expected ${JSON.stringify(rules)}`,
      );
    }
  }
  return true;
}

function applyNewTable(g, state, actorId, action) {
  syncCtx(g.ctx, state);
  let valid;
  try {
    valid = callValidate(g, state, actorId, action);
  } catch (err) {
    fail(g, 'newTableThrew', errText(err));
    return null;
  }
  if (!valid) {
    fail(g, 'newTableRejected', `${actorId} newTable ${JSON.stringify(action)} was rejected`);
    return null;
  }
  let next;
  try {
    next = callApply(g, state, actorId, action);
  } catch (err) {
    fail(g, 'newTableThrew', errText(err));
    return null;
  }
  stats.actions.newTable += 1;
  return next;
}

function runSoloGame(seed, seats, rules, policy) {
  const humanIds = ['h1'];
  const ctx = makeCtx(seed);
  const g = {
    seed,
    ctx,
    humanIds,
    policies: { h1: policy },
    seatCount: seats,
    state: null,
  };
  syncCtx(ctx, null);
  let state;
  try {
    state = callSetup(g);
  } catch (err) {
    fail(g, 'setupThrew', errText(err));
    stats.gamesAborted += 1;
    return;
  }
  g.state = state;
  const humansAtSetup = Array.isArray(state.seats)
    ? state.seats.filter((seat) => seat.kind === 'human').length
    : -1;
  if (humansAtSetup !== 1) {
    fail(g, 'setupHumanCount', `setup(['h1']) made ${humansAtSetup} human seats`);
  }

  const action = {
    type: 'newTable',
    bots: seats - 1,
    onesWild: rules.onesWild,
    exactCall: rules.exactCall,
  };
  const next = applyNewTable(g, state, 'h1', action);
  if (!next) {
    stats.gamesAborted += 1;
    return;
  }
  g.state = next;
  assertTable(g, next, seats, 1, rules, true);
  playGame(g);
}

const SESSION_TARGETS = {
  2: [4, 2, 3, 5, 6],
  3: [4, 3, 5, 6, 4],
  4: [4, 5, 6, 4, 5],
};

function sessionTargets(humans) {
  const list = SESSION_TARGETS[humans] || [4];
  const out = list.slice(0, GAMES_PER_SESSION - 1);
  while (out.length < GAMES_PER_SESSION - 1) out.push(Math.max(humans, 4));
  return out;
}

function runSession(humans, rules, sessionSeed) {
  const humanIds = Array.from({ length: humans }, (_, i) => `p${i + 1}`);
  const targets = sessionTargets(humans);

  const ctx = makeCtx(sessionSeed);
  const first = {
    seed: sessionSeed,
    ctx,
    humanIds,
    policies: policyMap(humanIds, 0),
    seatCount: humans,
    state: null,
  };
  syncCtx(ctx, null);
  let state;
  try {
    state = callSetup(first);
  } catch (err) {
    fail(first, 'setupThrew', errText(err));
    stats.gamesAborted += GAMES_PER_SESSION;
    return;
  }
  first.state = state;
  if (!playGame(first) || !first.state || first.state.phase !== 'over') {
    return;
  }
  let table = first.state;

  for (let gameIndex = 1; gameIndex < GAMES_PER_SESSION; gameIndex += 1) {
    const seed = nextSeed();
    const target = targets[gameIndex - 1];
    const nextCtx = makeCtx(seed);
    const g = {
      seed,
      ctx: nextCtx,
      humanIds,
      policies: policyMap(humanIds, gameIndex),
      seatCount: target,
      state: null,
    };
    const action = {
      type: 'newTable',
      bots: target - humans,
      onesWild: rules.onesWild,
      exactCall: rules.exactCall,
    };
    const next = applyNewTable(g, table, humanIds[0], action);
    if (!next) {
      stats.gamesAborted += GAMES_PER_SESSION - gameIndex;
      return;
    }
    g.state = next;
    assertTable(g, next, target, humans, rules, true);
    playGame(g);
    if (!g.state || g.state.phase !== 'over') return;
    table = g.state;
  }
}

// ---------------------------------------------------------------------------
// Ones are wild and can be bid: legality, raise order and resolution
// ---------------------------------------------------------------------------

// Once per (round, bid, human) on a human turn: validateAction and the exported
// isRaise must agree with the oracle for every quantity and face on the table.
function checkBidLegality(g, state, humanId) {
  const key = `${state.round}:${state.history.length}:${humanId}`;
  if (g.legalityKey === key) return;
  g.legalityKey = key;
  stats.ones.legalityProbes += 1;
  const wild = rulesOf(state).onesWild;
  const total = totalDice(state);
  for (let qty = 0; qty <= total + 1; qty += 1) {
    for (let face = 0; face <= 7; face += 1) {
      const action = { type: 'bid', qty, face };
      const expected = oracleLegalBid(state, qty, face);
      let accepted;
      try {
        accepted = callValidate(g, state, humanId, action);
      } catch {
        return;
      }
      stats.ones.legalityBids += 1;
      if (accepted !== expected) {
        fail(
          g,
          'bidLegality',
          `${qty}x${face} over ${state.bid ? `${state.bid.qty}x${state.bid.face}` : 'no bid'} ` +
          `(onesWild=${wild}, ${total} dice): validateAction=${accepted}, oracle=${expected}`,
        );
      }
      if (face >= 1 && face <= 6 && qty >= 1 && typeof logic.isRaise === 'function') {
        const lr = logic.isRaise({ qty, face }, state.bid, wild);
        if (lr !== isStrictRaise({ qty, face }, state.bid, wild)) {
          fail(g, 'isRaiseMismatch', `isRaise(${qty}x${face}, ${JSON.stringify(state.bid)}, ${wild}) = ${lr}`);
        }
      }
    }
  }
}

const IS_RAISE_TABLE = [
  // [bid, prev, onesWild, expected]
  [[3, 1], [5, 4], true, true],    // 5x4 -> ones need ceil(5/2) = 3
  [[2, 1], [5, 4], true, false],
  [[2, 1], [4, 6], true, true],    // 4x6 -> 2 ones
  [[1, 1], [4, 6], true, false],
  [[2, 1], [4, 5], true, true],
  [[2, 1], [3, 6], true, true],
  [[7, 2], [3, 1], true, true],    // 3 ones -> 2*3+1 of any other face
  [[7, 6], [3, 1], true, true],
  [[6, 6], [3, 1], true, false],
  [[6, 2], [3, 1], true, false],
  [[4, 1], [3, 1], true, true],    // ones -> ones needs more
  [[3, 1], [3, 1], true, false],
  [[2, 1], [3, 1], true, false],
  [[5, 3], [5, 2], true, true],    // other -> other unchanged
  [[5, 2], [5, 3], true, false],
  [[6, 2], [5, 6], true, true],
  [[1, 1], null, true, true],      // opening may be ones
  [[1, 2], null, true, true],
  [[2, 1], [1, 1], false, true],   // plain order: face 1 lowest
  [[1, 2], [1, 1], false, true],
  [[1, 1], [1, 2], false, false],
  [[3, 1], [5, 4], false, false],
  [[6, 1], [5, 6], false, true],
  [[5, 6], [5, 5], false, true],
  [[5, 5], [5, 6], false, false],
  [[7, 2], [3, 1], false, true],
  [[3, 2], [3, 1], false, true],
  [[3, 1], [3, 1], false, false],
  [[2, 1], [3, 1], false, false],
];

function runIsRaiseTable() {
  const g = { seed: 0, ctx: null, humanIds: [], policies: {}, seatCount: 0, state: null };
  if (typeof logic.isRaise !== 'function') {
    fail(g, 'isRaiseMissing', 'logic.js does not export isRaise');
    return;
  }
  for (const [b, p, wild, expected] of IS_RAISE_TABLE) {
    const bid = { qty: b[0], face: b[1] };
    const prev = p ? { qty: p[0], face: p[1] } : null;
    stats.ones.isRaiseCases += 1;
    const oracle = isStrictRaise(bid, prev, wild);
    if (oracle !== expected) {
      fail(g, 'oracleTable', `oracle ${b.join('x')} over ${p ? p.join('x') : 'none'} wild=${wild}: ${oracle}, table says ${expected}`);
    }
    const actual = logic.isRaise(bid, prev, wild);
    if (actual !== expected) {
      fail(g, 'isRaiseTable', `isRaise(${b.join('x')}, ${p ? p.join('x') : 'null'}, ${wild}) = ${actual}, expected ${expected}`);
    }
  }
  // Third argument optional: omitted means plain order.
  if (logic.isRaise({ qty: 2, face: 1 }, { qty: 4, face: 6 }) !== false) {
    fail(g, 'isRaiseDefault', 'isRaise(2x1, 4x6) without the flag must use plain order (false)');
  }
}

// Scripted tables with fixed dice: a ones bid is accepted and resolved by
// counting only ones; a face 2-6 bid counts the ones; plain rules unchanged.
function runOnesScenario(onesWild) {
  const seed = nextSeed();
  const ctx = makeCtx(seed);
  const g = { seed, ctx, humanIds: ['h'], policies: { h: 'auto' }, seatCount: 2, state: null };
  syncCtx(ctx, null);
  let state;
  try {
    state = callSetup(g);
  } catch (err) {
    fail(g, 'setupThrew', errText(err));
    return;
  }
  if (state.rules.onesWild !== true) {
    fail(g, 'defaultOnesWild', `setup() rules.onesWild=${state.rules.onesWild}, expected true by default`);
  }
  const table = applyNewTable(g, state, 'h', onesWild ? { type: 'newTable', bots: 1 } : { type: 'newTable', bots: 1, onesWild: false });
  if (!table) return;
  if (table.rules.onesWild !== onesWild) {
    fail(g, 'newTableOnesWild', `newTable without/with onesWild gave ${table.rules.onesWild}, expected ${onesWild}`);
  }
  const base = JSON.parse(JSON.stringify(table));
  base.seats[0].count = 5;
  base.seats[1].count = 5;
  base.seats[0].dice = [1, 1, 3, 4, 5];
  base.seats[1].dice = [1, 2, 2, 6, 6];
  base.phase = 'bidding';
  base.reveal = null;
  base.turn = 0;
  base.bid = null;
  base.history = [];
  base.turnEndsAt = base.tick + 300;
  base.botActAt = 0;

  // Opening on ones is legal under either rule set.
  const open = JSON.parse(JSON.stringify(base));
  g.state = open;
  syncCtx(ctx, open);
  if (!callValidate(g, open, 'h', { type: 'bid', qty: 3, face: 1 })) {
    fail(g, 'onesBidRejected', `3x1 opening rejected (onesWild=${onesWild})`);
  } else {
    const after = callApply(g, open, 'h', { type: 'bid', qty: 3, face: 1 });
    if (!after.bid || after.bid.face !== 1 || after.bid.qty !== 3) {
      fail(g, 'onesBidNotApplied', `3x1 opening not recorded: ${JSON.stringify(after.bid)}`);
    }
  }

  // Call a bot's bid on ones / on twos and check the counted dice.
  const cases = [
    { face: 1, qty: 3, count: 3 },
    { face: 1, qty: 4, count: 3 },
    { face: 2, qty: 5, count: onesWild ? 5 : 2 },
    { face: 6, qty: 4, count: onesWild ? 5 : 2 },
  ];
  for (const c of cases) {
    const s = JSON.parse(JSON.stringify(base));
    s.bid = { qty: c.qty, face: c.face, seat: 1 };
    s.history = [{ seat: 1, qty: c.qty, face: c.face }];
    g.state = s;
    syncCtx(ctx, s);
    stats.ones.scenarioChecks += 1;
    if (!callValidate(g, s, 'h', { type: 'call' })) {
      fail(g, 'onesCallRejected', `call on ${c.qty}x${c.face} rejected`);
      continue;
    }
    const r = callApply(g, s, 'h', { type: 'call' });
    const expectedCorrect = c.count >= c.qty;
    if (!r.reveal || r.reveal.count !== c.count || r.reveal.correct !== expectedCorrect) {
      fail(
        g,
        'onesResolve',
        `onesWild=${onesWild} call on ${c.qty}x${c.face}: reveal ${JSON.stringify(r.reveal && { count: r.reveal.count, correct: r.reveal.correct })}, expected count ${c.count}`,
      );
    }
  }

  // A standing ones bid: leaving ones needs 2q+1 under wild ones only.
  const s = JSON.parse(JSON.stringify(base));
  s.bid = { qty: 2, face: 1, seat: 1 };
  s.history = [{ seat: 1, qty: 2, face: 1 }];
  g.state = s;
  stats.ones.scenarioChecks += 1;
  const four = callValidate(g, s, 'h', { type: 'bid', qty: 4, face: 6 });
  const five = callValidate(g, s, 'h', { type: 'bid', qty: 5, face: 2 });
  if (four !== !onesWild || five !== true) {
    fail(g, 'leaveOnes', `over 2x1 (onesWild=${onesWild}): 4x6 ${four}, 5x2 ${five}`);
  }
}

// ---------------------------------------------------------------------------
// Contract v2 setup check: a human id that looks like a bot id must not collide
// ---------------------------------------------------------------------------

function runSetupIdCollisionCheck() {
  const seed = nextSeed();
  const ctx = makeCtx(seed);
  const g = {
    seed,
    ctx,
    humanIds: ['bot-1', 'h'],
    policies: { 'bot-1': 'auto', h: 'auto' },
    seatCount: 2,
    state: null,
  };
  syncCtx(ctx, null);
  let state;
  try {
    state = callSetup(g);
  } catch (err) {
    fail(g, 'setupThrew', errText(err));
    return;
  }
  stats.v2.setupIdCollisionChecks += 1;
  g.state = state;
  if (!Array.isArray(state.seats)) {
    fail(g, 'setupShape', "setup(ctx,['bot-1','h']) has no seats array");
    return;
  }
  g.seatCount = state.seats.length;
  const ids = state.seats.map((seat) => seat.id);
  if (new Set(ids).size !== ids.length) {
    fail(g, 'setupIdsCollide', `setup(ctx,['bot-1','h']) produced duplicate seat ids ${JSON.stringify(ids)}`);
  }
  for (const humanId of ['bot-1', 'h']) {
    const matches = state.seats.filter((seat) => seat.kind === 'human' && seat.id === humanId);
    if (matches.length !== 1) {
      fail(g, 'setupHumanIdMissing', `setup(ctx,['bot-1','h']) did not keep human id ${humanId}`);
    }
  }
  const humanIds = new Set(state.seats.filter((seat) => seat.kind === 'human').map((seat) => seat.id));
  for (let i = 0; i < state.seats.length; i += 1) {
    if (state.seats[i].kind === 'bot' && humanIds.has(state.seats[i].id)) {
      fail(g, 'setupBotIdCollision', `bot seat ${i} reused human id ${state.seats[i].id}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Lobby setup options: setup(ctx, players, { bots, onesWild, exactCall, names })
// ---------------------------------------------------------------------------

const SETUP_OPTION_CASES = [
  {
    players: ['a', 'b'],
    options: { bots: 2, onesWild: false, exactCall: true, names: { a: '  Captain Longname of the Harbour  ', b: '<i>Wren & Co</i>', ghost: 'Nobody' } },
    seats: 4, rules: { onesWild: false, exactCall: true }, names: ['Captain Longname', '<i>Wren & Co</i>'],
  },
  { players: ['solo'], options: { bots: 0 }, seats: 2, rules: { onesWild: true, exactCall: false }, names: ['You'] },
  { players: ['a', 'b', 'c'], options: { bots: 9, exactCall: true }, seats: 6, rules: { onesWild: true, exactCall: true }, names: ['Player 1', 'Player 2', 'Player 3'] },
  { players: ['solo'], options: undefined, seats: 4, rules: { onesWild: true, exactCall: false }, names: ['You'] },
  { players: ['a', 'b'], options: { names: { a: '   ', b: 7 } }, seats: 4, rules: { onesWild: true, exactCall: false }, names: ['Player 1', 'Player 2'] },
];

function runSetupOptionsCheck() {
  for (const c of SETUP_OPTION_CASES) {
    const seed = nextSeed();
    const g = { seed, ctx: makeCtx(seed), humanIds: c.players, policies: {}, seatCount: c.seats, state: null };
    let state;
    try {
      state = timed(g, 'setup', () => logic.setup(g.ctx, c.players, c.options));
    } catch {
      continue;
    }
    stats.bots.setupOptionChecks += 1;
    const where = `setup(${JSON.stringify(c.players)}, ${JSON.stringify(c.options)})`;
    const humans = state.seats.filter((s) => s.kind === 'human');
    if (state.seats.length !== c.seats || humans.length !== c.players.length) {
      fail(g, 'setupOptionsSeats', `${where}: ${state.seats.length} seats / ${humans.length} humans, expected ${c.seats} / ${c.players.length}`);
    }
    if (rulesKey(rulesOf(state)) !== rulesKey(c.rules) || typeof state.rules.onesWild !== 'boolean' || typeof state.rules.exactCall !== 'boolean') {
      fail(g, 'setupOptionsRules', `${where}: rules ${JSON.stringify(state.rules)}, expected ${JSON.stringify(c.rules)}`);
    }
    c.players.forEach((id, i) => {
      const view = logic.viewFor(state, id, g.ctx);
      if (!humans[i] || humans[i].id !== id || humans[i].name !== c.names[i] || view.seats[view.you].name !== c.names[i]) {
        fail(g, 'setupOptionsNames', `${where}: seat for ${id} is named ${JSON.stringify(humans[i] && humans[i].name)}, expected ${JSON.stringify(c.names[i])}`);
      }
    });
    checkReads(g, state, where, true);
    if (JSON.stringify(JSON.parse(JSON.stringify(state))) !== JSON.stringify(state)) {
      fail(g, 'setupOptionsJson', `${where}: state does not survive a JSON round trip`);
    }
  }
}

// ---------------------------------------------------------------------------
// Optional strength report: node design/tests/harness.mjs --strength [games]
// Slow and statistical, so never part of the default run. Plays the advisor
// (`auto`) and two exploit policies on the human seat against the bot roster
// (ones wild, exact call off) and prints win rates against the fair share,
// plus each temperament's win share in the advisor's games.
// ---------------------------------------------------------------------------

function runStrength(games) {
  const rankKey = (b, wild) => (wild && b.face === 1 ? 2 * b.qty * 8 + 7 : b.qty * 8 + b.face);
  const policies = {
    advisor: () => ({ type: 'auto' }),
    'always-call': (state) => (state.bid ? { type: 'call' } : { type: 'auto' }),
    'min-raise': (state) => {
      const wild = state.rules.onesWild;
      let best = null;
      for (let qty = 1; qty <= totalDice(state); qty += 1) {
        for (let face = 1; face <= 6; face += 1) {
          const bid = { qty, face };
          if (isStrictRaise(bid, state.bid, wild) && (!best || rankKey(bid, wild) < rankKey(best, wild))) best = bid;
        }
      }
      return best ? { type: 'bid', ...best } : { type: 'call' };
    },
  };
  const tempers = new Map();
  console.log(`strength: ${games} games per cell, ones wild, exact call off; win % (fair share)`);
  for (const [name, policy] of Object.entries(policies)) {
    const cells = [];
    for (let seats = 2; seats <= 6; seats += 1) {
      let wins = 0;
      for (let i = 0; i < games; i += 1) {
        const ctx = makeCtx((seats * 7919 + i * 104729 + 1) >>> 0);
        const state = logic.setup(ctx, ['h1'], { bots: seats - 1 });
        while (state.phase !== 'over') {
          if (state.phase === 'reveal') {
            ctx.tick = state.tick;
            logic.applyAction(state, 'h1', { type: 'continue' }, ctx);
          } else if (state.seats[state.turn].kind === 'human') {
            ctx.tick = state.tick;
            logic.applyAction(state, 'h1', policy(state), ctx);
          } else {
            ctx.tick = Math.max(state.tick + 1, state.botActAt || 0);
            logic.applyAction(state, null, { type: 'tick' }, ctx);
          }
        }
        if (state.seats[state.winner].kind === 'human') wins += 1;
        if (name !== 'advisor') continue;
        for (const seat of state.seats) {
          if (seat.kind !== 'bot') continue;
          const t = tempers.get(seat.temper) || { wins: 0, games: 0, fair: 0 };
          t.games += 1;
          t.fair += 1 / seats;
          if (state.seats[state.winner] === seat) t.wins += 1;
          tempers.set(seat.temper, t);
        }
      }
      cells.push(`${seats}: ${((100 * wins) / games).toFixed(1)} (${(100 / seats).toFixed(1)})`);
    }
    console.log(`  ${name.padEnd(12)} ${cells.join('  ')}`);
  }
  for (const [temper, t] of tempers) {
    console.log(`  ${temper.padEnd(9)} won ${t.wins} of ${t.games} seats (${((100 * t.wins) / t.games).toFixed(1)} %, fair ${((100 * t.fair) / t.games).toFixed(1)} %)`);
  }
}

// ---------------------------------------------------------------------------
// Extra stress (fresh seed, multi-human continuation already covers newTable)
// ---------------------------------------------------------------------------

function runSchedules() {
  runSetupIdCollisionCheck();
  runIsRaiseTable();
  runOnesScenario(true);
  runOnesScenario(false);
  runSetupOptionsCheck();

  // Solo tables: 1,050 games per seat count (5,250 total) covering every
  // house-rule combination and every policy evenly.
  for (let seats = 2; seats <= 6; seats += 1) {
    for (let i = 0; i < SOLO_GAMES_PER_SEAT; i += 1) {
      const rules = RULE_COMBOS[Math.floor(i / 4) % RULE_COMBOS.length];
      const policy = POLICIES[i % POLICIES.length];
      runSoloGame(nextSeed(), seats, rules, policy);
    }
  }

  // Multi-human sessions: 2–4 humans, every rule combo, six games per session
  // (the first from setup()'s defaultSeats fill, the rest via newTable with
  // 0–4 bots). 72 further complete games.
  for (const humans of [2, 3, 4]) {
    for (const rules of RULE_COMBOS) {
      runSession(humans, rules, nextSeed());
    }
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function fmtMs(value) {
  return `${value.toFixed(2)} ms`;
}

function report() {
  const seatKeys = [2, 3, 4, 5, 6];
  const seatLine = seatKeys
    .map((n) => `${n}:${stats.completedBySeats.get(n) || 0}`)
    .join(' ');
  const startedSeatLine = [...stats.startedBySeats.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([n, count]) => `${n}:${count}`)
    .join(' ');

  const coverage = [];
  for (const n of seatKeys) {
    const completed = stats.completedBySeats.get(n) || 0;
    if (completed < MIN_GAMES_PER_SEAT) {
      coverage.push(`seat count ${n}: ${completed} < ${MIN_GAMES_PER_SEAT} complete games`);
    }
  }
  if (stats.gamesCompleted < MIN_GAMES) {
    coverage.push(`total: ${stats.gamesCompleted} < ${MIN_GAMES} complete games`);
  }
  if (stats.hiddenSamples < HIDDEN_SAMPLES_MIN) {
    coverage.push(`hidden-info samples: ${stats.hiddenSamples} < ${HIDDEN_SAMPLES_MIN}`);
  }
  if (stats.v2.setupIdCollisionChecks < 1) {
    coverage.push('setup bot-id collision check did not run');
  }
  if (stats.v2.lastHumanCallExactReveals < 1) {
    coverage.push('last-human call/exact reveal cases: 0 (must be > 0)');
  }
  if (stats.ones.wildOnesBids < 1) coverage.push('accepted bids on ones under wild ones: 0 (must be > 0)');
  if (stats.ones.wildOnesReveals < 1) coverage.push('calls on a ones bid under wild ones: 0 (must be > 0)');
  if (stats.ones.legalityProbes < 1) coverage.push('bid legality cross-checks did not run');
  if (stats.ones.isRaiseCases < IS_RAISE_TABLE.length) coverage.push('isRaise table did not run');
  if (stats.ones.scenarioChecks < 10) coverage.push('scripted ones scenarios did not run');
  if (stats.bots.decisionChecks < MIN_GAMES) coverage.push(`bot decision checks: ${stats.bots.decisionChecks} < ${MIN_GAMES}`);
  if (stats.bots.setupOptionChecks < SETUP_OPTION_CASES.length) coverage.push('setup options check did not run');

  const maxOverall = Math.max(
    stats.maxMs.setup,
    stats.maxMs.validateAction,
    stats.maxMs.applyAction,
    stats.maxMs.viewFor,
  );

  const actions = stats.actions;
  const reveals = stats.reveals;

  console.log('============================================================');
  console.log(' Bluff Harbour — rules harness');
  console.log('============================================================');
  console.log(`games: ${stats.gamesCompleted} complete / ${stats.gamesStarted} started, ${stats.gamesAborted} aborted`);
  console.log(`seat counts (complete): ${seatLine}`);
  console.log(`seat counts (started):  ${startedSeatLine}`);
  console.log(`rules: ${[...stats.byRules.entries()].map(([k, v]) => `${k}:${v}`).join('  ')}`);
  console.log(`human policies: ${[...stats.byPolicy.entries()].map(([k, v]) => `${k}:${v}`).join('  ')}`);
  console.log(
    `actions: auto=${actions.auto} random=${actions.randomBid + actions.randomCall + actions.randomExact} ` +
    `(bid ${actions.randomBid}, call ${actions.randomCall}, exact ${actions.randomExact}) ` +
    `always-call=${actions.alwaysCall + actions.alwaysOpen} (open ${actions.alwaysOpen}) idle-turns=${actions.idleTurns}`,
  );
  console.log(
    `applied: bid=${actions.appliedBid} call=${actions.appliedCall} exact=${actions.appliedExact} ` +
    `continue=${actions.continueApplied} newTable=${actions.newTable}`,
  );
  console.log(
    `challenges: ${reveals.call + reveals.exact + reveals.timeout} total ` +
    `(call ${reveals.call}, exact ${reveals.exact} [correct ${reveals.exactCorrect}, wrong ${reveals.exactWrong}], timeout ${reveals.timeout})`,
  );
  console.log(`hidden-info samples: ${stats.hiddenSamples} states, ${stats.hiddenViewCalls} viewFor() calls`);
  console.log(
    `v2: bot-view checks ${stats.v2.botViewChecks}, setup id-collision checks ${stats.v2.setupIdCollisionChecks}, ` +
    `last-human call/exact reveals ${stats.v2.lastHumanCallExactReveals} ` +
    `(verified at over ${stats.v2.lastHumanRevealsVerified}), swallowed ${stats.v2.lastHumanRevealMissing}, ` +
    `timeout last-human play-outs ${stats.v2.timeoutLastHumanPlayouts}`,
  );
  console.log(`instant bot play-outs after all humans out: ${stats.instantPlayouts}`);
  console.log(
    `ones: wild ones bids ${stats.ones.wildOnesBids}, calls on wild ones bids ${stats.ones.wildOnesReveals}, ` +
    `legality cross-checks ${stats.ones.legalityProbes} turns / ${stats.ones.legalityBids} bids, ` +
    `isRaise table ${stats.ones.isRaiseCases} cases, scripted checks ${stats.ones.scenarioChecks}`,
  );
  console.log(`ticks: ${stats.totalTicks} total, max ${stats.maxTicksPerGame} per game`);
  console.log(
    `bots: decision checks ${stats.bots.decisionChecks} (bid ${stats.bots.decisionsByKind.bid}, call ${stats.bots.decisionsByKind.call}, ` +
    `exact ${stats.bots.decisionsByKind.exact}; legal, same with others' dice re-rolled), reads checks ${stats.bots.readsChecks}, ` +
    `setup option cases ${stats.bots.setupOptionChecks}`,
  );
  console.log(
    `max call time: setup ${fmtMs(stats.maxMs.setup)}, validateAction ${fmtMs(stats.maxMs.validateAction)}, ` +
    `applyAction ${fmtMs(stats.maxMs.applyAction)}, viewFor ${fmtMs(stats.maxMs.viewFor)}; ` +
    `overall ${fmtMs(maxOverall)} (limit ${LIMIT_MS} ms)`,
  );
  console.log(`failures: ${stats.failures.total}`);

  if (failureDetails.length > 0) {
    console.log('');
    console.log(`first ${failureDetails.length} failure(s):`);
    for (const detail of failureDetails) console.log(`  ${detail}`);
  }
  if (stats.failures.total > failureDetails.length) {
    console.log(`  … ${stats.failures.total - failureDetails.length} further failure(s) not printed`);
  }
  if (Object.keys(stats.failures.byCode).length > 0) {
    console.log(`failure codes: ${JSON.stringify(stats.failures.byCode)}`);
  }
  if (coverage.length > 0) {
    console.log('');
    console.log('coverage failures:');
    for (const item of coverage) console.log(`  ${item}`);
  }

  const ok = stats.failures.total === 0 && coverage.length === 0;
  console.log('');
  console.log(ok ? 'PASS — all invariants held across the full sweep.' : 'FAIL — see failures above.');
  process.exit(ok ? 0 : 1);
}

const strengthFlag = process.argv.indexOf('--strength');
if (strengthFlag >= 0) {
  const games = Number.parseInt(process.argv[strengthFlag + 1], 10);
  runStrength(Number.isInteger(games) && games > 0 ? games : 400);
  process.exit(0);
}

try {
  runSchedules();
} catch (err) {
  fail(null, 'harnessCrashed', errText(err));
}

report();
