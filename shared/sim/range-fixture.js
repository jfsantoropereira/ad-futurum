// Elevation in centimetres along a 16 m course. Between marks the
// elevation rises linearly. The lanes stay apart so their slopes are independent.
export const rangeLanes = [
  { z: 0, centimetres: [0, 0, 0, 0, 0] },
  { z: 64, centimetres: [0, 40, 80, 120, 160] },
  { z: 128, centimetres: [0, 80, 160, 240, 320] },
  { z: 192, centimetres: [0, -48, -96, -144, -192] },
  { z: 256, centimetres: [0, 140, 280, 420, 560] },
];

export function rangeHeight(x, z) {
  const lane = rangeLanes[Math.max(0, Math.min(rangeLanes.length - 1, Math.round(z / 64)))];
  const section = Math.max(0, Math.min(3, Math.floor(x / 4)));
  const from = lane.centimetres[section], to = lane.centimetres[section + 1];
  return (from + (to - from) * (x / 4 - section)) / 100;
}
