import { decodeProfile } from './framecode.js';

// Reads the frame code from the frame a <video> is showing.
// WebGL path: the frame is copied GPU to GPU into a texture, three rows of the strip are rendered into 480x1 and only those
// 480 pixels are read back. The first version drew the video into a CPU canvas, which made the browser read the whole
// 1080p frame back from the GPU (measured 21 to 30 ms per frame, enough to slow the sender and the viewer down).
const VS = 'attribute vec2 p; varying float u; void main(){ u=(p.x+1.0)*0.5; gl_Position=vec4(p,0.0,1.0); }';
const FS = 'precision mediump float; varying float u; uniform sampler2D t; uniform vec3 rows; void main(){' +
  ' vec3 c=(texture2D(t,vec2(u,rows.x)).rgb+texture2D(t,vec2(u,rows.y)).rgb+texture2D(t,vec2(u,rows.z)).rgb)/3.0;' +
  ' gl_FragColor=vec4(c,1.0); }';

function makeGl(W) {
  const opts = { antialias: false, depth: false, stencil: false, alpha: false, preserveDrawingBuffer: false };
  let gl = null;
  if (typeof OffscreenCanvas !== 'undefined') { try { gl = new OffscreenCanvas(W, 1).getContext('webgl', opts); } catch (e) { gl = null; } }
  if (!gl) gl = Object.assign(document.createElement('canvas'), { width: W, height: 1 }).getContext('webgl', opts);
  if (!gl) return null;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const pr = gl.createProgram();
  gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(pr);
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) return null;
  gl.useProgram(pr);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(pr, 'p');
  gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.viewport(0, 0, W, 1);
  return { gl, rows: gl.getUniformLocation(pr, 'rows') };
}

export class CodeReader {
  constructor() {
    this.W = 480;
    this.prof = new Float32Array(this.W);
    this.px = new Uint8Array(this.W * 4);
    this.g = makeGl(this.W);
    this.kind = this.g ? 'webgl' : 'canvas2d';
    if (!this.g) {
      this.cv = Object.assign(document.createElement('canvas'), { width: this.W, height: 1 });
      this.ctx = this.cv.getContext('2d', { willReadFrequently: false });
    }
  }
  read(video) {
    // a <video> element, or a decoded frame taken straight from the track (VideoFrame)
    const raw = typeof VideoFrame !== 'undefined' && video instanceof VideoFrame;
    const vw = raw ? video.displayWidth : video.videoWidth, vh = raw ? video.displayHeight : video.videoHeight;
    if (!vw || !vh || (!raw && video.readyState < 2)) return null;
    const s = Math.max(2, Math.round(24 * vh / 1080));      // strip height in this picture
    let d;
    if (this.g) {
      const { gl, rows } = this.g;
      try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video); } catch (e) { return null; }
      gl.uniform3f(rows, (s * 0.35) / vh, (s * 0.5) / vh, (s * 0.65) / vh);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, this.W, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.px);
      d = this.px;
    } else {
      const y0 = Math.floor(s * 0.25), n = Math.max(1, Math.floor(s * 0.5));
      this.ctx.drawImage(video, 0, y0, vw, n, 0, 0, this.W, 1);
      d = this.ctx.getImageData(0, 0, this.W, 1).data;
    }
    for (let i = 0; i < this.W; i++) { const k = i * 4; this.prof[i] = (d[k] + 2 * d[k + 1] + d[k + 2]) / 4; }
    return decodeProfile(this.prof);
  }
}

export function summarize(values) {
  const n = values.length;
  if (!n) return { n: 0 };
  const a = Float64Array.from(values).sort();
  const q = p => { const x = (n - 1) * p, i = Math.floor(x), f = x - i; return i + 1 < n ? a[i] * (1 - f) + a[i + 1] * f : a[i]; };
  let sum = 0; for (const v of a) sum += v;
  const mean = sum / n;
  let ss = 0; for (const v of a) ss += (v - mean) * (v - mean);
  return { n, mean, median: q(0.5), p95: q(0.95), p99: q(0.99), min: a[0], max: a[n - 1], std: Math.sqrt(ss / Math.max(1, n - 1)) };
}

// Sparse histogram, 1 ms bins: { "37": 12, ... }
export function histogram(values) {
  const h = {};
  for (const v of values) { const k = Math.round(v); h[k] = (h[k] || 0) + 1; }
  return h;
}

export const fmt = (v, d = 1) => (typeof v === 'number' && isFinite(v)) ? v.toFixed(d) : '-';
