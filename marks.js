// Marks drawn over the picture: pen lines, arrows and a pointer.
// Every position is a fraction of the PICTURE (0..1 across, 0..1 down), never of the page, so a mark lands on the same
// spot of the picture on every screen, whatever its size or the bars around the picture.
//
// Messages (topic "mark"):
//   { t:'begin', id, tool:'pen'|'arrow', color, w, p:[x,y] }   start a mark
//   { t:'add',   id, p:[x,y,x,y,...] }                         pen: more points
//   { t:'set',   id, p:[x,y] }                                 arrow: move its head
//   { t:'undo',  id }                                          remove one mark
//   { t:'clear' }                                              remove all marks
//   { t:'ptr', x, y, color } / { t:'ptr', off:true }           pointer (sent unreliably, it is replaced 30 times a second)
// A mark belongs to whoever sent it.  Only the host may pass on marks of others ("by"), for people who join later.
// Everything that arrives is checked and clamped here: it comes from another computer.
export const COLORS = ['#FFD60A', '#35E0FF', '#7CFC8A', '#FFFFFF'];
export const HOST = 'host';
const MAX_MARKS = 300, MAX_POINTS = 6000, POINTER_MS = 1500;
const num = v => typeof v === 'number' && isFinite(v);
const unit = v => Math.min(1, Math.max(0, v));
const okId = v => typeof v === 'string' && /^[\w-]{1,24}$/.test(v);
const okColor = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
function points(p, max) {
  if (!Array.isArray(p) || p.length < 2 || p.length % 2 || p.length > max || !p.every(num)) return null;
  return p.map(unit);
}

export class MarkLayer {
  // canvas: lies exactly over the element that shows the picture.  pictureBox(): where the picture itself is inside
  // that element, in CSS pixels: { x, y, w, h }, or null while there is no picture.
  constructor(canvas, pictureBox) {
    this.canvas = canvas; this.box = pictureBox;
    this.marks = new Map();        // "sender:id" -> { by, id, tool, color, w, p: [x, y, ...] }
    this.pointers = new Map();     // sender -> { x, y, color, at }
    this.dirty = true;
    const loop = () => { if (this.dirty || this.pointers.size) this.draw(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    new ResizeObserver(() => { this.dirty = true; }).observe(canvas);
  }

  // Applies one message from `from` (an identity the media server vouches for).  Returns false when it was refused.
  apply(m, from) {
    if (!m || typeof m !== 'object' || typeof from !== 'string') return false;
    const by = (from === HOST && typeof m.by === 'string' && m.by.length <= 64) ? m.by : from;
    const key = by + ':' + m.id;
    switch (m.t) {
      case 'begin': {
        const p = points(m.p, 800);
        if (!okId(m.id) || !p || !['pen', 'arrow'].includes(m.tool) || !okColor(m.color) || !num(m.w)) return false;
        if (!this.marks.has(key) && this.marks.size >= MAX_MARKS) return false;
        this.marks.set(key, { by, id: m.id, tool: m.tool, color: m.color, w: Math.min(0.03, Math.max(0.001, m.w)),
          p: m.tool === 'arrow' ? [p[0], p[1], p[p.length - 2], p[p.length - 1]] : p });
        break;
      }
      case 'add': {
        const k = this.marks.get(key), p = points(m.p, 800);
        if (!k || k.tool !== 'pen' || !p || k.p.length + p.length > MAX_POINTS) return false;
        k.p.push(...p);
        break;
      }
      case 'set': {
        const k = this.marks.get(key), p = points(m.p, 2);
        if (!k || k.tool !== 'arrow' || !p) return false;
        k.p[2] = p[0]; k.p[3] = p[1];
        break;
      }
      case 'undo': if (!okId(m.id) || !this.marks.delete(key)) return false; break;
      case 'clear': this.marks.clear(); this.pointers.clear(); break;
      case 'ptr':
        if (m.off) this.pointers.delete(from);
        else if (num(m.x) && num(m.y)) this.pointers.set(from, { x: unit(m.x), y: unit(m.y), color: okColor(m.color) ? m.color : COLORS[0], at: performance.now() });
        else return false;
        break;
      default: return false;
    }
    this.dirty = true;
    return true;
  }

  // Forget everything one person drew (they are no longer the active consultant).
  dropPointer(from) { if (this.pointers.delete(from)) this.dirty = true; }

  // The messages that rebuild the present marks on another screen (sent by the host to someone who joined later).
  snapshot() {
    const out = [];
    for (const k of this.marks.values()) {
      out.push({ t: 'begin', by: k.by, id: k.id, tool: k.tool, color: k.color, w: k.w, p: k.p.slice(0, 400) });
      for (let i = 400; i < k.p.length; i += 400) out.push({ t: 'add', by: k.by, id: k.id, p: k.p.slice(i, i + 400) });
    }
    return out;
  }

  count() { return this.marks.size; }

  draw() {
    this.dirty = false;
    const c = this.canvas, dpr = window.devicePixelRatio || 1;
    const cw = Math.round(c.clientWidth * dpr), ch = Math.round(c.clientHeight * dpr);
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, cw, ch);
    const b = this.box();
    if (!b || b.w < 2 || b.h < 2) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.lineCap = 'round'; g.lineJoin = 'round';
    const X = x => b.x + x * b.w, Y = y => b.y + y * b.h;
    const path = k => {
      g.beginPath();
      g.moveTo(X(k.p[0]), Y(k.p[1]));
      if (k.p.length === 2) g.lineTo(X(k.p[0]) + 0.01, Y(k.p[1]));
      for (let i = 2; i < k.p.length; i += 2) g.lineTo(X(k.p[i]), Y(k.p[i + 1]));
      if (k.tool === 'arrow') {
        const x0 = X(k.p[0]), y0 = Y(k.p[1]), x1 = X(k.p[2]), y1 = Y(k.p[3]);
        const len = Math.hypot(x1 - x0, y1 - y0);
        if (len > 1) {
          const a = Math.atan2(y1 - y0, x1 - x0), h = Math.min(len * 0.5, Math.max(12, k.w * b.h * 5));
          g.moveTo(x1 - h * Math.cos(a - 0.45), y1 - h * Math.sin(a - 0.45));
          g.lineTo(x1, y1);
          g.lineTo(x1 - h * Math.cos(a + 0.45), y1 - h * Math.sin(a + 0.45));
        }
      }
    };
    for (const k of this.marks.values()) {
      const w = Math.max(1.5, k.w * b.h);
      path(k); g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = w + 3; g.stroke();     // dark edge: readable on any picture
      path(k); g.strokeStyle = k.color; g.lineWidth = w; g.stroke();
    }
    const now = performance.now();
    for (const [who, p] of this.pointers) {
      const age = now - p.at;
      if (age > POINTER_MS) { this.pointers.delete(who); continue; }
      const r = Math.max(8, b.h * 0.018), x = X(p.x), y = Y(p.y);
      g.globalAlpha = age < POINTER_MS - 400 ? 1 : (POINTER_MS - age) / 400;
      g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI); g.strokeStyle = 'rgba(0,0,0,0.6)'; g.lineWidth = 6; g.stroke();
      g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI); g.strokeStyle = p.color; g.lineWidth = 3; g.stroke();
      g.beginPath(); g.arc(x, y, 2.5, 0, 2 * Math.PI); g.fillStyle = p.color; g.fill();
      g.globalAlpha = 1;
    }
  }
}

// Where the picture is inside a <video> shown with object-fit: contain.
export function videoPictureBox(video) {
  const vw = video.videoWidth, vh = video.videoHeight, ew = video.clientWidth, eh = video.clientHeight;
  if (!vw || !vh || !ew || !eh) return null;
  const s = Math.min(ew / vw, eh / vh), w = vw * s, h = vh * s;
  return { x: (ew - w) / 2, y: (eh - h) / 2, w, h };
}
