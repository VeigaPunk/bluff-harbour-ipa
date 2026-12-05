// Bluff Harbour — canvas renderer (L3 lane).
// Draws the dockside table, leather cups, ivory dice, chalk slate and the reveal
// sequence on the fixed 960x540 logical stage. The caller has already applied the
// stage transform, so this module never reads canvas.width/height.
// Style: flat vector, thick ink outlines, two-tone fills plus one hard highlight.
// Contract: design/lanes.md, "Render contract".
import { STAGE, TABLE, SLATE, seatPositions } from './layout.js';

const INK = '#1a1210';
const WALL = '#342013';
const WALL_B = '#3d2718';
const WALL_C = '#2a1a12';
const WOOD = '#6b4426';
const WOOD_LIGHT = '#7d5230';
const WOOD_DARK = '#4e301a';
const WOOD_HI = '#8a5a36';
const LEATHER = '#7a2e22';
const LEATHER_LIGHT = '#9c4030';
const LEATHER_DARK = '#4a1a14';
const IVORY = '#f4ecd8';
const IVORY_SHADE = '#cfc3a6';
const BRASS = '#ffcf5a';
const SEAGLASS = '#6fd6c4';
const DANGER = '#e0503a';
const CHALK = '#e8e6dc';
const BOARD = '#2b2f2e';
const SKY_TOP = '#0f2233';
const SKY_BOT = '#1d3b52';
const SEA = '#17324a';
const SEA_LINE = '#2c5876';
const MOON = '#f3e6c0';
const PARCHMENT = '#f1e3c4';

const WINDOW = { x: 300, y: 10, w: 360, h: 96 };
const CUP_R = 25;
const DIE_OWN = 34;
const DIE_OTHER = 22;
const OWN_ROW_Y = 478;
const LEATHER_SHADE = '#66261c';
const STITCH = '#d08a5c';
const STITCH_DASH = [3, 3.2];
const NO_DASH = [];
const EMPTY = {};
// Star field inside the window: [x, y, size] relative to the window's top-left.
const STARS = [
  [18, 9, 1.5], [44, 22, 1], [71, 7, 1.2], [96, 30, 1], [122, 13, 1.6], [150, 26, 1],
  [196, 8, 1.2], [214, 33, 1], [238, 18, 1.4], [262, 6, 1], [318, 40, 1.2], [342, 12, 1],
];

const TAU = Math.PI * 2;

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeOutCubic(t) {
  const u = 1 - clamp01(t);
  return 1 - u * u * u;
}

function clockMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  return Date.now();
}

function num(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

function withAlpha(c, alpha, fn) {
  c.save();
  const base = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
  c.globalAlpha = base * clamp01(alpha);
  fn();
  c.restore();
}

function roundPath(c, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  c.beginPath();
  c.moveTo(x + rr, y);
  c.lineTo(x + w - rr, y);
  c.quadraticCurveTo(x + w, y, x + w, y + rr);
  c.lineTo(x + w, y + h - rr);
  c.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  c.lineTo(x + rr, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - rr);
  c.lineTo(x, y + rr);
  c.quadraticCurveTo(x, y, x + rr, y);
  c.closePath();
}

function ellipsePath(c, cx, cy, rx, ry) {
  c.beginPath();
  if (typeof c.ellipse === 'function') c.ellipse(cx, cy, Math.max(0.01, rx), Math.max(0.01, ry), 0, 0, TAU);
}

const PIP_LAYOUT = {
  1: [[0, 0]],
  2: [[-1, -1], [1, 1]],
  3: [[-1, -1], [0, 0], [1, 1]],
  4: [[-1, -1], [1, -1], [-1, 1], [1, 1]],
  5: [[-1, -1], [1, -1], [0, 0], [-1, 1], [1, 1]],
  6: [[-1, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [1, 1]],
};

// Draw one ivory die centred on (x, y). Exported so the client can reuse it.
// opts: { rot, dim, alpha, ring, ringColor, ringAlpha, ringWild, wild, chalk, shadow }
//   wild: the die shows a one while ones are wild (sea-glass pip and inset edge).
//   ringWild: the reveal ring marks a wild one counted toward a bid on another face.
export function drawDie(c, x, y, size, face, opts) {
  const o = opts || EMPTY;
  if (!Number.isFinite(size) || size < 2 || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const half = size / 2;
  const alpha = o.alpha != null ? o.alpha : o.dim ? 0.45 : 1;
  c.save();
  const baseAlpha = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
  c.globalAlpha = baseAlpha * clamp01(alpha);
  c.translate(x, y);
  if (o.shadow !== false) {
    // Soft cast shadow plus a tight dark contact line where the die meets the wood.
    c.fillStyle = 'rgba(20,12,8,0.26)';
    ellipsePath(c, half * 0.12, half * 0.84, half * 1.12, half * 0.42);
    c.fill();
    c.fillStyle = 'rgba(14,8,6,0.5)';
    ellipsePath(c, 0, half * 0.9, half * 0.92, half * 0.2);
    c.fill();
  }
  if (o.rot) c.rotate(o.rot);
  const rr = size * 0.2;

  if (o.chalk) {
    roundPath(c, -half, -half, size, size, rr);
    c.fillStyle = 'rgba(232,230,220,0.07)';
    c.fill();
    c.lineWidth = Math.max(1.4, size * 0.075);
    c.strokeStyle = CHALK;
    c.stroke();
  } else {
    // Two-tone body without a clip: the shade-coloured block, then the lit face
    // inset from the bottom and right so a hard edge-shade step remains.
    roundPath(c, -half, -half, size, size, rr);
    c.fillStyle = IVORY_SHADE;
    c.fill();
    roundPath(c, -half, -half, size * 0.9, size * 0.84, rr * 0.9);
    c.fillStyle = IVORY;
    c.fill();
    if (o.wild) {
      // Restrained sea-glass inset: a thin tinted bevel just inside the ink edge.
      const ins = Math.max(0.8, size * 0.05);
      c.strokeStyle = SEAGLASS;
      c.lineWidth = ins * 2;
      roundPath(c, -half + ins, -half + ins, size - ins * 2, size - ins * 2, rr * 0.8);
      c.stroke();
    }
    c.lineWidth = Math.max(1.5, size * 0.07);
    c.strokeStyle = INK;
    c.lineJoin = 'round';
    roundPath(c, -half, -half, size, size, rr);
    c.stroke();
    // One hard highlight along the top-left bevel.
    c.strokeStyle = 'rgba(255,255,255,0.75)';
    c.lineWidth = Math.max(1, size * 0.055);
    c.lineCap = 'round';
    c.beginPath();
    c.moveTo(-half * 0.6, -half * 0.62);
    c.lineTo(half * 0.24, -half * 0.62);
    c.stroke();
  }

  const faceInt = Number.isFinite(face) ? Math.round(face) : 0;
  const pips = PIP_LAYOUT[faceInt];
  if (pips) {
    const u = size * 0.235;
    const pr = Math.max(1.15, size * 0.074);
    if (o.wild && faceInt === 1 && !o.chalk) {
      // The wild one: a larger sea-glass pip with an ink ring and a hard glint.
      const wr = Math.max(2.4, size * 0.15);
      c.beginPath();
      c.arc(0, 0, wr, 0, TAU);
      c.fillStyle = SEAGLASS;
      c.fill();
      c.lineWidth = Math.max(1.2, size * 0.055);
      c.strokeStyle = INK;
      c.stroke();
      c.fillStyle = 'rgba(255,255,255,0.85)';
      c.beginPath();
      c.arc(-wr * 0.35, -wr * 0.35, wr * 0.28, 0, TAU);
      c.fill();
    } else {
      c.fillStyle = o.chalk ? CHALK : INK;
      c.beginPath();
      for (let i = 0; i < pips.length; i++) {
        const px = pips[i][0] * u, py = pips[i][1] * u;
        c.moveTo(px + pr, py);
        c.arc(px, py, pr, 0, TAU);
      }
      c.fill();
    }
  }

  if (o.ring) {
    const ring = o.ringColor || BRASS;
    const pulse = o.ringAlpha != null ? o.ringAlpha : 0.8;
    const rad = half * 1.18;
    const saved = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
    if (o.rot) c.rotate(-o.rot);
    // Soft halo, then a hard ring with an ink keyline so it reads on wood and on ivory.
    c.globalAlpha = saved * clamp01(pulse) * 0.32;
    c.strokeStyle = ring;
    c.lineWidth = Math.max(5, size * 0.26);
    c.beginPath();
    c.arc(0, 0, rad, 0, TAU);
    c.stroke();
    c.globalAlpha = saved;
    c.strokeStyle = INK;
    c.lineWidth = Math.max(3.2, size * 0.14);
    c.stroke();
    c.strokeStyle = ring;
    c.lineWidth = Math.max(2, size * 0.085);
    c.stroke();
    if (o.ringWild) {
      // Wild marker: a four-point sea-glass star on the ring's upper right.
      const sx = rad * 0.72, sy = -rad * 0.72, sr = Math.max(4, size * 0.24);
      c.beginPath();
      c.moveTo(sx, sy - sr);
      c.quadraticCurveTo(sx, sy, sx + sr, sy);
      c.quadraticCurveTo(sx, sy, sx, sy + sr);
      c.quadraticCurveTo(sx, sy, sx - sr, sy);
      c.quadraticCurveTo(sx, sy, sx, sy - sr);
      c.closePath();
      c.fillStyle = ring;
      c.fill();
      c.lineWidth = 1.3;
      c.strokeStyle = INK;
      c.stroke();
    }
  }
  c.restore();
}

function cupBodyPath(c, r, top, rimY, rimRY) {
  c.beginPath();
  c.moveTo(-r, rimY);
  c.bezierCurveTo(-r, -r * 0.35, -r * 0.62, top, 0, top);
  c.bezierCurveTo(r * 0.62, top, r, -r * 0.35, r, rimY);
  c.quadraticCurveTo(0, rimY + rimRY * 1.7, -r, rimY);
  c.closePath();
}

// Leather cup, drawn upside-down. opts: liftPx, rot, tip (0..1), dim, shakeX
function drawCup(c, x, y, r, opts) {
  const o = opts || EMPTY;
  const liftPx = num(o.liftPx, 0);
  const tip = clamp01(num(o.tip, 0));
  const shakeX = num(o.shakeX, 0);
  const base = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
  // Shadow stays on the table while the cup lifts: a soft cast shadow toward the
  // viewer (away from the lantern) and a tight contact line that fades as it rises.
  const lift01 = Math.min(1, Math.max(0, liftPx) / 90);
  const sh = 1 - lift01 * 0.45;
  c.fillStyle = INK;
  c.globalAlpha = base * 0.26;
  ellipsePath(c, x + 3, y + r * 0.9, r * 1.14 * sh, r * 0.38 * sh);
  c.fill();
  if (tip < 0.5) {
    c.globalAlpha = base * 0.55 * (1 - lift01 * 2.2 < 0 ? 0 : 1 - lift01 * 2.2);
    ellipsePath(c, x, y + r * 0.66, r * 1.0, r * 0.26);
    c.fill();
  }
  c.globalAlpha = base;

  c.save();
  if (o.dim) c.globalAlpha = base * 0.55;
  c.translate(x + shakeX, y - liftPx);
  c.rotate(num(o.rot, 0) + tip * 1.45);
  if (tip > 0) c.translate(tip * r * 0.25, tip * r * 0.2);

  const top = -r * 0.98;
  const rimY = r * 0.5;
  const rimRY = r * 0.3;
  // Body: bell shape, wide rim at the bottom, two-tone with the far side in shade.
  cupBodyPath(c, r, top, rimY, rimRY);
  c.fillStyle = LEATHER;
  c.fill();
  c.save();
  c.clip();
  c.fillStyle = LEATHER_SHADE;
  ellipsePath(c, r * 0.95, rimY * 0.2, r * 0.62, r * 1.5);
  c.fill();
  c.restore();
  cupBodyPath(c, r, top, rimY, rimRY);
  c.lineWidth = 2.6;
  c.strokeStyle = INK;
  c.lineJoin = 'round';
  c.stroke();

  // Stitched band above the rim.
  c.beginPath();
  c.ellipse(0, rimY - r * 0.3, r * 0.9, rimRY * 0.85, 0, Math.PI * 0.08, Math.PI * 0.92);
  c.setLineDash(STITCH_DASH);
  c.strokeStyle = STITCH;
  c.globalAlpha *= 0.7;
  c.lineWidth = 1.3;
  c.stroke();
  c.setLineDash(NO_DASH);
  c.globalAlpha = o.dim ? base * 0.55 : base;

  // Base disc on top of the upturned cup.
  ellipsePath(c, 0, top + r * 0.16, r * 0.4, r * 0.13);
  c.fillStyle = LEATHER_DARK;
  c.fill();
  c.lineWidth = 1.8;
  c.strokeStyle = INK;
  c.stroke();

  // Rim ellipse (the open edge resting on the table).
  ellipsePath(c, 0, rimY, r, rimRY);
  c.fillStyle = LEATHER_DARK;
  c.fill();
  c.lineWidth = 2.3;
  c.strokeStyle = INK;
  c.stroke();

  // Hard highlight on the lantern-facing shoulder, plus one glint.
  c.beginPath();
  c.ellipse(-r * 0.05, -r * 0.07, r * 0.66, r * 0.72, 0, Math.PI * 1.06, Math.PI * 1.62);
  c.strokeStyle = LEATHER_LIGHT;
  c.lineWidth = 4;
  c.lineCap = 'round';
  c.stroke();
  c.fillStyle = '#d27a5c';
  c.beginPath();
  c.ellipse(-r * 0.42, -r * 0.42, r * 0.09, r * 0.13, -0.6, 0, TAU);
  c.fill();

  // Narrow rim highlight where lantern light catches the lip.
  c.beginPath();
  c.ellipse(0, rimY, r * 0.9, rimRY * 0.72, 0, Math.PI * 1.08, Math.PI * 1.92);
  c.strokeStyle = LEATHER_LIGHT;
  c.lineWidth = 2;
  c.stroke();

  c.restore();
}

// ---------------------------------------------------------------- backdrop

function drawWall(c) {
  c.fillStyle = WALL_C;
  c.fillRect(0, 0, STAGE.w, STAGE.h);
  const board = 46;
  for (let row = 0, y = -8; y < STAGE.h + board; row++, y += board) {
    c.fillStyle = row % 2 ? WALL : WALL_B;
    c.fillRect(0, y, STAGE.w, board - 2);
    c.fillStyle = INK;
    c.fillRect(0, y + board - 2, STAGE.w, 2);
    // Sparse grain: cheap static strokes.
    c.strokeStyle = 'rgba(20,12,8,0.28)';
    c.lineWidth = 1;
    for (let k = 0; k < 7; k++) {
      const gx = ((row * 137 + k * 141) % 900) + 20;
      const gy = y + 8 + ((k * 13 + row * 7) % 26);
      c.beginPath();
      c.moveTo(gx, gy);
      c.lineTo(gx + 30 + ((k * 17) % 34), gy + ((k % 2) ? 2 : -1));
      c.stroke();
    }
    // Nail heads near the join.
    c.fillStyle = 'rgba(10,6,4,0.5)';
    for (let k = 0; k < 5; k++) {
      c.beginPath();
      c.arc(64 + k * 200, y + board - 8, 1.7, 0, TAU);
      c.fill();
    }
  }
  // Darker mast-side pillars framing the wall.
  withAlpha(c, 0.5, () => {
    c.fillStyle = '#241610';
    c.fillRect(0, 0, 22, STAGE.h);
    c.fillRect(STAGE.w - 22, 0, 22, STAGE.h);
  });
}

function drawWindow(c) {
  const wx = WINDOW.x, wy = WINDOW.y, ww = WINDOW.w, wh = WINDOW.h;
  // Wooden frame.
  roundPath(c, wx - 9, wy - 9, ww + 18, wh + 18, 9);
  c.fillStyle = WOOD_DARK;
  c.fill();
  c.lineWidth = 3.2;
  c.strokeStyle = INK;
  c.stroke();

  // Sky and sea interior, clipped.
  c.save();
  roundPath(c, wx, wy, ww, wh, 4);
  c.clip();
  if (typeof c.createLinearGradient === 'function') {
    const sky = c.createLinearGradient(0, wy, 0, wy + wh);
    sky.addColorStop(0, SKY_TOP);
    sky.addColorStop(0.62, SKY_BOT);
    sky.addColorStop(0.63, SEA);
    sky.addColorStop(1, '#102636');
    c.fillStyle = sky;
  } else {
    c.fillStyle = SKY_BOT;
  }
  c.fillRect(wx, wy, ww, wh);

  // Static star field (a few twinkle live in drawSea).
  c.fillStyle = MOON;
  for (let i = 0; i < STARS.length; i++) {
    c.globalAlpha = 0.35 + (i % 3) * 0.12;
    c.fillRect(wx + STARS[i][0], wy + STARS[i][1], STARS[i][2], STARS[i][2]);
  }
  c.globalAlpha = 1;

  // Moon: soft halo (sky light), flat disc, hard terminator shade and craters.
  const mx0 = wx + ww - 62, my0 = wy + 25;
  if (typeof c.createRadialGradient === 'function') {
    const halo = c.createRadialGradient(mx0, my0, 10, mx0, my0, 46);
    halo.addColorStop(0, 'rgba(243,230,192,0.28)');
    halo.addColorStop(1, 'rgba(243,230,192,0)');
    c.fillStyle = halo;
    c.fillRect(mx0 - 46, my0 - 46, 92, 92);
  }
  c.fillStyle = MOON;
  c.beginPath();
  c.arc(mx0, my0, 12.5, 0, TAU);
  c.fill();
  c.save();
  c.beginPath();
  c.arc(mx0, my0, 12.5, 0, TAU);
  c.clip();
  c.fillStyle = '#d9c99a';
  c.beginPath();
  c.arc(mx0 + 7, my0 + 4, 12, 0, TAU);
  c.fill();
  c.restore();
  withAlpha(c, 0.3, () => {
    c.fillStyle = '#b6a476';
    c.beginPath();
    c.arc(mx0 - 4, my0 - 3, 3.4, 0, TAU);
    c.arc(mx0 + 5, my0 + 4, 2.2, 0, TAU);
    c.fill();
  });

  // Harbour masts and rigging silhouettes.
  const horizon = wy + wh * 0.64;
  c.strokeStyle = '#081522';
  c.lineCap = 'round';
  const masts = [
    [0.13, 46, 0.14],
    [0.24, 62, 0.6],
    [0.31, 38, 0.35],
    [0.68, 54, 0.5],
    [0.79, 40, 0.25],
  ];
  for (let i = 0; i < masts.length; i++) {
    const mx = wx + ww * masts[i][0];
    c.lineWidth = 2.4;
    c.beginPath();
    c.moveTo(mx, horizon + 2);
    c.lineTo(mx + masts[i][2] * 6, wy + wh - masts[i][1]);
    c.stroke();
    // Yard arm.
    c.lineWidth = 1.6;
    const yardY = wy + wh - masts[i][1] + 14;
    c.beginPath();
    c.moveTo(mx - 13, yardY);
    c.lineTo(mx + 11, yardY - 2);
    c.stroke();
    // Rigging.
    c.lineWidth = 0.9;
    c.beginPath();
    c.moveTo(mx - 10, yardY);
    c.lineTo(mx, horizon + 2);
    c.lineTo(mx + 9, yardY - 2);
    c.stroke();
  }
  // A low dark hull line and its reflection.
  withAlpha(c, 0.9, () => {
    c.fillStyle = '#07121b';
    c.beginPath();
    c.ellipse(wx + ww * 0.3, horizon + 2, 46, 4.5, 0, 0, TAU);
    c.ellipse(wx + ww * 0.72, horizon + 3, 30, 3.4, 0, 0, TAU);
    c.fill();
  });
  withAlpha(c, 0.28, () => {
    c.fillStyle = MOON;
    c.fillRect(wx + ww - 74, horizon + 4, 24, 2);
    c.fillRect(wx + ww - 68, horizon + 9, 14, 1.5);
  });

  // Window mullions (wood, in front of the glass).
  c.restore();
  c.fillStyle = WOOD_DARK;
  c.strokeStyle = INK;
  c.lineWidth = 2;
  c.fillRect(wx + ww / 2 - 3.5, wy, 7, wh);
  c.strokeRect(wx + ww / 2 - 3.5, wy, 7, wh);
  c.fillRect(wx, wy + wh * 0.52, ww, 5.5);
  c.strokeRect(wx, wy + wh * 0.52, ww, 5.5);

  // Sill highlight.
  c.fillStyle = WOOD_HI;
  c.fillRect(wx - 8, wy + wh + 4, ww + 16, 3);
  roundPath(c, wx - 9, wy - 9, ww + 18, wh + 18, 9);
  c.lineWidth = 2.2;
  c.strokeStyle = INK;
  c.stroke();
}

function drawTable(c) {
  const { cx, cy, rx, ry } = TABLE;
  // Ground shadow, wider toward the viewer (light comes from the lantern above).
  withAlpha(c, 0.45, () => {
    c.fillStyle = '#0c0704';
    ellipsePath(c, cx, cy + 18, rx + 16, ry + 14);
    c.fill();
  });
  // Table thickness: the apron below the top edge, darker toward the viewer.
  ellipsePath(c, cx, cy + 13, rx, ry);
  c.fillStyle = '#3d2514';
  c.fill();
  c.lineWidth = 3;
  c.strokeStyle = INK;
  c.stroke();
  // Table body.
  ellipsePath(c, cx, cy, rx, ry);
  c.fillStyle = WOOD;
  c.fill();
  // Plank field, clipped to the top.
  c.save();
  ellipsePath(c, cx, cy, rx - 6, ry - 5);
  c.clip();
  c.fillStyle = WOOD_LIGHT;
  c.fillRect(cx - rx, cy - ry, rx * 2, ry * 2);
  for (let i = 0; i < 8; i++) {
    const y = cy - ry + 8 + i * (ry * 2 - 16) / 8;
    c.fillStyle = i % 2 ? WOOD : WOOD_LIGHT;
    c.fillRect(cx - rx, y, rx * 2, (ry * 2) / 8 - 1);
    c.fillStyle = WOOD_DARK;
    c.fillRect(cx - rx, y + (ry * 2) / 8 - 1, rx * 2, 2);
  }
  // Grain scratches.
  c.strokeStyle = 'rgba(78,48,26,0.55)';
  c.lineWidth = 1.2;
  for (let i = 0; i < 34; i++) {
    const gx = cx - rx + 24 + ((i * 97) % (rx * 2 - 60));
    const gy = cy - ry + 20 + ((i * 61) % (ry * 2 - 44));
    c.beginPath();
    c.moveTo(gx, gy);
    c.quadraticCurveTo(gx + 14, gy + (i % 2 ? 2 : -2), gx + 26 + (i % 5) * 6, gy);
    c.stroke();
  }
  // Lantern light falloff across the top: warm where the lantern hangs over it,
  // sinking into shade toward the rim (gradients read as light, per the guide).
  if (typeof c.createRadialGradient === 'function') {
    c.save();
    c.translate(cx, cy - 34);
    c.scale(1, ry / rx);
    const light = c.createRadialGradient(0, 0, 10, 0, 0, rx * 1.02);
    light.addColorStop(0, 'rgba(255,214,140,0.20)');
    light.addColorStop(0.45, 'rgba(255,196,110,0.07)');
    light.addColorStop(0.72, 'rgba(30,16,8,0)');
    light.addColorStop(1, 'rgba(30,16,8,0.42)');
    c.fillStyle = light;
    c.fillRect(-rx * 1.1, -rx * 1.4, rx * 2.2, rx * 2.8);
    c.restore();
  }
  c.restore();

  // Apron highlight: lantern light catching the front edge under the rim.
  c.beginPath();
  c.ellipse(cx, cy + 9, rx - 4, ry - 2, 0, Math.PI * 0.22, Math.PI * 0.78);
  c.strokeStyle = 'rgba(138,90,54,0.55)';
  c.lineWidth = 2;
  c.stroke();

  // Rim and ink outline.
  ellipsePath(c, cx, cy, rx - 3, ry - 3);
  c.strokeStyle = WOOD_DARK;
  c.lineWidth = 12;
  c.stroke();
  ellipsePath(c, cx, cy, rx - 9, ry - 9);
  c.strokeStyle = WOOD_HI;
  c.lineWidth = 3.5;
  c.stroke();
  ellipsePath(c, cx, cy, rx - 1, ry - 1);
  c.strokeStyle = INK;
  c.lineWidth = 3;
  c.stroke();
  // Hard highlight along the upper-left rim.
  c.beginPath();
  c.ellipse(cx, cy, rx - 12, ry - 12, 0, Math.PI * 1.04, Math.PI * 1.55);
  c.strokeStyle = '#a06c42';
  c.lineWidth = 4;
  c.stroke();
}

// Static room light baked into the backdrop cache: the lantern's wash on the back
// wall, its warm pool on the table top, and a subtle vignette that settles the
// corners into the dark. The live lantern halo carries the flicker on top.
function drawRoomLight(c) {
  if (typeof c.createRadialGradient !== 'function') return;
  const wash = c.createRadialGradient(480, 40, 20, 480, 40, 420);
  wash.addColorStop(0, 'rgba(255,200,120,0.10)');
  wash.addColorStop(1, 'rgba(255,200,120,0)');
  c.fillStyle = wash;
  c.fillRect(0, 0, STAGE.w, STAGE.h);
  const poolR = TABLE.rx * 0.88;
  c.save();
  c.translate(TABLE.cx, TABLE.cy - 8);
  c.scale(1, 0.58);
  const pool = c.createRadialGradient(0, 0, 20, 0, 0, poolR);
  pool.addColorStop(0, 'rgba(255,207,90,0.13)');
  pool.addColorStop(0.55, 'rgba(255,196,96,0.07)');
  pool.addColorStop(1, 'rgba(255,190,90,0)');
  c.fillStyle = pool;
  c.fillRect(-poolR, -poolR, poolR * 2, poolR * 2);
  c.restore();
  c.save();
  c.translate(STAGE.w / 2, STAGE.h * 0.48);
  c.scale(1, 0.62);
  const vig = c.createRadialGradient(0, 0, STAGE.w * 0.36, 0, 0, STAGE.w * 0.66);
  vig.addColorStop(0, 'rgba(8,5,3,0)');
  vig.addColorStop(1, 'rgba(8,5,3,0.55)');
  c.fillStyle = vig;
  c.fillRect(-STAGE.w, -STAGE.h * 1.3, STAGE.w * 2, STAGE.h * 2.6);
  c.restore();
}

function drawProps(c) {
  // Tankard, right of the slate.
  const tx = 612, ty = 208;
  withAlpha(c, 0.35, () => {
    c.fillStyle = INK;
    ellipsePath(c, tx, ty + 24, 20, 6);
    c.fill();
  });
  c.save();
  c.strokeStyle = INK;
  c.lineWidth = 2.4;
  // Handle.
  c.beginPath();
  c.arc(tx + 13, ty + 2, 9, -Math.PI * 0.45, Math.PI * 0.5);
  c.stroke();
  // Pewter body.
  roundPath(c, tx - 13, ty - 21, 26, 42, 5);
  c.fillStyle = '#5d6670';
  c.fill();
  c.stroke();
  // Two-tone + highlight.
  c.fillStyle = '#7d8791';
  c.fillRect(tx - 10, ty - 18, 7, 34);
  c.fillStyle = '#3f4851';
  c.fillRect(tx + 5, ty - 16, 6, 34);
  // Brass band.
  c.fillStyle = '#c79a4a';
  c.fillRect(tx - 13, ty + 5, 26, 5);
  c.strokeRect(tx - 13, ty + 5, 26, 5);
  // Ale and foam.
  ellipsePath(c, tx, ty - 21, 13, 5.5);
  c.fillStyle = '#e8e6dc';
  c.fill();
  c.stroke();
  ellipsePath(c, tx, ty - 20, 9.5, 3.6);
  c.fillStyle = '#d8c48c';
  c.fill();
  c.restore();

  // Candle, left of the slate (flame is drawn live).
  const kx = 352, ky = 206;
  withAlpha(c, 0.35, () => {
    c.fillStyle = INK;
    ellipsePath(c, kx, ky + 12, 17, 5);
    c.fill();
  });
  c.save();
  c.strokeStyle = INK;
  c.lineWidth = 2.2;
  // Brass dish.
  ellipsePath(c, kx, ky + 9, 16, 5.5);
  c.fillStyle = '#c79a4a';
  c.fill();
  c.stroke();
  ellipsePath(c, kx, ky + 6, 9, 3);
  c.fillStyle = '#8a6a33';
  c.fill();
  // Wax column.
  roundPath(c, kx - 6, ky - 27, 12, 34, 3);
  c.fillStyle = '#e8e6dc';
  c.fill();
  c.stroke();
  c.fillStyle = '#f7f3e6';
  c.fillRect(kx - 4.5, ky - 25, 3.5, 29);
  c.fillStyle = '#bfb9a4';
  c.fillRect(kx + 2.5, ky - 24, 2.5, 28);
  // Drip.
  ellipsePath(c, kx + 5, ky - 8, 2.4, 4.6);
  c.fillStyle = '#f7f3e6';
  c.fill();
  // Wick.
  c.strokeStyle = INK;
  c.lineWidth = 1.8;
  c.beginPath();
  c.moveTo(kx, ky - 27);
  c.lineTo(kx + 1, ky - 32);
  c.stroke();
  c.restore();
}

// ---------------------------------------------------------- live backdrop

// Radial glows built once per context, centred on the origin with unit-strength
// stops; callers place them with translate/scale and modulate them with globalAlpha.
function makeGlows(c) {
  if (typeof c.createRadialGradient !== 'function') return null;
  const radial = (r0, r1, stops) => {
    const gr = c.createRadialGradient(0, 0, r0, 0, 0, r1);
    for (let i = 0; i < stops.length; i += 2) gr.addColorStop(stops[i], stops[i + 1]);
    return gr;
  };
  return {
    lantern: radial(4, 150, [0, 'rgba(255,207,90,0.30)', 0.4, 'rgba(255,190,90,0.11)', 1, 'rgba(255,190,90,0)']),
    candle: radial(1, 34, [0, 'rgba(255,207,90,0.30)', 1, 'rgba(255,207,90,0)']),
    turn: radial(4, 54, [0, 'rgba(255,207,90,1)', 0.55, 'rgba(255,190,80,0.42)', 1, 'rgba(255,190,80,0)']),
    danger: radial(3, 54, [0, 'rgba(224,80,58,1)', 0.7, 'rgba(224,80,58,0.45)', 1, 'rgba(224,80,58,0)']),
  };
}

function drawSea(c, now) {
  const { x, y, w, h } = WINDOW;
  const horizon = y + h * 0.64;
  c.save();
  roundPath(c, x + 2, y + 2, w - 4, h - 4, 2);
  c.clip();
  // A slow cloud bank drifting across the sky.
  const cloudX = x + ((now * 0.004) % (w + 160)) - 80;
  c.globalAlpha = 0.16;
  c.fillStyle = '#3a5a74';
  c.beginPath();
  c.ellipse(cloudX, y + 20, 34, 5, 0, 0, TAU);
  c.ellipse(cloudX + 26, y + 16, 22, 4, 0, 0, TAU);
  c.fill();
  // Twinkling stars (a handful of the static field).
  c.fillStyle = MOON;
  for (let i = 0; i < STARS.length; i += 2) {
    const tw = 0.5 + 0.5 * Math.sin(now * 0.0021 + i * 2.3);
    c.globalAlpha = 0.5 * tw;
    c.fillRect(x + STARS[i][0] - 0.5, y + STARS[i][1] - 0.5, STARS[i][2] + 1, STARS[i][2] + 1);
  }
  c.strokeStyle = SEA_LINE;
  c.lineCap = 'round';
  // Far swell: thin, slow lines close to the horizon.
  c.lineWidth = 1;
  for (let i = 0; i < 8; i++) {
    const xx = x + ((i * 53 + now * (0.005 + (i % 2) * 0.002)) % (w + 60)) - 30;
    const yy = horizon + 2 + (i % 3) * 2.4;
    c.globalAlpha = 0.3;
    c.beginPath();
    c.moveTo(xx, yy);
    c.lineTo(xx + 10 + (i % 3) * 5, yy);
    c.stroke();
  }
  // Near swell: longer crests that bob.
  c.lineWidth = 1.6;
  for (let i = 0; i < 9; i++) {
    const speed = 0.010 + (i % 3) * 0.004;
    const xx = x + ((i * 47 + now * speed) % (w + 90)) - 45;
    const yy = horizon + 6 + (i % 4) * 5.2;
    const len = 16 + (i % 3) * 12;
    const bob = Math.sin(now * 0.0016 + i * 1.3) * 1.4;
    c.globalAlpha = 0.38 + (i % 2) * 0.18;
    c.beginPath();
    c.moveTo(xx, yy + bob);
    c.quadraticCurveTo(xx + len * 0.5, yy + bob - 2.2, xx + len, yy + bob);
    c.stroke();
  }
  // Moon reflection shimmer.
  c.fillStyle = MOON;
  for (let i = 0; i < 4; i++) {
    const yy = horizon + 5 + i * 5;
    const xx = x + w - 74 + Math.sin(now * 0.0012 + i) * 4 + i * 2;
    c.globalAlpha = 0.3 - i * 0.05;
    c.fillRect(xx, yy, 24 - i * 4, 1.6);
  }
  // Re-ink the centre mullion over the moving water; stop above the table edge.
  const mullTop = horizon - 4;
  const mullBottom = Math.min(y + h - 2, TABLE.cy - TABLE.ry - 2);
  if (mullBottom > mullTop) {
    c.globalAlpha = 1;
    c.fillStyle = WOOD_DARK;
    c.fillRect(x + w / 2 - 3.5, mullTop, 7, mullBottom - mullTop);
    c.strokeStyle = INK;
    c.lineWidth = 1;
    c.strokeRect(x + w / 2 - 3.5, mullTop, 7, mullBottom - mullTop);
  }
  c.restore();
}

function lanternSway(now) {
  return Math.sin(now * 0.0011) * 3.2 + Math.sin(now * 0.00047 + 1.7) * 1.1;
}

function lanternFlicker(now) {
  return 0.9 + Math.sin(now * 0.013) * 0.06 + Math.sin(now * 0.031) * 0.03 + Math.sin(now * 0.0071) * 0.02;
}

function drawLantern(c, now, G) {
  const sway = lanternSway(now);
  const ax = 480;
  const lx = ax + sway;
  const ly = 30;
  const flick = lanternFlicker(now);
  // Warm halo first.
  if (G) {
    c.save();
    c.translate(lx, ly + 6);
    c.scale(flick, flick);
    c.globalAlpha = 0.85 + (flick - 0.9) * 1.5;
    c.fillStyle = G.lantern;
    c.fillRect(-152, -152, 304, 304);
    c.restore();
  }
  // Chain and hook.
  c.strokeStyle = INK;
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(ax, 0);
  c.lineTo(lx, ly - 10);
  c.stroke();
  c.save();
  c.translate(lx, ly);
  c.rotate(sway * 0.012);
  // Top cap.
  c.beginPath();
  c.moveTo(-11, -10);
  c.lineTo(11, -10);
  c.lineTo(6, -4);
  c.lineTo(-6, -4);
  c.closePath();
  c.fillStyle = WOOD_DARK;
  c.fill();
  c.strokeStyle = INK;
  c.lineWidth = 2;
  c.stroke();
  // Glass housing with a live flame core.
  roundPath(c, -8, -4, 16, 22, 3);
  c.fillStyle = BRASS;
  c.fill();
  c.stroke();
  c.fillStyle = '#f3e6c0';
  c.fillRect(-5.5, -1, 11, 7);
  c.fillStyle = '#fff6dc';
  c.globalAlpha = 0.55 + (flick - 0.9) * 3;
  c.beginPath();
  c.ellipse(0, 7, 2.6 * flick, 4.4 * flick, 0, 0, TAU);
  c.fill();
  c.globalAlpha = 1;
  // Cage bars.
  c.beginPath();
  c.moveTo(-2.5, -4);
  c.lineTo(-2.5, 18);
  c.moveTo(2.5, -4);
  c.lineTo(2.5, 18);
  c.stroke();
  // Bottom cap.
  c.beginPath();
  c.moveTo(-7, 18);
  c.lineTo(7, 18);
  c.lineTo(5, 23);
  c.lineTo(-5, 23);
  c.closePath();
  c.fillStyle = WOOD_DARK;
  c.fill();
  c.stroke();
  c.restore();
}

// Dust motes drifting down through the lantern light. Positions are pure
// functions of time, so skipped frames are harmless.
function drawMotes(c, now) {
  c.fillStyle = PARCHMENT;
  for (let i = 0; i < 10; i++) {
    const period = 9000 + i * 1300;
    const t = ((now + i * 3700) % period) / period;
    const mx = 400 + ((i * 37) % 160) + Math.sin(now * 0.0006 + i * 1.7) * 14;
    const my = 52 + t * 150;
    c.globalAlpha = 0.28 * Math.sin(t * Math.PI);
    c.fillRect(mx, my, 1.6, 1.6);
  }
  c.globalAlpha = 1;
}

function drawCandleFlame(c, now, G) {
  const kx = 352;
  const ky = 174;
  const flick = 1 + Math.sin(now * 0.021) * 0.1 + Math.sin(now * 0.047 + 2) * 0.05;
  const lean = Math.sin(now * 0.0017) * 0.08 + Math.sin(now * 0.0053 + 1) * 0.04;
  // Small halo.
  if (G) {
    c.save();
    c.translate(kx, ky);
    c.scale(flick, flick);
    c.fillStyle = G.candle;
    c.fillRect(-36, -36, 72, 72);
    c.restore();
  }
  c.save();
  c.translate(kx, ky + 5);
  c.rotate(lean);
  c.translate(0, -5);
  c.scale(0.7 * flick, flick);
  c.beginPath();
  c.moveTo(0, -13);
  c.bezierCurveTo(6, -6, 5, 3, 0, 5);
  c.bezierCurveTo(-5, 3, -6, -6, 0, -13);
  c.fillStyle = BRASS;
  c.fill();
  c.strokeStyle = 'rgba(26,18,16,0.55)';
  c.lineWidth = 1.4;
  c.stroke();
  c.beginPath();
  c.moveTo(0, -6);
  c.bezierCurveTo(2.4, -2, 2.2, 2, 0, 3);
  c.bezierCurveTo(-2.2, 2, -2.4, -2, 0, -6);
  c.fillStyle = PARCHMENT;
  c.fill();
  c.restore();
}

// ---------------------------------------------------------------- slate

// Chalk lettering uses the interface reading face (style.css @font-face 'Harbour Mono').
const CHALK_FACE = '"Harbour Mono", ui-monospace, monospace';
const FONT_BIG = 'bold 26px ' + CHALK_FACE;
const FONT_X = 'bold 18px ' + CHALK_FACE;
const FONT_SMALL = 'bold 11px ' + CHALK_FACE;
const FONT_OPEN = 'bold 12px ' + CHALK_FACE;
const FONT_GHOST = 'bold 12px ' + CHALK_FACE;
const SLATE_PAD = 12;

// Chalk lettering with a faint dark under-stroke so it stays legible on the board.
function chalkText(c, text, x, y, font, alpha, color, align) {
  const base = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
  c.font = font;
  c.textAlign = align || 'center';
  c.textBaseline = 'middle';
  c.globalAlpha = base * clamp01(alpha == null ? 1 : alpha) * 0.5;
  c.fillStyle = '#121514';
  c.fillText(text, x + 1, y + 1.5);
  c.globalAlpha = base * clamp01(alpha == null ? 1 : alpha);
  c.fillStyle = color || CHALK;
  c.fillText(text, x, y);
  c.globalAlpha = base;
}

// Static slate: frame, board and old chalk dust. Drawn once into a sprite.
function drawSlateBase(c, left, top) {
  const w = SLATE.w, h = SLATE.h;
  // Wooden frame, two-tone: lit top-left bevel, shaded bottom-right.
  roundPath(c, left - 8, top - 8, w + 16, h + 16, 9);
  c.fillStyle = WOOD_DARK;
  c.fill();
  c.save();
  c.clip();
  c.fillStyle = '#3d2514';
  c.fillRect(left - 8, top + h, w + 16, 9);
  c.fillRect(left + w, top - 8, 9, h + 16);
  c.restore();
  roundPath(c, left - 8, top - 8, w + 16, h + 16, 9);
  c.lineWidth = 3;
  c.strokeStyle = INK;
  c.stroke();
  c.strokeStyle = WOOD_HI;
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(left - 4, top + h - 2);
  c.lineTo(left - 4, top - 1);
  c.quadraticCurveTo(left - 4, top - 4, left - 1, top - 4);
  c.lineTo(left + w - 2, top - 4);
  c.stroke();
  // Brass tacks in the corners.
  c.fillStyle = '#c79a4a';
  c.strokeStyle = INK;
  c.lineWidth = 1.2;
  for (let k = 0; k < 4; k++) {
    const tx = k % 2 ? left + w + 3.5 : left - 3.5;
    const ty = k < 2 ? top - 3.5 : top + h + 3.5;
    c.beginPath();
    c.arc(tx, ty, 2.2, 0, TAU);
    c.fill();
    c.stroke();
  }

  // Chalkboard, two-tone: a slightly lighter, lantern-lit upper band.
  roundPath(c, left, top, w, h, 4);
  c.fillStyle = BOARD;
  c.fill();
  c.save();
  c.clip();
  c.fillStyle = '#333837';
  c.fillRect(left, top, w, h * 0.42);
  // Faint old chalk dust and an erased smear.
  c.strokeStyle = 'rgba(232,230,220,0.07)';
  c.lineWidth = 1;
  for (let i = 0; i < 3; i++) {
    c.beginPath();
    c.moveTo(left + 12, top + 16 + i * 22);
    c.quadraticCurveTo(SLATE.x, top + 10 + i * 23, left + w - 14, top + 15 + i * 22);
    c.stroke();
  }
  c.fillStyle = 'rgba(232,230,220,0.035)';
  c.beginPath();
  c.ellipse(left + w * 0.3, top + h * 0.62, 34, 9, -0.15, 0, TAU);
  c.fill();
  c.restore();
  // Inner shadow under the frame lip.
  c.strokeStyle = 'rgba(10,8,7,0.55)';
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(left + 2, top + h - 3);
  c.lineTo(left + 2, top + 2);
  c.lineTo(left + w - 3, top + 2);
  c.stroke();
  roundPath(c, left, top, w, h, 4);
  c.lineWidth = 2;
  c.strokeStyle = INK;
  c.stroke();
  // A stub of chalk on the bottom rail.
  roundPath(c, left + w - 34, top + h + 2, 16, 5, 2);
  c.fillStyle = CHALK;
  c.fill();
  c.lineWidth = 1.2;
  c.stroke();
}

function drawSlateSprite(scale) {
  if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return null;
  try {
    const cv = document.createElement('canvas');
    const w = SLATE.w + SLATE_PAD * 2, h = SLATE.h + SLATE_PAD * 2;
    cv.width = Math.ceil(w * scale);
    cv.height = Math.ceil(h * scale);
    const c = cv.getContext ? cv.getContext('2d') : null;
    if (!c) return null;
    c.setTransform(scale, 0, 0, scale, 0, 0);
    drawSlateBase(c, SLATE_PAD, SLATE_PAD);
    return cv;
  } catch (err) {
    return null;
  }
}

// Sea-glass "ones wild" mark in the slate's top-right corner.
function drawWildMark(c, x, y) {
  roundPath(c, x - 6.5, y - 6.5, 13, 13, 3);
  c.lineWidth = 1.6;
  c.strokeStyle = SEAGLASS;
  c.stroke();
  c.fillStyle = SEAGLASS;
  c.beginPath();
  c.arc(x, y, 2.2, 0, TAU);
  c.fill();
}

// info: { bid, tally, wildTally, qty, face, revealKind, revealCount, tallyFinished, showTally, ghost, onesWild }
// fx: { kind, flashUntil, flashStart, shakeUntil, shakeStart }
function drawSlate(c, info, now, fx, sprite) {
  const w = SLATE.w, h = SLATE.h;
  const left = SLATE.x - w / 2;
  const top = SLATE.y - h / 2;
  let dx = 0, dy = 0;
  if (fx && fx.shakeUntil > now && fx.shakeUntil > fx.shakeStart) {
    const p = clamp01((fx.shakeUntil - now) / Math.max(1, fx.shakeUntil - fx.shakeStart));
    const amp = 6 * p;
    dx = Math.sin(now * 0.09) * amp;
    dy = Math.cos(now * 0.115) * amp * 0.55;
  }
  c.save();
  c.translate(dx, dy);

  // Contact shadow on the table, then the cached frame and board.
  c.fillStyle = 'rgba(12,7,4,0.35)';
  roundPath(c, left - 6, top - 2, w + 16, h + 18, 10);
  c.fill();
  if (sprite) c.drawImage(sprite, left - SLATE_PAD, top - SLATE_PAD, w + SLATE_PAD * 2, h + SLATE_PAD * 2);
  else drawSlateBase(c, left, top);

  const cx = SLATE.x;
  const cy = SLATE.y;
  const hasGhost = !!info.ghost && !info.showTally;
  const mainY = hasGhost ? cy - 11 : cy + 1;
  // Ones are wild for this slate unless the tally on screen is a bid on ones.
  const wildNow = info.onesWild && !(info.showTally && info.face === 1);
  if (wildNow) drawWildMark(c, left + w - 13, top + 13);

  if (info.showTally) {
    const qty = Math.max(0, num(info.qty, 0));
    const finalCount = Number.isFinite(info.revealCount) ? Math.max(0, info.revealCount) : Math.max(0, info.tally);
    const counting = !info.tallyFinished;
    const shown = counting ? Math.min(info.tally, finalCount) : finalCount;
    let tone = CHALK;
    if (!counting) {
      if (info.revealKind === 'exact' && finalCount === qty) tone = SEAGLASS;
      else if (finalCount >= qty) tone = BRASS;
      else tone = DANGER;
    }
    const numY = cy - 9;
    chalkText(c, String(shown), cx + 4, numY, FONT_BIG, 1, tone, 'right');
    chalkText(c, '×', cx + 16, numY, FONT_X, 0.95);
    drawDie(c, cx + 40, numY, 24, info.face, { shadow: false });
    // Second line: the bid, and how many of the count were wild ones.
    const bidText = 'bid ' + qty;
    if (wildNow && info.wildTally > 0) {
      const wildText = ' · ' + info.wildTally + ' wild';
      c.font = FONT_SMALL;
      const w1 = c.measureText(bidText).width;
      const w2 = c.measureText(wildText).width;
      const x0 = cx - (w1 + w2) / 2;
      chalkText(c, bidText, x0, cy + 23, FONT_SMALL, 0.85, CHALK, 'left');
      chalkText(c, wildText, x0 + w1, cy + 23, FONT_SMALL, 1, SEAGLASS, 'left');
    } else {
      chalkText(c, bidText, cx, cy + 23, FONT_SMALL, 0.85);
    }
  } else if (info.bid) {
    chalkText(c, info.bid.qty + ' ×', cx - 4, mainY, FONT_BIG, 1, CHALK, 'right');
    drawDie(c, cx + 22, mainY, 26, info.bid.face, { shadow: false });
  } else {
    chalkText(c, 'Open the bidding', cx, hasGhost ? cy - 9 : cy + 1, FONT_OPEN, 0.92);
  }

  if (hasGhost) {
    chalkText(c, info.ghost.qty + ' ×', cx + 2, cy + 24, FONT_GHOST, 0.5, CHALK, 'right');
    drawDie(c, cx + 16, cy + 24, 15, info.ghost.face, { chalk: true, alpha: 0.5, shadow: false });
  }

  // Flash overlays: chalk-white on a new bid, lantern red on a call.
  if (fx && fx.flashUntil > now && fx.flashUntil > fx.flashStart) {
    const span = Math.max(1, fx.flashUntil - fx.flashStart);
    const p = clamp01((now - fx.flashStart) / span);
    const fade = 1 - p;
    const base = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
    c.save();
    roundPath(c, left, top, w, h, 4);
    c.clip();
    if (fx.kind === 'bid') {
      c.globalAlpha = base * 0.24 * fade;
      c.fillStyle = MOON;
    } else {
      c.globalAlpha = base * 0.5 * fade;
      c.fillStyle = DANGER;
    }
    c.fillRect(left, top, w, h);
    if (fx.kind === 'bid') {
      // Chalk wipe: a pale streak sweeping left to right as the bid is rewritten.
      c.globalAlpha = base * 0.3 * fade;
      c.fillStyle = CHALK;
      c.fillRect(left + w * p - 9, top + 4, 18, h - 8);
    }
    c.restore();
  }

  c.restore();
}

// -------------------------------------------------------------- dice layout

// Dice for a seat sit in a shallow arc between the cup and the table centre.
// Layouts depend only on integer seat coordinates and a count, so they are memoised.
const layoutCache = new Map();

function arcDicePositions(seatX, seatY, count) {
  const key = ((seatX + 1024) * 4096 + (seatY + 1024)) * 16 + count;
  let out = layoutCache.get(key);
  if (out) return out;
  out = [];
  if (count > 0) {
    let ux = TABLE.cx - seatX;
    let uy = TABLE.cy - seatY;
    const len = Math.hypot(ux, uy) || 1;
    ux /= len;
    uy /= len;
    const bx = seatX + ux * 62;
    const by = seatY + uy * 62;
    const tx = -uy;
    const ty = ux;
    const gap = 20;
    for (let i = 0; i < count; i++) {
      const off = (i - (count - 1) / 2) * gap;
      out.push({
        x: bx + tx * off + ux * Math.abs(off) * 0.16,
        y: by + ty * off + uy * Math.abs(off) * 0.16,
        rot: (i % 2 ? 1 : -1) * (0.05 + (i % 3) * 0.02),
      });
    }
  }
  layoutCache.set(key, out);
  return out;
}

function ownDicePositions(count) {
  const key = -1 - count;
  let out = layoutCache.get(key);
  if (out) return out;
  out = [];
  const gap = 37;
  const startX = 480 - ((count - 1) * gap) / 2;
  for (let i = 0; i < count; i++) out.push({ x: startX + i * gap, y: OWN_ROW_Y });
  layoutCache.set(key, out);
  return out;
}

// ------------------------------------------------------------- particles

function spawnBurst(list, x, y, colors, count, speed, kind) {
  for (let i = 0; i < count; i++) {
    const a = Math.random() * TAU;
    const v = speed * (0.35 + Math.random() * 0.85);
    list.push({
      x,
      y,
      vx: Math.cos(a) * v,
      vy: Math.sin(a) * v - speed * 0.35,
      life: 1,
      decay: 0.85 + Math.random() * 0.7,
      size: 1.6 + Math.random() * 2.6,
      color: colors[i % colors.length],
      kind: kind || 'dot',
      spin: Math.random() * TAU,
    });
  }
}

function updateParticles(list, dt) {
  for (let i = list.length - 1; i >= 0; i--) {
    const p = list[i];
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vy += 260 * dt;
    p.vx *= 1 - 1.4 * dt;
    p.life -= p.decay * dt;
    p.spin += dt * 7;
    if (p.life <= 0) list.splice(i, 1);
  }
}

function drawParticles(c, list) {
  const base = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    c.globalAlpha = base * clamp01(p.life);
    c.fillStyle = p.color;
    if (p.kind === 'coin') {
      c.save();
      c.translate(p.x, p.y);
      c.rotate(p.spin);
      c.fillRect(-p.size, -p.size * 0.62, p.size * 2, p.size * 1.24);
      c.strokeStyle = INK;
      c.lineWidth = 0.8;
      c.strokeRect(-p.size, -p.size * 0.62, p.size * 2, p.size * 1.24);
      c.restore();
    } else {
      c.beginPath();
      c.arc(p.x, p.y, p.size * (0.6 + p.life * 0.5), 0, TAU);
      c.fill();
    }
  }
  c.globalAlpha = base;
}

// ------------------------------------------------------- seat light effects

// Brass lantern glow pooled under the active seat, with a hard brass ring on the
// table round the cup so the turn reads even where the glow is faint.
function drawTurnGlow(c, p, now, G) {
  const pulse = 0.5 + 0.5 * Math.sin(now * 0.006);
  const base = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
  c.save();
  c.translate(p.x, p.y + 12);
  c.scale(1.6, 0.64);
  if (G) {
    c.globalAlpha = base * (0.34 + pulse * 0.22);
    c.fillStyle = G.turn;
  } else {
    c.globalAlpha = base * (0.16 + pulse * 0.1);
    c.fillStyle = BRASS;
  }
  c.fillRect(-58, -58, 116, 116);
  c.restore();
  const ringR = CUP_R * 1.5 + pulse * 2;
  c.globalAlpha = base * (0.55 + pulse * 0.35);
  ellipsePath(c, p.x, p.y + 15, ringR, ringR * 0.36);
  c.lineWidth = 4;
  c.strokeStyle = 'rgba(26,18,16,0.6)';
  c.stroke();
  c.lineWidth = 2;
  c.strokeStyle = BRASS;
  c.stroke();
  c.globalAlpha = base;
}

function drawDangerPulse(c, p, now, pulse, G) {
  const span = Math.max(1, pulse.until - pulse.start);
  const left = clamp01((pulse.until - now) / span);
  const amp = left * (0.45 + 0.35 * Math.abs(Math.sin(now * 0.02)));
  const base = typeof c.globalAlpha === 'number' ? c.globalAlpha : 1;
  c.save();
  c.translate(p.x, p.y + 12);
  c.scale(1.6, 0.64);
  if (G) {
    c.globalAlpha = base * 0.55 * amp;
    c.fillStyle = G.danger;
  } else {
    c.globalAlpha = base * 0.22 * amp;
    c.fillStyle = DANGER;
  }
  c.fillRect(-58, -58, 116, 116);
  c.restore();
}

// ----------------------------------------------------------- renderer

export function createRenderer(g) {
  const state = {
    pending: [],
    lastView: null,
    now: clockMs(),
    prevNow: clockMs(),
    cache: null,
    cacheTried: false,
    busyUntil: 0,
    liftAt: new Map(),
    highlights: [],
    revealInfo: null,
    revealActive: false,
    flights: [],
    particles: [],
    outAt: new Map(),
    pulses: new Map(),
    slateFx: null,
    tumble: null,
    shakeUntil: 0,
    lastDrawNow: NaN,
    lastDrawClock: 0,
    cacheScale: 0,
    glows: null,
    glowsTried: false,
    slateSprite: null,
    lit: new Map(),
    layoutKey: -1,
    positions: [],
    order: [],
  };
  // One reusable options object for the per-die draw calls (no per-die allocation).
  const dieOpts = { rot: 0, alpha: 1, ring: false, ringColor: BRASS, ringAlpha: 1, ringWild: false, wild: false };
  const cupOpts = { liftPx: 0, rot: 0, tip: 0, dim: false, shakeX: 0 };

  // The static backdrop is rasterised at the device scale the caller drew with,
  // and rebuilt when that scale changes, so it stays crisp at every window size.
  function buildCache(scale) {
    if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return null;
    try {
      const cv = document.createElement('canvas');
      if (!cv) return null;
      cv.width = Math.ceil(STAGE.w * scale);
      cv.height = Math.ceil(STAGE.h * scale);
      const c = cv.getContext ? cv.getContext('2d') : null;
      if (!c) return null;
      if (typeof c.setTransform === 'function') c.setTransform(scale, 0, 0, scale, 0, 0);
      else if (typeof c.scale === 'function') c.scale(scale, scale);
      drawWall(c);
      drawWindow(c);
      drawTable(c);
      drawProps(c);
      drawRoomLight(c);
      return cv;
    } catch (err) {
      return null;
    }
  }

  function deviceScale() {
    if (typeof g.getTransform !== 'function') return 2;
    const m = g.getTransform();
    const s = Math.hypot(m.a, m.b);
    // Quantise so tiny resize jitter does not trigger rebuilds.
    return Math.max(1, Math.min(4, Math.round(s * 4) / 4));
  }

  function ensureCache() {
    const scale = deviceScale();
    if (scale === state.cacheScale && (state.cache || state.cacheTried)) return;
    state.cacheScale = scale;
    state.cacheTried = true;
    state.cache = buildCache(scale);
    state.slateSprite = drawSlateSprite(scale);
  }

  function resetAll() {
    state.liftAt.clear();
    state.highlights = [];
    state.revealInfo = null;
    state.revealActive = false;
    state.busyUntil = 0;
    state.flights = [];
    state.particles = [];
    state.outAt.clear();
    state.pulses.clear();
    state.slateFx = null;
    state.tumble = null;
    state.shakeUntil = 0;
  }

  function startReveal(view, now, event) {
    if (!view || !Array.isArray(view.seats) || state.revealActive) return;
    const seats = view.seats;
    const order = [];
    for (let i = 0; i < seats.length; i++) {
      const s = seats[i];
      if (!s) continue;
      // Every seat that rolled this round still counts for the call, even if the
      // call just knocked its last die out and `out`/`count` are already updated.
      if (Array.isArray(s.dice) && s.dice.length > 0) order.push(i);
      else if (!s.out && num(s.count, 0) > 0) order.push(i);
    }
    state.revealActive = true;
    state.liftAt.clear();
    for (let k = 0; k < order.length; k++) state.liftAt.set(order[k], now + k * 120);

    const bid = view.bid || (view.reveal && view.reveal.bid) || (event ? { qty: event.qty, face: event.face } : null);
    const onesWild = !!(view.rules && view.rules.onesWild);
    const matches = [];
    if (bid && Number.isFinite(bid.face)) {
      for (let k = 0; k < order.length; k++) {
        const seat = order[k];
        const dice = seats[seat] && seats[seat].dice;
        if (!Array.isArray(dice)) continue;
        for (let d = 0; d < dice.length; d++) {
          const face = dice[d];
          const wild = onesWild && bid.face !== 1 && face === 1;
          if (face === bid.face || wild) matches.push({ seat, die: d, wild: wild });
        }
      }
    }
    const liftSpan = order.length ? (order.length - 1) * 120 + 220 : 0;
    const highlightStart = now + liftSpan + 120;
    const interval = Math.min(180, 1500 / Math.max(1, matches.length));
    state.highlights = matches.map((m, k) => ({
      seat: m.seat,
      die: m.die,
      wild: m.wild,
      t: highlightStart + k * interval,
    }));
    state.revealInfo = {
      qty: bid ? num(bid.qty, 0) : 0,
      face: bid && Number.isFinite(bid.face) ? bid.face : 0,
      start: now,
    };
    const last = state.highlights.length ? state.highlights[state.highlights.length - 1].t : highlightStart;
    const target = Math.max(now + 2600, last + 300);
    state.busyUntil = Math.max(state.busyUntil, Math.min(now + 3500, target));
  }

  function scheduleFlight(event, view, now) {
    const seats = view && Array.isArray(view.seats) ? view.seats : [];
    const n = seats.length;
    const self = view && Number.isInteger(view.you) && view.you >= 0 && view.you < n ? view.you : 0;
    const positions = n > 0 ? seatPositions(n, self) : [];
    const seat = Number.isInteger(event.seat) ? event.seat : -1;
    const from = positions[seat] || { x: TABLE.cx, y: TABLE.cy };
    const delay = state.flights.length * 90;
    // Let the matching dice finish lighting up before the lost die flies.
    const lastHighlight = state.highlights.length ? state.highlights[state.highlights.length - 1].t : 0;
    const startAt = Math.max(now + delay, lastHighlight + 160);
    const toX = WINDOW.x + 34 + Math.random() * (WINDOW.w - 68);
    const toY = WINDOW.y + WINDOW.h * 0.54 + Math.random() * WINDOW.h * 0.3;
    state.flights.push({
      start: startAt,
      dur: 760,
      seat: seat,
      fromX: from.x,
      fromY: from.y - 10,
      ctrlX: (from.x + toX) / 2 + (Math.random() - 0.5) * 70,
      ctrlY: Math.min(from.y, toY) - 105 - Math.random() * 45,
      toX: toX,
      toY: toY,
      splashed: false,
    });
    const land = startAt + 760;
    state.busyUntil = Math.max(state.busyUntil, Math.min(land + 60, now + 3600));
  }

  function burstWinner(event, view, now) {
    const seats = view && Array.isArray(view.seats) ? view.seats : [];
    const self = view && Number.isInteger(view.you) && view.you >= 0 && view.you < seats.length ? view.you : 0;
    const positions = seats.length > 0 ? seatPositions(seats.length, self) : [];
    const winner = Number.isInteger(event.winner) ? event.winner : view && Number.isInteger(view.winner) ? view.winner : -1;
    const p = positions[winner] || { x: TABLE.cx, y: TABLE.cy };
    spawnBurst(state.particles, p.x, p.y - 22, [BRASS, PARCHMENT, '#d9b86a'], 14, 150, 'coin');
    spawnBurst(state.particles, p.x, p.y - 22, [BRASS, PARCHMENT, SEAGLASS, '#ffe9a8'], 20, 190, 'dot');
    state.busyUntil = Math.max(state.busyUntil, now + 300);
  }

  function applyEvent(event, view, now) {
    if (!event) return;
    const kind = event.kind;
    if (kind === 'round') {
      state.liftAt.clear();
      state.highlights = [];
      state.revealInfo = null;
      state.revealActive = false;
      state.busyUntil = 0;
      state.flights = [];
      state.tumble = { start: now, bucket: -1, faces: null };
      state.shakeUntil = now + 280;
      state.slateFx = null;
    } else if (kind === 'bid') {
      state.slateFx = { kind: 'bid', flashStart: now, flashUntil: now + 430, shakeStart: now, shakeUntil: now };
    } else if (kind === 'call' || kind === 'exact') {
      state.slateFx = { kind: 'danger', flashStart: now, flashUntil: now + 620, shakeStart: now, shakeUntil: now + 380 };
    } else if (kind === 'lift') {
      if (view && view.reveal && view.reveal.kind === 'timeout') return;
      startReveal(view, now, event);
    } else if (kind === 'lose') {
      scheduleFlight(event, view, now);
    } else if (kind === 'out') {
      if (Number.isInteger(event.seat)) state.outAt.set(event.seat, now);
    } else if (kind === 'timeout') {
      if (Number.isInteger(event.seat)) state.pulses.set(event.seat, { start: now, until: now + 1100 });
    } else if (kind === 'over') {
      burstWinner(event, view, now);
    } else if (kind === 'table') {
      resetAll();
    }
  }

  function flushPending(now) {
    if (state.pending.length === 0) return;
    const list = state.pending;
    state.pending = [];
    for (let i = 0; i < list.length; i++) applyEvent(list[i].event, list[i].view, now);
  }

  function syncReveal(view, now) {
    if (!view) return;
    const exposing = view.phase === 'reveal' && view.reveal && view.reveal.kind !== 'timeout';
    if (exposing && !state.revealActive) startReveal(view, now, null);
    if (!exposing && state.revealActive && view.phase === 'bidding') {
      state.revealActive = false;
      state.liftAt.clear();
      state.highlights = [];
      state.revealInfo = null;
    }
  }

  function litMap(now) {
    const map = state.lit;
    map.clear();
    for (let i = 0; i < state.highlights.length; i++) {
      const h = state.highlights[i];
      if (now >= h.t) map.set(h.seat * 64 + h.die, h);
    }
    return map;
  }

  function drawSeatCup(view, seat, index, p, now) {
    const isOut = !!(seat && seat.out);
    let tip = isOut ? 1 : 0;
    if (isOut && state.outAt.has(index)) tip = clamp01((now - state.outAt.get(index)) / 450);
    let liftPx = 0;
    let rot = 0;
    const liftStart = state.liftAt.get(index);
    if (liftStart != null && !isOut) {
      const t = now - liftStart;
      if (t > 80) {
        const p2 = easeOutCubic((t - 80) / 160);
        liftPx = 48 * p2;
        rot = -0.22 * p2;
      } else if (t > 0) {
        liftPx = -6 * Math.sin((t / 80) * Math.PI);
      }
    }
    let shakeX = 0;
    if (now < state.shakeUntil) shakeX = Math.sin(now * 0.075 + index * 1.9) * 2.6;
    const o = cupOpts;
    o.liftPx = liftPx;
    o.rot = rot;
    o.tip = tip;
    o.dim = isOut;
    o.shakeX = shakeX;
    drawCup(g, p.x, p.y, CUP_R, o);
  }

  function drawSeatDice(view, seat, index, p, now, lit, wildOnes) {
    if (index === view.you) return;
    const dice = seat && seat.dice;
    if (!Array.isArray(dice) || dice.length === 0) return;
    let revealAlpha = 1;
    if (state.revealActive) {
      const liftStart = state.liftAt.get(index);
      if (liftStart != null) {
        if (now < liftStart) return;
        revealAlpha = clamp01((now - liftStart) / 160);
      }
    }
    const pos = arcDicePositions(p.x, p.y, dice.length);
    const o = dieOpts;
    for (let d = 0; d < dice.length; d++) {
      const h = lit.get(index * 64 + d);
      const dim = state.revealActive && !h;
      o.rot = pos[d].rot;
      o.alpha = (dim ? 0.42 : 1) * revealAlpha;
      o.ring = !!h;
      o.ringWild = !!(h && h.wild);
      o.ringColor = o.ringWild ? SEAGLASS : BRASS;
      o.ringAlpha = 0.65 + 0.35 * Math.sin(now * 0.012 + d);
      o.wild = wildOnes && dice[d] === 1;
      drawDie(g, pos[d].x, pos[d].y, DIE_OTHER, dice[d], o);
    }
  }

  function drawOwnDice(view, now, lit, wildOnes) {
    const self = view.you;
    if (!Number.isInteger(self) || self < 0 || self >= view.seats.length) return;
    const seat = view.seats[self];
    if (!seat || !Array.isArray(seat.dice) || seat.dice.length === 0) return;
    const positions = ownDicePositions(seat.dice.length);
    // Warm bed so the hero dice read as the brightest objects, with a hard brass lip.
    const base = typeof g.globalAlpha === 'number' ? g.globalAlpha : 1;
    const bedRx = Math.max(48, seat.dice.length * 23);
    g.globalAlpha = base * 0.12;
    g.fillStyle = BRASS;
    ellipsePath(g, 480, OWN_ROW_Y + 18, bedRx, 22);
    g.fill();
    g.globalAlpha = base * 0.22;
    g.strokeStyle = BRASS;
    g.lineWidth = 1.5;
    g.beginPath();
    g.ellipse(480, OWN_ROW_Y + 18, bedRx, 22, 0, Math.PI * 0.15, Math.PI * 0.85);
    g.stroke();
    g.globalAlpha = base;
    const o = dieOpts;
    for (let d = 0; d < seat.dice.length; d++) {
      let face = seat.dice[d];
      let bounce = 0;
      let rot = 0;
      let tumbling = false;
      if (state.tumble) {
        const tm = state.tumble;
        const age = now - tm.start;
        if (age >= 0 && age < 420) {
          const bucket = Math.floor(age / 72);
          if (bucket !== tm.bucket) {
            tm.bucket = bucket;
            tm.faces = [];
            for (let k = 0; k < seat.dice.length; k++) tm.faces.push(1 + Math.floor(Math.random() * 6));
          }
          if (tm.faces && Number.isFinite(tm.faces[d])) face = tm.faces[d];
          bounce = Math.abs(Math.sin(age * 0.028 + d * 1.7)) * 4.5;
          rot = Math.sin(age * 0.02 + d) * 0.08;
          tumbling = true;
        } else {
          state.tumble = null;
        }
      }
      const h = lit.get(self * 64 + d);
      const dim = state.revealActive && !h;
      o.rot = rot;
      o.alpha = dim ? 0.72 : 1;
      o.ring = !!h;
      o.ringWild = !!(h && h.wild);
      o.ringColor = o.ringWild ? SEAGLASS : BRASS;
      o.ringAlpha = 0.7 + 0.3 * Math.sin(now * 0.012 + d);
      // Settled ones carry the sea-glass identity while ones are wild.
      o.wild = wildOnes && !tumbling && face === 1;
      drawDie(g, positions[d].x, positions[d].y - bounce, DIE_OWN, face, o);
    }
  }

  function drawFlights(now) {
    for (let i = state.flights.length - 1; i >= 0; i--) {
      const f = state.flights[i];
      const t = (now - f.start) / f.dur;
      if (t < 0) continue;
      if (t >= 1) {
        if (!f.splashed) {
          f.splashed = true;
          spawnBurst(state.particles, f.toX, f.toY, ['#cfe7f2', SEAGLASS, MOON, '#7fb8d6'], 14, 95, 'dot');
        }
        state.flights.splice(i, 1);
        continue;
      }
      const u = 1 - t;
      const bx = u * u * f.fromX + 2 * u * t * f.ctrlX + t * t * f.toX;
      const by = u * u * f.fromY + 2 * u * t * f.ctrlY + t * t * f.toY;
      const face = 1 + Math.floor((t * 9 + i * 2) % 6);
      withAlpha(g, 0.16 * (1 - t), () => {
        g.strokeStyle = '#cfe7f2';
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(f.fromX, f.fromY);
        g.lineTo(bx, by);
        g.stroke();
      });
      drawDie(g, bx, by, 24 - t * 4, face, { rot: t * 9 + i, shadow: false });
    }
  }

  function draw(view, nowMs, hud) {
    const now = Number.isFinite(nowMs) ? nowMs : clockMs();
    const dt = Math.min(0.05, Math.max(0, (now - state.prevNow) / 1000));
    state.prevNow = now;
    state.now = now;
    state.lastDrawNow = now;
    state.lastDrawClock = clockMs();
    state.lastView = view || state.lastView;
    flushPending(now);

    ensureCache();
    if (state.cache) {
      g.drawImage(state.cache, 0, 0, STAGE.w, STAGE.h);
    } else {
      drawWall(g);
      drawWindow(g);
      drawTable(g);
      drawProps(g);
      drawRoomLight(g);
    }
    if (!state.glowsTried) {
      state.glowsTried = true;
      state.glows = makeGlows(g);
    }
    const G = state.glows;
    drawSea(g, now);
    drawLantern(g, now, G);
    drawMotes(g, now);
    drawCandleFlame(g, now, G);

    if (!view || !Array.isArray(view.seats)) {
      updateParticles(state.particles, dt);
      drawParticles(g, state.particles);
      return;
    }

    syncReveal(view, now);
    const seats = view.seats;
    const selfIndex = Number.isInteger(view.you) && view.you >= 0 && view.you < seats.length ? view.you : 0;
    const layoutKey = seats.length * 8 + selfIndex;
    if (layoutKey !== state.layoutKey) {
      // Seat geometry and back-to-front cup order only change with the table shape.
      state.layoutKey = layoutKey;
      state.positions = seats.length > 0 ? seatPositions(seats.length, selfIndex) : [];
      const pos = state.positions;
      state.order = seats.map((_, i) => i).sort((a, b) => pos[a].y - pos[b].y);
    }
    const positions = state.positions;
    const lit = litMap(now);
    const revealing = view.reveal && view.reveal.kind !== 'timeout' && (view.phase === 'reveal' || view.phase === 'over');
    let tally = 0;
    let wildTally = 0;
    if (revealing) {
      for (let i = 0; i < state.highlights.length; i++) {
        if (now >= state.highlights[i].t) {
          tally++;
          if (state.highlights[i].wild) wildTally++;
        }
      }
    }
    const reveal = view.reveal && view.reveal.kind !== 'timeout' ? view.reveal : null;
    const revealBid = reveal && reveal.bid ? reveal.bid : view.bid;
    const lastHighlight = state.highlights.length ? state.highlights[state.highlights.length - 1].t : 0;
    const onesWild = !!(view.rules && view.rules.onesWild);
    const info = {
      bid: view.bid || null,
      tally: tally,
      wildTally: wildTally,
      qty: revealBid ? num(revealBid.qty, 0) : 0,
      face: revealBid && Number.isFinite(revealBid.face) ? revealBid.face : 0,
      revealKind: reveal ? reveal.kind : 'call',
      revealCount: reveal && Number.isFinite(reveal.count) ? reveal.count : tally,
      tallyFinished: state.highlights.length === 0 || now >= lastHighlight,
      showTally: !!(revealing && state.revealInfo),
      onesWild: onesWild,
      ghost:
        hud && hud.ghost && Number.isFinite(hud.ghost.qty) && Number.isFinite(hud.ghost.face) && view.phase === 'bidding'
          ? hud.ghost
          : null,
    };
    drawSlate(g, info, now, state.slateFx, state.slateSprite);
    // A one is wild unless the tally being shown is for a bid on ones, where ones are plain matches.
    const wildOnes = onesWild && !(info.showTally && info.face === 1);

    // Seat glows under the cups.
    if (view.phase === 'bidding' && Number.isInteger(view.turn) && positions[view.turn]) {
      const turnSeat = seats[view.turn];
      if (turnSeat && !turnSeat.out && num(turnSeat.count, 0) > 0) drawTurnGlow(g, positions[view.turn], now, G);
    }
    state.pulses.forEach((pulse, seat) => {
      if (now < pulse.until && positions[seat]) drawDangerPulse(g, positions[seat], now, pulse, G);
    });

    // Cups sorted back-to-front; own dice drawn last on top.
    const order = state.order;
    for (let k = 0; k < order.length; k++) {
      const i = order[k];
      const seat = seats[i];
      if (!seat || !positions[i]) continue;
      drawSeatCup(view, seat, i, positions[i], now);
      drawSeatDice(view, seat, i, positions[i], now, lit, wildOnes);
    }
    drawOwnDice(view, now, lit, wildOnes);

    drawFlights(now);
    updateParticles(state.particles, dt);
    drawParticles(g, state.particles);
  }

  function revealBusy() {
    const real = clockMs();
    // draw() owns the animation clock; revealBusy() has no time argument, so
    // extrapolate from the last draw to stay correct for any nowMs epoch.
    const now = Number.isFinite(state.lastDrawNow)
      ? state.lastDrawNow + Math.max(0, real - state.lastDrawClock)
      : real;
    if (state.pending.length > 0) flushPending(now);
    const view = state.lastView;
    if (view && view.phase === 'reveal' && view.reveal && view.reveal.kind !== 'timeout' && !state.revealActive) {
      startReveal(view, now, null);
    }
    if (now < state.busyUntil) return true;
    for (let i = 0; i < state.flights.length; i++) {
      const f = state.flights[i];
      if (now < f.start + f.dur) return true;
    }
    return false;
  }

  function onEvent(event, view) {
    if (!event) return;
    if (view) state.lastView = view;
    state.pending.push({ event: event, view: view || state.lastView });
  }

  return { onEvent: onEvent, draw: draw, revealBusy: revealBusy };
}

