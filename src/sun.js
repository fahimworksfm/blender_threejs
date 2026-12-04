// Low-precision solar position (good to a fraction of a degree), so the sky over
// the lot matches the real sky in Queens right now.
const RAD = Math.PI / 180;

export function sunPosition(date, lat, lon) {
  const d = (date.getTime() - 946728000000) / 86400000; // days since J2000.0
  const g = (357.529 + 0.98560028 * d) * RAD;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const e = (23.439 - 0.00000036 * d) * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const H = (gmst * 15 + lon) * RAD - ra;
  const phi = lat * RAD;
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H), Math.tan(dec) * Math.cos(phi) - Math.sin(phi) * Math.cos(H));
  return { alt, az }; // radians; az measured from north, clockwise (east = +90°)
}

/** 0 = full day, 1 = full night (civil twilight blended in between). */
export function nightFactor(alt) {
  const deg = alt / RAD;
  return Math.min(1, Math.max(0, (2 - deg) / 10));
}
