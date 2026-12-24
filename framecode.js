// Frame code: a 32-bit frame number as 48 black / white cells across the full picture width.
// Same layout as the reference Python implementation, so a pattern generator and this bench are interchangeable:
//   cells 0..3 START 1010 | 4..35 DATA (MSB first) | 36..43 CRC-8 (poly 0x07) | 44..47 STOP 0101
export const NCELLS = 48;
export const MIN_CONTRAST = 40;
const START = [1, 0, 1, 0];
const STOP = [0, 1, 0, 1];

export function stripH(h) {
  return Math.max(16, Math.floor(Math.round(24 * h / 1080) / 2) * 2);
}

export function crc8(bytes) {
  let c = 0;
  for (const b of bytes) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c & 0x80) ? ((c << 1) ^ 0x07) & 0xFF : (c << 1) & 0xFF;
  }
  return c;
}

function bytesOf(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

export function cells(n) {
  n >>>= 0;
  const bits = [...START];
  for (let i = 0; i < 32; i++) bits.push((n >>> (31 - i)) & 1);
  const c = crc8(bytesOf(n));
  for (let i = 0; i < 8; i++) bits.push((c >>> (7 - i)) & 1);
  bits.push(...STOP);
  return bits;
}

export function drawStrip(ctx, w, y, sh, n) {
  const b = cells(n);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, y, w, sh);
  ctx.fillStyle = '#fff';
  for (let i = 0; i < NCELLS; i++) {
    if (!b[i]) continue;
    const x0 = Math.floor(i * w / NCELLS), x1 = Math.floor((i + 1) * w / NCELLS);
    ctx.fillRect(x0, y, x1 - x0, sh);
  }
}

// prof: luma profile across the strip (8-bit scale, any length). Returns the frame number, or null (never a wrong number:
// START, STOP and the CRC must all match).
export function decodeProfile(prof) {
  const L = prof.length, cw = L / NCELLS;
  const m = new Float64Array(NCELLS);
  for (const off of [0, 0.15, -0.15, 0.3, -0.3]) {
    for (let i = 0; i < NCELLS; i++) {
      const c = (i + 0.5) * cw + off * cw;
      let a = Math.round(c - cw * 0.25);
      let b = Math.max(a + 1, Math.round(c + cw * 0.25));
      a = Math.max(0, a); b = Math.min(L, b);
      if (b > a) { let s = 0; for (let k = a; k < b; k++) s += prof[k]; m[i] = s / (b - a); }
      else m[i] = prof[Math.min(Math.max(a, 0), L - 1)];
    }
    const wref = (m[0] + m[2] + m[45] + m[47]) / 4;
    const bref = (m[1] + m[3] + m[44] + m[46]) / 4;
    if (wref - bref < MIN_CONTRAST) continue;
    const thr = (wref + bref) / 2;
    const bit = i => (m[i] > thr ? 1 : 0);
    let ok = true;
    for (let i = 0; i < 4; i++) if (bit(i) !== START[i] || bit(44 + i) !== STOP[i]) ok = false;
    if (!ok) continue;
    let n = 0;
    for (let i = 4; i < 36; i++) n = n * 2 + bit(i);
    let c = 0;
    for (let i = 36; i < 44; i++) c = c * 2 + bit(i);
    if (c !== crc8(bytesOf(n))) continue;
    return n;
  }
  return null;
}
