// DOM interface helpers for Bluff Harbour: mini die faces and the seat plates round the table.
// Seat names are player-chosen text in a lobby: they only ever reach the DOM as text nodes.
import { seatPositions } from './layout.js';

const PIPS = {
  1: [[50, 50]], 2: [[27, 27], [73, 73]], 3: [[27, 27], [50, 50], [73, 73]],
  4: [[27, 27], [73, 27], [27, 73], [73, 73]], 5: [[27, 27], [73, 27], [50, 50], [27, 73], [73, 73]],
  6: [[27, 25], [73, 25], [27, 50], [73, 50], [27, 75], [73, 75]],
};
export function dieFace(face) {
  const d = document.createElement('span');
  d.className = 'df';
  for (const [x, y] of PIPS[face] || []) { const i = document.createElement('i'); i.style.left = x + '%'; i.style.top = y + '%'; d.append(i); }
  return d;
}
// Bubble content: strings become text nodes, nodes (die faces) are appended as they are. No HTML strings.
const nodes = parts => (Array.isArray(parts) ? parts : [parts]).map(p => (typeof p === 'string' ? document.createTextNode(p) : p));
const seatLabel = (s, self) => (s.kind === 'bot' ? (TEMPER_LABEL[s.temper] || '') : !s.connected ? 'Away \u00b7 auto-play' : self ? 'Your seat' : 'Player');

export const TEMPER_LABEL = { cautious: 'Cautious', steady: 'Steady', sly: 'Sly', bold: 'Bold', reckless: 'Reckless' };

const CUP_CLEAR = 58;                    // from a side cup's centre to the near edge of its plate
const HUD = { right: 266, bottom: 80 };  // the round panel, top left (style.css #hud)

// Plates sit outside the cup, away from the table centre; seats in the top half get their bubble above,
// bottom-half seats below the cup get it above as well except the viewer's own plate (bubble above, plate left of dice).
export class SeatPlates {
  constructor(root) { this.root = root; this.els = []; this.key = ''; this.bubbleTimers = []; }

  build(view) {
    const key = view.seats.map(s => s.id + '\u0001' + s.name).join('\u0002') + '#' + view.you;
    if (key === this.key) return;
    this.key = key;
    this.root.textContent = '';
    this.bubbleTimers.forEach(clearTimeout);
    const pos = seatPositions(view.seats.length, view.you < 0 ? 0 : view.you);
    // The bid picker's strip (bottom right) comes from style.css, which sizes the picker per input type.
    const cs = getComputedStyle(this.root);
    const pkLeft = 960 - 10 - (parseFloat(cs.getPropertyValue('--pk-w')) || 250) - 6, pkTop = parseFloat(cs.getPropertyValue('--pk-top')) || 332;
    this.els = view.seats.map((s, i) => {
      const el = document.createElement('div');
      el.className = 'plate' + (i === view.you ? ' self' : '');
      for (const c of ['bubble', 'nm', 'tp', 'pips']) { const d = document.createElement('div'); d.className = c; el.append(d); }
      el.querySelector('.nm').textContent = s.name;
      this.root.append(el);
      // Placement uses the plate's real size: a 16-character name makes it wider.
      const hw = (el.offsetWidth || 140) / 2, hh = (el.offsetHeight || 56) / 2;
      const p = pos[i];
      let x, y;
      if (i === view.you) { x = 250; y = 478; }
      else {
        const dx = Math.cos(p.angle), dy = Math.sin(p.angle), far = dy < -0.6;
        if (far) { x = p.x; y = p.y - 64; el.classList.add('below'); }      // far side: plate above the cup, bubble drops below
        else { x = p.x + dx * (CUP_CLEAR + hw); y = p.y + dy * 30; }        // sides: plate outboard of the cup
        x = Math.max(hw + 6, Math.min(954 - hw, x)); y = Math.max(34, Math.min(500, y));
        if (x - hw < HUD.right && y - hh < HUD.bottom) {                   // keep clear of the HUD
          if (far) x = HUD.right + hw + 6; else y = HUD.bottom + hh + 6;
        }
        if (x + hw > pkLeft && y + hh > pkTop) { y = pkTop - hh - 6; el.classList.add('aside'); } // lift clear of the bid picker
      }
      el.style.left = x + 'px'; el.style.top = y + 'px';
      return el;
    });
    this.bubbleTimers = this.els.map(() => 0);
  }

  update(view, startDice) {
    this.build(view);
    view.seats.forEach((s, i) => {
      const el = this.els[i];
      el.classList.toggle('turn', view.phase === 'bidding' && view.turn === i);
      el.classList.toggle('out', s.out);
      el.classList.toggle('away', s.kind === 'human' && !s.connected);
      const tp = el.querySelector('.tp'), label = seatLabel(s, i === view.you);
      if (tp.textContent !== label) tp.textContent = label;
      const pips = el.querySelector('.pips');
      const want = `${s.count}/${startDice}`;
      if (pips.dataset.v !== want) {
        pips.dataset.v = want;
        pips.replaceChildren(...Array.from({ length: startDice }, (_, k) => { const p = document.createElement('span'); p.className = 'pip' + (k < s.count ? '' : ' gone'); return p; }));
      }
    });
  }

  say(seat, content, cls = '', ms = 2200) {
    const el = this.els[seat]; if (!el) return;
    const b = el.querySelector('.bubble');
    b.className = 'bubble ' + cls; b.replaceChildren(...nodes(content));
    void b.offsetWidth; b.classList.add('show');
    clearTimeout(this.bubbleTimers[seat]);
    if (ms) this.bubbleTimers[seat] = setTimeout(() => b.classList.remove('show'), ms);
  }
  hush(seat) { const el = this.els[seat]; el?.querySelector('.bubble').classList.remove('show'); }
  hushAll() { this.els.forEach((_, i) => this.hush(i)); }
  shake(seat) { const el = this.els[seat]; if (!el) return; el.classList.remove('lost'); void el.offsetWidth; el.classList.add('lost'); }
}
