// Bluff Harbour — liar's dice at a dockside tavern.
// Pure JSON state. Randomness comes only from ctx.random(); time comes only from ctx.tick.

export const meta = { minPlayers: 1, maxPlayers: 6, tickRate: 10, serverTick: true };

export const config = {
  startDice: 5, minSeats: 2, maxSeats: 6,
  defaultSeats: 4,            // setup() fills the table with bots up to this many seats when fewer humans join
  turnTimeoutTicks: 300,      // 30 s human turn clock; timeout forfeits one die
  botThinkTicks: [8, 18],     // bots (and disconnected humans, via the advisor) act after this many ticks
  revealTicks: 45,            // cups stay up this long unless every connected live human sends `continue`
  timeoutRevealTicks: 20,     // pause after a timeout forfeit
  // Public table read of each temperament: callBelow is the own-dice chance below
  // which it usually calls, bluff how often its bids outrun its dice, exactAbove
  // the exact-call chance it needs. The rest bends the shared move values:
  // callBias (+ calls less), risk (weight on being caught), lie (bonus for bids
  // on faces it holds few of), ones (bonus for ones bids), push (bonus for raising
  // the quantity), noise (how loosely it picks among good moves).
  temperaments: {
    cautious: { callBelow: 0.46, bluff: 0.05, exactAbove: 0.38, callBias: -0.062, risk: 1.247, lie: -0.064, ones: -0.05, push: 0, noise: 0.02 },
    steady:   { callBelow: 0.42, bluff: 0.12, exactAbove: 0.34, callBias: 0, risk: 1, lie: -0.02, ones: -0.04, push: 0, noise: 0.025 },
    sly:      { callBelow: 0.40, bluff: 0.25, exactAbove: 0.32, callBias: -0.012, risk: 0.888, lie: 0.052, ones: 0.024, push: 0, noise: 0.029 },
    bold:     { callBelow: 0.36, bluff: 0.30, exactAbove: 0.30, callBias: 0.007, risk: 0.861, lie: 0.023, ones: -0.03, push: 0.047, noise: 0.04 },
    reckless: { callBelow: 0.32, bluff: 0.40, exactAbove: 0.28, callBias: 0.03, risk: 0.8, lie: 0.07, ones: -0.03, push: 0.05, noise: 0.035 },
  },
  botRoster: [                // seat names, in fill order; bot ids are 'bot-1'...'bot-5'
    { name: 'Old Mags', temper: 'cautious' },
    { name: 'Captain Ferrow', temper: 'bold' },
    { name: 'Wren Calloway', temper: 'sly' },
    { name: 'Tobias Reef', temper: 'steady' },
    { name: 'Gull Harker', temper: 'reckless' },
  ],
};

const MAX_EVENTS = 40;
const TAIL_CACHE = new Map();

// ---------- small utilities ----------

function randomFloat(ctx) {
  if (!ctx || typeof ctx.random !== 'function') return 0.5;
  const r = ctx.random();
  if (typeof r !== 'number' || !isFinite(r)) return 0.5;
  if (r <= 0) return 0;
  if (r >= 1) return 0.999999999;
  return r;
}

function thinkDelay(ctx) {
  const lo = config.botThinkTicks[0];
  const hi = config.botThinkTicks[1];
  const span = Math.max(0, hi - lo);
  return lo + Math.floor(randomFloat(ctx) * (span + 1));
}

function rollDice(ctx, n) {
  const dice = [];
  for (let i = 0; i < n; i++) dice.push(1 + Math.floor(randomFloat(ctx) * 6));
  return dice;
}

// Accepts an array of dice arrays (one per seat) and also a flat dice list.
function countOne(d, face, onesWild) {
  if (d === face) return 1;
  if (onesWild && face !== 1 && d === 1) return 1;
  return 0;
}

export function countFace(diceArrays, face, onesWild) {
  let total = 0;
  if (!Array.isArray(diceArrays)) return 0;
  for (let a = 0; a < diceArrays.length; a++) {
    const dice = diceArrays[a];
    if (Array.isArray(dice)) {
      for (let i = 0; i < dice.length; i++) total += countOne(dice[i], face, onesWild);
    } else {
      total += countOne(dice, face, onesWild);
    }
  }
  return total;
}

// Raise order. With ones wild a bid on ones ranks as [2*qty, 7] and any other
// face as [qty, face] (Perudo conversion); without wild ones it is plain
// [qty, face] with face 1 lowest. A raise is a strictly greater key.
function rankQty(bid, onesWild) {
  return onesWild && bid.face === 1 ? 2 * bid.qty : bid.qty;
}

function rankFace(bid, onesWild) {
  return onesWild && bid.face === 1 ? 7 : bid.face;
}

function raises(qty, face, prev, onesWild) {
  if (!prev) return true;
  const q = onesWild && face === 1 ? 2 * qty : qty;
  const pq = rankQty(prev, onesWild);
  if (q !== pq) return q > pq;
  return (onesWild && face === 1 ? 7 : face) > rankFace(prev, onesWild);
}

export function isRaise(bid, prev, onesWild) {
  if (!bid || typeof bid !== 'object') return false;
  return raises(bid.qty, bid.face, prev, !!onesWild);
}

// True when some bid of at most `total` dice still beats `prev`.
function hasRaise(prev, total, onesWild) {
  if (!prev) return total >= 1;
  if (onesWild) return raises(total, 1, prev, true);
  return raises(total, 6, prev, false);
}

function legalBid(state, qty, face) {
  if (!Number.isInteger(qty) || qty < 1 || qty > totalDice(state)) return false;
  if (!Number.isInteger(face) || face < 1 || face > 6) return false;
  return raises(qty, face, state.bid, !!state.rules.onesWild);
}

function totalDice(state) {
  let total = 0;
  for (let i = 0; i < state.seats.length; i++) total += state.seats[i].count;
  return total;
}

function liveSeatIndexes(state) {
  const out = [];
  for (let i = 0; i < state.seats.length; i++) if (state.seats[i].count > 0) out.push(i);
  return out;
}

function liveHumanSeats(state) {
  return state.seats.filter((s) => s.kind === 'human' && s.count > 0);
}

function nextLiveFrom(state, idx) {
  const n = state.seats.length;
  for (let step = 1; step <= n; step++) {
    const j = ((idx + step) % n + n) % n;
    if (state.seats[j].count > 0) return j;
  }
  return -1;
}

function seatIndexById(state, playerId, kind) {
  for (let i = 0; i < state.seats.length; i++) {
    const s = state.seats[i];
    if (s.id === playerId && (!kind || s.kind === kind)) return i;
  }
  return -1;
}

function event(state, kind, extra) {
  state.serial = (state.serial || 0) + 1;
  const e = { id: state.serial, kind, tick: state.tick };
  if (extra) for (const k in extra) e[k] = extra[k];
  state.events.push(e);
  if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
}

// ---------- chance tables for the advisor and bots ----------

function distribution(n, kind) {
  const key = kind + ':' + n;
  const cached = TAIL_CACHE.get(key);
  if (cached) return cached;
  const p = kind === 'wild' ? 1 / 3 : 1 / 6;
  const q = 1 - p;
  const pmf = new Array(n + 1);
  let term = Math.pow(q, n);
  for (let i = 0; i <= n; i++) {
    pmf[i] = term;
    if (i < n) term *= ((n - i) / (i + 1)) * (p / q);
  }
  const tail = new Array(n + 2);
  let acc = 0;
  tail[n + 1] = 0;
  for (let i = n; i >= 0; i--) {
    acc += pmf[i];
    tail[i] = acc;
  }
  const out = { pmf, tail };
  TAIL_CACHE.set(key, out);
  return out;
}

function tailProb(dist, n, need) {
  if (need <= 0) return 1;
  if (need >= n + 1) return 0;
  const lo = Math.floor(need);
  const frac = need - lo;
  const a = lo < 0 ? 1 : dist.tail[lo];
  const b = lo + 1 > n ? 0 : dist.tail[lo + 1];
  return Math.min(1, Math.max(0, a + (b - a) * frac));
}

// ---------- hand beliefs: own dice + public bids + public reveal memory ----------
// The advisor and the bots share one model. For every other live seat it keeps
// a posterior over that seat's hand: every multiset of its dice count, weighted
// by its chance and by how well it explains the faces that seat bid this round
// (a seat leans towards bidding faces it holds; how strongly is learned from
// earlier reveals). Convolving those posteriors gives the unknown count of any
// face. Inputs: the acting seat's own dice, seat counts, history, rules and the
// public reveal memory `state.reads` — never another seat's hidden dice.

const TUNE = { future: 0.2, futurePow: 0.8, squeeze: 0.35, lean: 1.3, honest: 0.9, leanPrior: 6, curvePrior: 3, curveSoft: 0.07, rival: 0.8, rivalPow: 1, humanCall: 0.45, look: 1, lookPow: 1, floor: -0.2 };
const HAND_CACHE = new Map();
const CALL_BINS = 5;

function handTable(k, wild) {
  const key = k + (wild ? 'w' : 'p');
  const cached = HAND_CACHE.get(key);
  if (cached) return cached;
  const fact = [1];
  for (let i = 1; i <= k; i++) fact[i] = fact[i - 1] * i;
  const denom = Math.pow(6, k);
  const hands = [];
  const c = [0, 0, 0, 0, 0, 0, 0];
  const push = () => {
    let w = fact[k] / denom;
    const m = [0, 0, 0, 0, 0, 0, 0];
    const s = [0, 0, 0, 0, 0, 0, 0];
    for (let f = 1; f <= 6; f++) {
      w /= fact[c[f]];
      m[f] = wild && f !== 1 ? c[f] + c[1] : c[f];
      // A ones bid under wild ones needs half the quantity, so ones weigh double.
      s[f] = wild && f === 1 ? 2 * c[1] : m[f];
    }
    hands.push({ w, m, s });
  };
  const rec = (face, left) => {
    if (face === 6) {
      c[6] = left;
      push();
      return;
    }
    for (let x = 0; x <= left; x++) {
      c[face] = x;
      rec(face + 1, left - x);
    }
  };
  rec(1, k);
  HAND_CACHE.set(key, hands);
  return hands;
}

function convolve(a, b) {
  const out = new Float64Array(a.length + b.length - 1);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === 0) continue;
    for (let j = 0; j < b.length; j++) out[i + j] += a[i] * b[j];
  }
  return out;
}

function suffix(pmf) {
  const out = new Float64Array(pmf.length + 1);
  for (let i = pmf.length - 1; i >= 0; i--) out[i] = out[i + 1] + pmf[i];
  return out;
}

function tailAt(suf, need) {
  if (need <= 0) return 1;
  if (need >= suf.length - 1) return 0;
  return Math.min(1, suf[need]);
}

// Public reveal memory, one entry per seat: how far that seat's bids ran ahead of
// its own dice (`bids`, `lean`, a sum of z-scores), and how often it called a
// bid it faced, by the chance that bid had from its own dice (`faced`/`called`,
// five bins). Counts and sums only; filled from call/exact reveals, never dice.
function freshRead() {
  return { bids: 0, lean: 0, faced: [0, 0, 0, 0, 0], called: [0, 0, 0, 0, 0] };
}

function freshReads(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(freshRead());
  return out;
}

function readOf(state, j) {
  const r = Array.isArray(state.reads) ? state.reads[j] : null;
  return r && Array.isArray(r.faced) && Array.isArray(r.called) ? r : null;
}

function temperOf(seat) {
  return (seat && seat.kind === 'bot' && config.temperaments[seat.temper]) || null;
}

// Distinct seats other than `exclude` that bid `face` in history[0..upto), plus
// `extra` (a seat about to bid it); capped so history cannot dominate. This is
// the simple inference a table reader applies, used to predict their calls.
function supportFor(history, face, exclude, extra, upto) {
  let mask = 0;
  let count = 0;
  const end = upto === undefined ? history.length : upto;
  for (let i = 0; i < end; i++) {
    const h = history[i];
    const bit = 1 << h.seat;
    if (h.face === face && h.seat !== exclude && (mask & bit) === 0) {
      mask |= bit;
      count += 1;
    }
  }
  if (extra !== undefined && extra !== exclude && (mask & (1 << extra)) === 0) count += 1;
  return Math.min(3, count);
}

// The chance a seat holding `k` dice with `m` matches gives a bid of `qty`
// when it reads the rest of the table as unknown dice plus `sup` support.
function seatChance(total, k, face, wild, qty, m, sup) {
  const n = Math.max(0, total - k);
  return tailProb(distribution(n, wild && face !== 1 ? 'wild' : 'plain'), n, qty - m - sup);
}

// How strongly seat j's bids follow its dice (softmax sharpness over faces).
function seatLean(state, j) {
  const seat = state.seats[j];
  const temper = temperOf(seat);
  const h0 = temper ? TUNE.honest * Math.max(0, 1 - 1.5 * temper.bluff) : TUNE.honest;
  const r = readOf(state, j);
  const bids = r ? r.bids : 0;
  const lean = r ? r.lean : 0;
  const h = (lean + TUNE.leanPrior * h0) / (bids + TUNE.leanPrior);
  return TUNE.lean * Math.min(2, Math.max(0, h));
}

// Chance seat j calls, at five points of its own-dice chance (0.1 ... 0.9).
function callRates(state, j) {
  const seat = state.seats[j];
  const temper = temperOf(seat);
  const theta = temper ? temper.callBelow : TUNE.humanCall;
  const r = readOf(state, j);
  const rates = new Array(CALL_BINS);
  for (let b = 0; b < CALL_BINS; b++) {
    const p = (b + 0.5) / CALL_BINS;
    const prior = 1 / (1 + Math.exp((p - theta) / TUNE.curveSoft));
    const faced = r ? r.faced[b] : 0;
    const called = r ? r.called[b] : 0;
    rates[b] = (called + TUNE.curvePrior * prior) / (faced + TUNE.curvePrior);
  }
  return rates;
}

function rateAt(rates, p) {
  const x = p * CALL_BINS - 0.5;
  if (x <= 0) return rates[0];
  if (x >= CALL_BINS - 1) return rates[CALL_BINS - 1];
  const i = Math.floor(x);
  return rates[i] + (rates[i + 1] - rates[i]) * (x - i);
}

function callBin(p) {
  return Math.min(CALL_BINS - 1, Math.max(0, Math.floor(p * CALL_BINS)));
}

function beliefs(state, idx) {
  const wild = !!state.rules.onesWild;
  const total = totalDice(state);
  const seat = state.seats[idx];
  const own = seat && Array.isArray(seat.dice) ? seat.dice : [];
  const ownM = [0, 0, 0, 0, 0, 0, 0];
  for (let f = 1; f <= 6; f++) ownM[f] = countFace([own], f, wild);
  const seatPmf = new Array(state.seats.length).fill(null);
  const history = Array.isArray(state.history) ? state.history : [];
  for (let j = 0; j < state.seats.length; j++) {
    const k = state.seats[j].count;
    if (j === idx || k <= 0) continue;
    const faces = [];
    for (let i = 0; i < history.length; i++) {
      if (history[i].seat === j && faces.indexOf(history[i].face) < 0) faces.push(history[i].face);
    }
    const beta = faces.length ? seatLean(state, j) : 0;
    const acc = [null];
    if (beta <= 0) {
      // No usable evidence: each face count is the plain binomial.
      for (let f = 1; f <= 6; f++) acc.push(distribution(k, wild && f !== 1 ? 'wild' : 'plain').pmf);
      seatPmf[j] = acc;
      continue;
    }
    for (let f = 1; f <= 6; f++) acc.push(new Float64Array(k + 1));
    // Bid scores are whole numbers up to 2k, so their weights are a table.
    const lift = new Float64Array(2 * k + 1);
    for (let s = 0; s <= 2 * k; s++) lift[s] = Math.exp(beta * s);
    const hands = handTable(k, wild);
    let sum = 0;
    for (let h = 0; h < hands.length; h++) {
      const hand = hands[h];
      const s = hand.s;
      const z = lift[s[1]] + lift[s[2]] + lift[s[3]] + lift[s[4]] + lift[s[5]] + lift[s[6]];
      let w = hand.w;
      for (let i = 0; i < faces.length; i++) w *= lift[s[faces[i]]] / z;
      sum += w;
      for (let f = 1; f <= 6; f++) acc[f][hand.m[f]] += w;
    }
    for (let f = 1; f <= 6; f++) for (let m = 0; m <= k; m++) acc[f][m] /= sum;
    seatPmf[j] = acc;
  }
  const unknown = [null];
  for (let f = 1; f <= 6; f++) {
    let pmf = new Float64Array([1]);
    for (let j = 0; j < seatPmf.length; j++) if (seatPmf[j]) pmf = convolve(pmf, seatPmf[j][f]);
    unknown.push(pmf);
  }
  return { wild, total, ownM, seatPmf, unknown, tails: unknown.map((p) => (p ? suffix(p) : null)) };
}

function beliefTrue(B, face, qty) {
  return tailAt(B.tails[face], qty - B.ownM[face]);
}

function beliefExact(B, face, qty) {
  const need = qty - B.ownM[face];
  const pmf = B.unknown[face];
  return need >= 0 && need < pmf.length ? pmf[need] : 0;
}

// Every move the seat on turn can make, scored as the chance it costs this
// seat a die minus a credit (`rival`, shrinking with the table) for each die it
// costs a rival:
//   call  — the standing bid is true; else its bidder pays.
//   exact — a wrong exact call costs us; a right one costs every rival a die.
//   raise — the next seat calls it: whoever was wrong pays. If the next seat
//           raises instead, the round goes on and a share of it comes back
//           (`future`), less when the bid leaves the table hot.
// The next seat's call chance integrates our belief about its matches with its
// call curve (temperament prior, then what reveals showed of its calls).
function scoreMoves(state, idx) {
  const B = beliefs(state, idx);
  const { wild, total, ownM } = B;
  const bid = state.bid;
  const moves = [];
  const live = liveSeatIndexes(state).length;
  const rivals = Math.max(1, live - 1);
  const rival = TUNE.rival / Math.pow(rivals, TUNE.rivalPow);
  if (bid) {
    const pt = beliefTrue(B, bid.face, bid.qty);
    moves.push({ type: 'call', loss: pt - (1 - pt) * rival, pt: 0, pc: 0 });
    if (state.rules.exactCall) {
      const pe = beliefExact(B, bid.face, bid.qty);
      moves.push({ type: 'exact', loss: 1 - pe - pe * rival * rivals, pt: pe, pc: 0 });
    }
  }
  const next = nextLiveFrom(state, idx);
  if (next < 0 || next === idx) return moves;
  const nextK = state.seats[next].count;
  const rates = callRates(state, next);
  const future = TUNE.future / Math.pow(rivals, TUNE.futurePow);
  // Share of a raise-over that comes straight back to us (all of it heads-up).
  const back = TUNE.look / Math.pow(rivals, TUNE.lookPow);
  const history = Array.isArray(state.history) ? state.history : [];
  for (let face = 1; face <= 6; face++) {
    let excl = new Float64Array([1]);
    for (let j = 0; j < B.seatPmf.length; j++) {
      if (j !== next && B.seatPmf[j]) excl = convolve(excl, B.seatPmf[j][face]);
    }
    const exclTail = suffix(excl);
    const nextPmf = B.seatPmf[next][face];
    const sup = supportFor(history, face, next, idx);
    const kind = wild && face !== 1 ? 'wild' : 'plain';
    const pubDist = distribution(total, kind);
    const nextN = Math.max(0, total - nextK);
    const nextDist = distribution(nextN, kind);
    for (let qty = 1; qty <= total; qty++) {
      if (!raises(qty, face, bid, wild)) continue;
      const forced = !hasRaise({ qty, face }, total, wild);
      let pc = 0;
      let ptc = 0;
      let pt = 0;
      let ret = 0;
      for (let m = 0; m <= nextK; m++) {
        const pm = nextPmf[m];
        if (pm === 0) continue;
        const c = forced ? 1 : rateAt(rates, tailProb(nextDist, nextN, qty - m - sup));
        const tm = tailAt(exclTail, qty - ownM[face] - m);
        pc += pm * c;
        ptc += pm * c * tm;
        pt += pm * tm;
        // If it raises instead, assume one more of the same face and that we
        // then call it or raise on.
        if (qty < total && c < 1) {
          const t2 = tailAt(exclTail, qty + 1 - ownM[face] - m);
          ret += pm * (1 - c) * Math.max(TUNE.floor, Math.min(t2 - (1 - t2) * rival, future));
        } else ret += pm * (1 - c) * future;
      }
      // How hot the table is after this bid, read from public counts alone.
      const heat = 1 - tailProb(pubDist, total, qty);
      const after = (1 - back) * future * (1 - TUNE.squeeze * heat) + (pc < 1 ? (back * ret) / (1 - pc) : 0);
      moves.push({ type: 'bid', qty, face, loss: pc - ptc - ptc * rival + (1 - pc) * after, pt, pc });
    }
  }
  return moves;
}

function moveAction(m) {
  return m.type === 'bid' ? { type: 'bid', qty: m.qty, face: m.face } : { type: m.type };
}

// ---------- advisor: the `auto` move ----------
// The move with the lowest chance of costing this seat a die. Deterministic.
function chooseAdvisorAction(state, idx) {
  const moves = scoreMoves(state, idx);
  let best = null;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    if (!best || m.loss < best.loss - 1e-12 || (Math.abs(m.loss - best.loss) <= 1e-12 && m.pt > best.pt)) best = m;
  }
  return best ? moveAction(best) : { type: 'call' };
}

// ---------- bots: the same core, bent by temperament and mixed by chance ----------
// Temperament shifts the move values (callBias on calling, risk on being caught,
// lie for raises on faces the bot holds few of, push for raising the quantity,
// ones for ones bids), then the bot samples among good moves with ctx.random()
// at its own `noise` temperature, so no bot plays a fixed pattern.
function chooseBotAction(state, idx, ctx) {
  const seat = state.seats[idx];
  const temper = temperOf(seat) || config.temperaments.steady;
  const moves = scoreMoves(state, idx);
  const roll = randomFloat(ctx);
  if (!moves.length) return { type: 'call' };
  const own = seat && Array.isArray(seat.dice) ? seat.dice : [];
  const wild = !!state.rules.onesWild;
  const prev = state.bid;
  const values = new Array(moves.length);
  let bestValue = Infinity;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    let v = m.loss;
    if (m.type === 'call') v += temper.callBias;
    else if (m.type === 'exact') v += m.pt < temper.exactAbove ? 1 : temper.callBias;
    else {
      v += (temper.risk - 1) * m.pc * (1 - m.pt);
      const held = countFace([own], m.face, wild);
      const expected = own.length * (wild && m.face !== 1 ? 1 / 3 : 1 / 6);
      if (held < expected) v -= temper.lie;
      if (m.face === 1) v -= temper.ones;
      if (prev && rankQty(m, wild) > rankQty(prev, wild)) v -= temper.push;
    }
    values[i] = v;
    if (v < bestValue) bestValue = v;
  }
  let sum = 0;
  const weights = new Array(moves.length);
  for (let i = 0; i < moves.length; i++) {
    const w = Math.exp(-(values[i] - bestValue) / temper.noise);
    weights[i] = w;
    sum += w;
  }
  let pick = roll * sum;
  for (let i = 0; i < moves.length; i++) {
    pick -= weights[i];
    if (pick <= 0) return moveAction(moves[i]);
  }
  return moveAction(moves[moves.length - 1]);
}

// ---------- reveal memory ----------
// After a call or exact reveal every cup is up, so what each seat held is
// public: score how far each bid ran ahead of its bidder's dice, and where
// each seat raised or called by the chance the bid it faced had from its dice.
function learnFromReveal(state, snapshot, callerIdx, kind) {
  if (!Array.isArray(state.reads) || state.reads.length !== state.seats.length) state.reads = freshReads(state.seats.length);
  const wild = !!state.rules.onesWild;
  const history = state.history;
  let total = 0;
  for (let i = 0; i < snapshot.length; i++) total += snapshot[i].length;
  const faced = (seat, i) => {
    const prev = history[i];
    const dice = snapshot[seat];
    const m = countFace([dice], prev.face, wild);
    const sup = supportFor(history, prev.face, seat, undefined, i + 1);
    return callBin(seatChance(total, dice.length, prev.face, wild, prev.qty, m, sup));
  };
  for (let i = 0; i < history.length; i++) {
    const h = history[i];
    const r = state.reads[h.seat];
    const dice = snapshot[h.seat];
    const k = dice.length;
    if (!r || k === 0) continue;
    const p = wild && h.face !== 1 ? 1 / 3 : 1 / 6;
    const z = (countFace([dice], h.face, wild) - k * p) / Math.sqrt(k * p * (1 - p));
    r.bids += 1;
    r.lean = Math.round((r.lean + z) * 1000) / 1000;
    if (i > 0) r.faced[faced(h.seat, i - 1)] += 1;
  }
  if (kind === 'call' && history.length) {
    const r = state.reads[callerIdx];
    if (r && snapshot[callerIdx].length) {
      const b = faced(callerIdx, history.length - 1);
      r.faced[b] += 1;
      r.called[b] += 1;
    }
  }
}

// ---------- round and turn plumbing ----------

function beginTurn(state, ctx) {
  const idx = state.turn;
  const seat = state.seats[idx];
  state.turnEndsAt = 0;
  state.botActAt = 0;
  if (!seat) return;
  event(state, 'turn', { seat: idx });
  if (seat.kind === 'bot' || !seat.connected) {
    state.botActAt = state.tick + thinkDelay(ctx);
  } else {
    state.turnEndsAt = state.tick + config.turnTimeoutTicks;
  }
}

function advanceTurn(state, ctx) {
  const next = nextLiveFrom(state, state.turn);
  if (next < 0) {
    endGame(state);
    return;
  }
  state.turn = next;
  beginTurn(state, ctx);
}

function startNextRound(state, ctx, openerHint) {
  state.round += 1;
  state.phase = 'bidding';
  state.bid = null;
  state.history = [];
  state.reveal = null;
  state.ready = [];
  state.turnEndsAt = 0;
  state.botActAt = 0;
  for (let i = 0; i < state.seats.length; i++) {
    const seat = state.seats[i];
    seat.dice = seat.count > 0 ? rollDice(ctx, seat.count) : [];
  }
  let opener = Number.isInteger(openerHint) ? openerHint : 0;
  if (opener < 0 || opener >= state.seats.length) opener = 0;
  if (state.seats[opener].count <= 0) opener = nextLiveFrom(state, opener);
  if (opener < 0) {
    endGame(state);
    return;
  }
  state.turn = opener;
  event(state, 'round', { round: state.round, opener });
  beginTurn(state, ctx);
}

function recordBid(state, ctx, idx, action) {
  state.bid = { qty: action.qty, face: action.face, seat: idx };
  state.history.push({ seat: idx, qty: action.qty, face: action.face });
  event(state, 'bid', { seat: idx, qty: action.qty, face: action.face });
  advanceTurn(state, ctx);
}

// ---------- losses and endings ----------

function applyLoss(state, idx) {
  const seat = state.seats[idx];
  if (!seat || seat.count <= 0) return;
  seat.count -= 1;
  event(state, 'lose', { seat: idx, left: seat.count });
  if (seat.count === 0) {
    if (!state.outOrder.includes(idx)) {
      state.outOrder.push(idx);
      event(state, 'out', { seat: idx });
    }
  }
}

function endGame(state) {
  const live = liveSeatIndexes(state);
  state.phase = 'over';
  state.turnEndsAt = 0;
  state.botActAt = 0;
  if (live.length === 1) {
    state.winner = live[0];
    state.turn = live[0];
  } else {
    state.winner = null;
  }
  event(state, 'over', { winner: state.winner });
}

function nextOpenerFromReveal(state) {
  const r = state.reveal;
  if (!r) return state.turn;
  if (r.kind === 'exact' && r.correct) return r.caller;
  const loser = Array.isArray(r.losers) && r.losers.length ? r.losers[0] : null;
  if (loser === null) return state.turn;
  const seat = state.seats[loser];
  if (seat && seat.count > 0) return loser;
  return nextLiveFrom(state, loser);
}

function afterLosses(state) {
  const live = liveSeatIndexes(state);
  if (live.length === 0) {
    endGame(state);
    return;
  }
  if (live.length === 1) {
    endGame(state);
    return;
  }
  // Contract v2: the challenge that knocks the last human out plays as a normal
  // reveal (phase 'reveal', dice visible, `out` event emitted). The remaining
  // bots finish the game only when that reveal ends (see finishReveal), which
  // keeps the human-eliminating reveal in the final 'over' state.
  state.phase = 'reveal';
}

// All humans are out: the remaining bots finish the game inside this action.
function playBotsOut(state, ctx) {
  const opener = nextOpenerFromReveal(state);
  startNextRound(state, ctx, opener);
  let guard = 0;
  while (state.phase !== 'over' && guard < 40000) {
    guard += 1;
    const idx = state.turn;
    const seat = state.seats[idx];
    if (!seat || seat.count <= 0) break;
    const action = seat.kind === 'bot' ? chooseBotAction(state, idx, ctx) : chooseAdvisorAction(state, idx);
    applyGeneratedAction(state, ctx, idx, action);
    if (state.phase === 'reveal') {
      const nextOpener = nextOpenerFromReveal(state);
      startNextRound(state, ctx, nextOpener);
    }
  }
}

function resolveChallenge(state, ctx, callerIdx, kind) {
  const bid = state.bid;
  if (!bid) return;
  const face = bid.face;
  const qty = bid.qty;
  const count = countFace(state.seats.map((s) => s.dice), face, state.rules.onesWild);
  let correct;
  let losers;
  if (kind === 'exact') {
    correct = count === qty;
    losers = correct ? liveSeatIndexes(state).filter((i) => i !== callerIdx) : [callerIdx];
    event(state, 'exact', { seat: callerIdx });
  } else {
    correct = count >= qty;
    losers = [correct ? callerIdx : bid.seat];
    event(state, 'call', { seat: callerIdx, target: bid.seat });
  }
  const snapshot = state.seats.map((s) => (Array.isArray(s.dice) ? s.dice.slice() : []));
  learnFromReveal(state, snapshot, callerIdx, kind);
  state.reveal = {
    kind,
    caller: callerIdx,
    bidder: bid.seat,
    bid: { qty, face, seat: bid.seat },
    count,
    correct,
    losers: losers.slice(),
    endsAt: state.tick + config.revealTicks,
    dice: snapshot,
  };
  state.ready = [];
  state.phase = 'reveal';
  state.turnEndsAt = 0;
  state.botActAt = 0;
  // The event's own kind is 'lift'; the reveal kind rides in liftKind.
  event(state, 'lift', { liftKind: kind, count, correct, qty, face });
  for (let i = 0; i < losers.length; i++) applyLoss(state, losers[i]);
  afterLosses(state);
}

function timeoutSeat(state, ctx, idx) {
  const seat = state.seats[idx];
  if (!seat || seat.count <= 0) return;
  const bid = state.bid ? { qty: state.bid.qty, face: state.bid.face, seat: state.bid.seat } : null;
  event(state, 'timeout', { seat: idx });
  state.reveal = {
    kind: 'timeout',
    caller: idx,
    bidder: bid ? bid.seat : null,
    bid,
    count: null,
    correct: false,
    losers: [idx],
    endsAt: state.tick + config.timeoutRevealTicks,
    dice: null,
  };
  state.ready = [];
  state.phase = 'reveal';
  state.turnEndsAt = 0;
  state.botActAt = 0;
  applyLoss(state, idx);
  if (Array.isArray(seat.dice) && seat.dice.length > seat.count) seat.dice = seat.dice.slice(0, seat.count);
  afterLosses(state);
}

function applyGeneratedAction(state, ctx, idx, action) {
  if (!action || typeof action !== 'object') return;
  if (action.type === 'bid') {
    if (!legalBid(state, action.qty, action.face)) return;
    recordBid(state, ctx, idx, action);
    return;
  }
  if (action.type === 'call' || action.type === 'exact') {
    if (!state.bid) return;
    if (action.type === 'exact' && !state.rules.exactCall) return;
    resolveChallenge(state, ctx, idx, action.type);
  }
}

function finishReveal(state, ctx) {
  if (state.phase !== 'reveal') return;
  // Contract v2: when the last human is already out, the bots finish the game
  // inside this action, but the reveal kept in the resulting 'over' state (and
  // the dice it exposes in views) is the one that knocked that human out.
  if (liveHumanSeats(state).length === 0) {
    const finalReveal = state.reveal;
    playBotsOut(state, ctx);
    state.reveal = finalReveal;
    return;
  }
  const opener = nextOpenerFromReveal(state);
  startNextRound(state, ctx, opener);
}

// ---------- tick ----------

function runTick(state, ctx) {
  if (state.phase === 'over') return;
  if (state.phase === 'bidding') {
    const idx = state.turn;
    const seat = state.seats[idx];
    if (!seat) return;
    if (seat.count <= 0) {
      advanceTurn(state, ctx);
      return;
    }
    if (seat.kind === 'bot' || !seat.connected) {
      if (state.turnEndsAt) state.turnEndsAt = 0;
      if (!state.botActAt) state.botActAt = state.tick + thinkDelay(ctx);
      if (state.tick >= state.botActAt) {
        const action = seat.kind === 'bot' ? chooseBotAction(state, idx, ctx) : chooseAdvisorAction(state, idx);
        applyGeneratedAction(state, ctx, idx, action);
      }
      return;
    }
    if (state.botActAt) state.botActAt = 0;
    if (!state.turnEndsAt) state.turnEndsAt = state.tick + config.turnTimeoutTicks;
    if (state.tick >= state.turnEndsAt) timeoutSeat(state, ctx, idx);
    return;
  }
  if (state.phase === 'reveal') {
    if (state.reveal && state.tick >= state.reveal.endsAt) finishReveal(state, ctx);
  }
}

// ---------- table construction ----------

// Contract v2: a bot id must never collide with a human id. `usedIds` carries
// the human ids for this table; a colliding base id gets 'x' appended until it
// is free (deterministic, and the caller's set is not part of the state).
function makeBotSeat(i, usedIds) {
  const entry = config.botRoster[i] || config.botRoster[config.botRoster.length - 1];
  let id = 'bot-' + (i + 1);
  if (usedIds) {
    while (usedIds.has(id)) id += 'x';
    usedIds.add(id);
  }
  return {
    id,
    name: entry.name,
    kind: 'bot',
    temper: entry.temper,
    count: config.startDice,
    dice: [],
    connected: true,
    expired: false,
  };
}

function makeHumanSeat(id, index, single, connected, expired) {
  return {
    id,
    name: single ? 'You' : 'Player ' + (index + 1),
    kind: 'human',
    temper: null,
    count: config.startDice,
    dice: [],
    connected: connected !== false,
    expired: !!expired,
  };
}

// options (all optional): { bots, onesWild, exactCall, names: { [playerId]: displayName } }.
// The runtime calls setup(ctx, players); a lobby host passes options to seat named players
// and pick the table before the first round.
export function setup(ctx, players, options) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const o = options && typeof options === 'object' ? options : {};
  let ids = Array.isArray(players)
    ? players.filter((id) => typeof id === 'string' && id.length > 0)
    : [];
  ids = ids.filter((id, i) => ids.indexOf(id) === i).slice(0, config.maxSeats);
  if (!ids.length) ids = ['player-1'];

  const single = ids.length === 1;
  const seats = [];
  const usedIds = new Set(ids);
  const names = o.names && typeof o.names === 'object' ? o.names : {};
  for (let i = 0; i < ids.length; i++) {
    const seat = makeHumanSeat(ids[i], i, single, true, false);
    const given = typeof names[ids[i]] === 'string' ? names[ids[i]].trim().slice(0, 16) : '';
    if (given) seat.name = given;
    seats.push(seat);
  }

  const target = Math.min(config.maxSeats, Math.max(config.minSeats, config.defaultSeats));
  let bots = Number.isInteger(o.bots) ? Math.max(0, o.bots) : Math.max(0, target - seats.length);
  if (seats.length + bots < config.minSeats) bots = config.minSeats - seats.length;
  bots = Math.min(bots, config.maxSeats - seats.length, config.botRoster.length);
  for (let i = 0; i < bots; i++) seats.push(makeBotSeat(i, usedIds));

  const state = {
    selfId: ids[0],
    tick: Number.isFinite(c.tick) ? c.tick : 0,
    serial: 0,
    round: 0,
    rules: { onesWild: o.onesWild !== false, exactCall: o.exactCall === true },
    seats,
    phase: 'bidding',
    turn: 0,
    bid: null,
    history: [],
    turnEndsAt: 0,
    botActAt: 0,
    reveal: null,
    ready: [],
    outOrder: [],
    winner: null,
    events: [],
    reads: freshReads(seats.length),
  };
  startNextRound(state, c, Math.floor(randomFloat(c) * seats.length));
  return state;
}

function applyNewTable(state, ctx, action) {
  const oldHumans = state.seats.filter((s) => s.kind === 'human');
  const single = oldHumans.length === 1;
  const seats = [];
  const usedIds = new Set();
  for (let i = 0; i < oldHumans.length; i++) {
    const old = oldHumans[i];
    seats.push(makeHumanSeat(old.id, i, single, old.connected, old.expired));
    usedIds.add(old.id);
  }
  for (let i = 0; i < action.bots; i++) seats.push(makeBotSeat(i, usedIds));

  state.seats = seats;
  state.rules = { onesWild: action.onesWild !== false, exactCall: action.exactCall === true };
  if (!seats.some((s) => s.id === state.selfId)) state.selfId = seats[0].id;
  state.phase = 'bidding';
  state.round = 0;
  state.bid = null;
  state.history = [];
  state.reveal = null;
  state.ready = [];
  state.outOrder = [];
  state.reads = freshReads(seats.length);
  state.winner = null;
  state.turn = 0;
  state.turnEndsAt = 0;
  state.botActAt = 0;

  event(state, 'table', {
    seats: state.seats.map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      temper: s.temper,
      count: s.count,
      connected: !!s.connected,
    })),
  });
  startNextRound(state, ctx, Math.floor(randomFloat(ctx) * seats.length));
}

function applyMembership(state, action, ctx) {
  const idx = seatIndexById(state, action.player, 'human');
  if (idx < 0) return;
  const seat = state.seats[idx];
  const wasConnected = seat.connected;
  if (typeof action.connected === 'boolean') seat.connected = action.connected;
  if (typeof action.expired === 'boolean') seat.expired = action.expired;
  if (state.phase === 'bidding' && state.turn === idx && wasConnected !== seat.connected) {
    if (!seat.connected) {
      state.turnEndsAt = 0;
      state.botActAt = state.tick + thinkDelay(ctx);
    } else {
      state.botActAt = 0;
      state.turnEndsAt = state.tick + config.turnTimeoutTicks;
    }
  }
}

// ---------- public actions ----------

export function validateAction(state, playerId, action, ctx) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.seats)) return false;
  if (!action || typeof action !== 'object' || Array.isArray(action)) return false;
  const type = action.type;

  if (type === 'tick' || type === 'membership') {
    if (playerId !== null) return false;
    if (type === 'tick') return true;
    if (typeof action.player !== 'string' || !action.player.length) return false;
    if (action.connected !== undefined && typeof action.connected !== 'boolean') return false;
    if (action.expired !== undefined && typeof action.expired !== 'boolean') return false;
    return action.connected !== undefined || action.expired !== undefined;
  }

  if (typeof playerId !== 'string') return false;
  const idx = seatIndexById(state, playerId, 'human');
  if (idx < 0) return false;
  const seat = state.seats[idx];

  if (type === 'newTable') {
    if (!Number.isInteger(action.bots)) return false;
    const humans = state.seats.filter((s) => s.kind === 'human').length;
    const total = humans + action.bots;
    if (total < config.minSeats || total > config.maxSeats) return false;
    if (action.bots < 0 || action.bots > config.botRoster.length) return false;
    if (state.phase !== 'over' && humans !== 1) return false;
    if (action.onesWild !== undefined && typeof action.onesWild !== 'boolean') return false;
    if (action.exactCall !== undefined && typeof action.exactCall !== 'boolean') return false;
    return true;
  }

  if (state.phase === 'bidding') {
    if (!seat || state.turn !== idx || seat.count <= 0) return false;
    if (type === 'bid') return legalBid(state, action.qty, action.face);
    if (type === 'call') return !!state.bid;
    if (type === 'exact') return !!state.bid && !!state.rules.exactCall;
    if (type === 'auto') return true;
    return false;
  }

  if (state.phase === 'reveal') return type === 'continue';
  return false;
}

export function applyAction(state, playerId, action, ctx) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.seats)) return state;
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  if (!validateAction(state, playerId, action, c)) return state;

  if (Number.isFinite(c.tick)) state.tick = Math.max(state.tick || 0, c.tick);
  else if (action.type === 'tick') state.tick = (state.tick || 0) + 1;

  if (action.type === 'tick') {
    runTick(state, c);
    return state;
  }
  if (action.type === 'membership') {
    applyMembership(state, action, c);
    return state;
  }

  const idx = seatIndexById(state, playerId, 'human');
  if (action.type === 'newTable') {
    applyNewTable(state, c, action);
    return state;
  }
  if (idx < 0) return state;

  if (action.type === 'auto') {
    const move = chooseAdvisorAction(state, idx);
    applyGeneratedAction(state, c, idx, move);
    return state;
  }
  if (action.type === 'bid') {
    recordBid(state, c, idx, action);
    return state;
  }
  if (action.type === 'call' || action.type === 'exact') {
    resolveChallenge(state, c, idx, action.type);
    return state;
  }
  if (action.type === 'continue') {
    const seat = state.seats[idx];
    if (!seat) return state;
    if (!state.ready.includes(seat.id)) state.ready.push(seat.id);
    const needed = state.seats.filter((s) => s.kind === 'human' && s.connected && s.count > 0);
    let allReady = true;
    for (let i = 0; i < needed.length; i++) {
      if (!state.ready.includes(needed[i].id)) {
        allReady = false;
        break;
      }
    }
    if (allReady) finishReveal(state, c);
    return state;
  }
  return state;
}

export function isGameOver(state, ctx) {
  const over = !!state && state.phase === 'over';
  let winners = [];
  if (over && state.winner !== null) {
    const seat = state.seats[state.winner];
    if (seat && seat.kind === 'human') winners = [seat.id];
  }
  return { over, winners };
}

// ---------- view ----------

function resultFor(state, playerId) {
  if (state.phase === 'over') {
    if (state.winner !== null) {
      const seat = state.seats[state.winner];
      if (seat && seat.kind === 'human' && seat.id === playerId) return 'win';
    }
    return 'loss';
  }
  const humans = state.seats.filter((s) => s.kind === 'human');
  if (humans.length === 1 && humans[0].id === playerId && humans[0].count === 0) return 'loss';
  return null;
}

function placeFor(state, seatIdx) {
  if (seatIdx < 0) return null;
  if (state.winner === seatIdx) return 1;
  const out = state.outOrder.indexOf(seatIdx);
  if (out >= 0) return state.seats.length - out;
  return null;
}

export function viewFor(state, playerId, ctx) {
  // Contract v2: only human seats answer to a playerId; a bot id is a spectator.
  const you = seatIndexById(state, playerId, 'human');
  const expose = !!(
    state.reveal &&
    state.reveal.dice &&
    state.reveal.kind !== 'timeout' &&
    (state.phase === 'reveal' || state.phase === 'over')
  );

  const seats = state.seats.map((s, i) => {
    let dice = null;
    if (expose) {
      // The exposed round is the source of truth for every seat's dice while a
      // call/exact reveal is visible (in 'over' it can be the retained reveal
      // that knocked the last human out, not the bots' final round).
      const snap = state.reveal.dice[i];
      dice = Array.isArray(snap) ? snap.slice() : [];
    } else if (i === you) {
      dice = Array.isArray(s.dice) ? s.dice.slice() : [];
    }
    return {
      id: s.id,
      name: s.name,
      kind: s.kind,
      temper: s.temper,
      count: s.count,
      out: s.count === 0,
      connected: !!s.connected,
      dice,
    };
  });

  let reveal = null;
  if (state.reveal) {
    const r = state.reveal;
    reveal = {
      kind: r.kind,
      caller: r.caller,
      bidder: r.bidder,
      bid: r.bid ? { qty: r.bid.qty, face: r.bid.face, seat: r.bid.seat } : null,
      count: r.count,
      correct: r.correct,
      losers: Array.isArray(r.losers) ? r.losers.slice() : [],
      endsAt: r.endsAt,
    };
  }

  let advice = null;
  if (you >= 0 && state.phase === 'bidding' && state.turn === you) {
    advice = chooseAdvisorAction(state, you);
  }

  const players = {};
  for (let i = 0; i < state.seats.length; i++) {
    const s = state.seats[i];
    if (s.kind === 'human') players[s.id] = { connected: !!s.connected, x: 0, z: 0 };
  }

  return {
    selfId: playerId,
    you,
    phase: state.phase,
    round: state.round,
    tick: state.tick,
    result: resultFor(state, playerId),
    rules: {
      onesWild: !!state.rules.onesWild,
      exactCall: !!state.rules.exactCall,
      startDice: config.startDice,
      turnTimeoutTicks: config.turnTimeoutTicks,
      revealTicks: config.revealTicks,
      tickRate: meta.tickRate,
    },
    seats,
    turn: state.turn,
    bid: state.bid ? { qty: state.bid.qty, face: state.bid.face, seat: state.bid.seat } : null,
    history: state.history.map((h) => ({ seat: h.seat, qty: h.qty, face: h.face })),
    turnEndsAt: state.turnEndsAt,
    reveal,
    totalDice: totalDice(state),
    outOrder: state.outOrder.slice(),
    winner: state.winner,
    place: placeFor(state, you),
    advice,
    players,
    events: state.events.map((e) => ({ ...e })),
  };
}

// ---------- test helpers ----------

export function referenceRoute(playerIndex) {
  return [
    { fromTick: 1, toTick: 10000, action: { type: 'auto' } },
    { fromTick: 1, toTick: 10000, action: { type: 'continue' } },
  ];
}

export function summarize(state) {
  return {
    phase: state.phase,
    round: state.round,
    counts: state.seats.map((s) => s.count),
    bid: state.bid ? { qty: state.bid.qty, face: state.bid.face, seat: state.bid.seat } : null,
    turn: state.turn,
    winner: state.winner,
    outOrder: state.outOrder.slice(),
    result: resultFor(state, state.selfId),
  };
}
