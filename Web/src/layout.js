// Shared stage geometry for Bluff Harbour. Owned by the lead; read by src/render.js and client.js.
// All coordinates are logical stage pixels on the fixed 960x540 stage.
export const STAGE = { w: 960, h: 540 };
export const TABLE = { cx: 480, cy: 262, rx: 330, ry: 168 };
// Centre slate showing the standing bid.
export const SLATE = { x: 480, y: 250, w: 150, h: 78 };

// Seat positions round the table ellipse, the viewer's seat always at the bottom centre,
// the rest clockwise (to the viewer's left first, as players pass turn clockwise).
// Returns an array indexed by seat index: { x, y, angle } where (x, y) is the cup centre
// and angle (radians) points from the table centre towards the seat.
export function seatPositions(seatCount, selfIndex = 0) {
  const out = new Array(seatCount);
  const self = selfIndex >= 0 ? selfIndex : 0;
  for (let i = 0; i < seatCount; i++) {
    const k = (i - self + seatCount) % seatCount;
    const angle = Math.PI / 2 + (k * 2 * Math.PI) / seatCount; // pi/2 = straight down (screen y grows downward)
    out[i] = {
      x: Math.round(TABLE.cx + Math.cos(angle) * TABLE.rx * 0.86),
      y: Math.round(TABLE.cy + Math.sin(angle) * TABLE.ry * 0.86),
      angle,
    };
  }
  return out;
}
