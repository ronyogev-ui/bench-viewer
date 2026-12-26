// Viewer: shows the stream, reads the frame code of every displayed frame, and reports
//   latency = expected display time of the frame - time that frame number entered the sender
// with the two clocks aligned by a ping over the same peer connection (error bar = half the best round trip).
//
// URL: viewer.html?jb=default,0,200&dur=20&settle=6&label=laptop-chrome
//   jb     list of jitter-buffer targets in ms to run one after the other ("default" = leave the browser alone)
//   dur    seconds measured per setting        settle  seconds ignored after each change
import { CodeReader, summarize, histogram, fmt } from './meter.js';
import { join } from './signal.js';
import { makeReport, hookErrors, deviceGuess } from './diag.js';
import { credentials, connect, send, dec, linkCredentials } from './sfu.js';

const P = new URLSearchParams(location.search);
const SEQ = (P.get('jb') || 'default').split(',').map(s => s.trim()).filter(Boolean);
const DUR = +(P.get('dur') || 20), SETTLE = +(P.get('settle') || 6);
// through a media server: sfu=dev|cloud on the bench PC, or a link that carries its own credentials (#u=...&t=...)
const LINK = linkCredentials();
const SFU = P.get('sfu') || (LINK ? 'link' : null);
const LABEL = P.get('label') || (LINK && LINK.label) || deviceGuess();
const STUN = P.get('stun');

const $ = id => document.getElementById(id);
const video = $('v');
// Progress and problems: on the page itself, and to the bench PC (directly, or through the media server once connected).
const steps = [], pendingLogs = [];
let room = null, sfuInfo = null, jbBefore = null, jbTouched = false, streamEvents = [];
const toPc = SFU ? (msg => { if (room) send(room, 'log', { msg: String(msg).slice(0, 480) }); else pendingLogs.push(msg); }) : makeReport('viewer');
const report = msg => {
  steps.push(`${new Date().toTimeString().slice(0, 8)} ${msg}`); if (steps.length > 6) steps.shift();
  const el = $('steps'); if (el) el.textContent = steps.join('\n');
  toPc(msg);
};
if (SFU) hookErrors(report);
const showErr = e => {
  const msg = `${e && e.name || ''} ${e && e.message || e}`.trim();
  $('err').textContent = msg; console.error(e); report(msg);
};
const posted = [];                     // one line per finished run, shown on the page
const meta = { expectedDisplayTime: false, receiveTime: false, captureTime: false, presentedFrames: false };
let hiddenMs = 0, hiddenAt = null, hiddenInRun = false, conn = { ice: '-', state: '-' };
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = performance.now(); hiddenInRun = true; report('page hidden (screen off or another app)'); }
  else if (hiddenAt != null) { hiddenMs += performance.now() - hiddenAt; hiddenAt = null; }
});

let pc = null, receiver = null, senderId = null, pendingCand = [];
const map = new Map();                 // frame number -> sender time (sender clock, ms)
let senderStats = null;
// What the sender really sent while a run was measured: a result only counts if this never dropped.
let sentInRun = null;
function noteSender(s) {
  senderStats = s;
  if (phase.state !== 'measure' || !sentInRun || s.height == null) return;
  sentInRun.samples++;
  sentInRun.minHeight = Math.min(sentInRun.minHeight, s.height);
  if (s.fps != null) sentInRun.minFps = Math.min(sentInRun.minFps, s.fps);
  if (s.limit && s.limit !== 'none') sentInRun.limitedSeconds++;
}
const clock = { samples: [], best: null };
let obs = [];                          // displayed frames waiting for their sender time
let lastN = null;
const counts = { frames: 0, undecodable: 0, repeats: 0, unmapped: 0, late: 0, mismatch: 0,
  skipped: 0,        // frame numbers that no callback ever saw: decoded but not shown (or shown and missed by the page)
  longGaps: 0 };     // display times more than 1.5 refresh periods apart: a frame stayed on screen twice as long
let seenN = null, lastD = null, presented = null, rafCount = 0, rafT = 0;
const TAP = P.get('tap');              // tap=1: also take every decoded frame straight from the track (no video element)
const tap = new Map();                 // frame number -> { t: frame in hand, raf: start of the next screen update }
let tapWait = [], tapReader = null, tapInfo = null;
(function rafLoop(ts) {
  rafCount++; rafT = ts;
  if (tapWait.length) { for (const x of tapWait) x.raf = ts; tapWait = []; }
  requestAnimationFrame(rafLoop);
})(0);
const LATE_MS = 10;
const live = [];                       // { t, lat } of the last 5 s
const readCost = { sum: 0, n: 0 };
let refreshHz = null;
const phase = { idx: -1, state: 'wait', t0: 0, jb: null, knob: null, lat: [], latRecv: [], est: [], s0: null,
  lead: [], hold: [], tapInHand: [], tapToShown: [], tapToUpdate: [], c0: null, p0: null, raf0: 0 };
let lastSnap = null;

// ---------------------------------------------------------------- frames
function onFrame(now, md) {
  const t0 = performance.now();
  if (!counts.frames) for (const k in meta) meta[k] = md[k] != null;
  const n = reader.read(video);
  readCost.sum += performance.now() - t0; readCost.n++;
  counts.frames++;
  if (md.presentedFrames != null) presented = md.presentedFrames;
  if (n !== null) {
    if (seenN !== null && n > seenN + 1 && n - seenN < 600) counts.skipped += n - seenN - 1;
    if (seenN === null || n > seenN) seenN = n;
  }
  const period = refreshPeriod();
  if (lastD != null && md.expectedDisplayTime - lastD > 1.5 * period) counts.longGaps++;
  lastD = md.expectedDisplayTime;
  // A callback that starts late may read a NEWER frame than the one its metadata describes, which would understate the
  // latency by a frame. Those are counted and left out.
  if (t0 - now > LATE_MS) counts.late++;
  else if (n === null) counts.undecodable++;
  else if (n === lastN) counts.repeats++;
  else {
    lastN = n;
    obs.push({ n, now, d: md.expectedDisplayTime, r: md.receiveTime, c: md.captureTime, p: md.processingDuration });
  }
  video.requestVideoFrameCallback(onFrame);
}
const reader = new CodeReader();
let refreshNow = null;                 // screen refresh rate over the last seconds (from animation frames)
function refreshPeriod() { return 1000 / (refreshNow || 60); }
setInterval((() => { let c0 = rafCount, t0 = performance.now(); return () => {
  const t = performance.now(); if (t - t0 > 900) { refreshNow = (rafCount - c0) * 1000 / (t - t0); c0 = rafCount; t0 = t; } }; })(), 1000);

// tap=1: decoded frames straight from the track, read in the page as soon as they exist. Compared per frame number with
// the video element: how long the element keeps a frame before its display time, and when a page that drew the frame
// itself could first put it into a screen update.
async function startTap(track) {
  if (typeof MediaStreamTrackProcessor === 'undefined') { tapInfo = 'not supported by this browser'; report('tap: not supported'); return; }
  tapReader = new CodeReader();
  const rd = new MediaStreamTrackProcessor({ track: track.clone() }).readable.getReader();
  tapInfo = 'running'; report('tap: reading decoded frames from the track');
  for (;;) {
    const { value: frame, done } = await rd.read();
    if (done) break;
    const t = performance.now();
    const n = tapReader.read(frame);
    frame.close();
    if (n === null) continue;
    const x = { t, raf: null };
    tap.set(n, x); tapWait.push(x);
    if (tap.size > 1500) { let k = tap.size - 1000; for (const key of tap.keys()) { if (k-- <= 0) break; tap.delete(key); } }
  }
}

function resolve() {
  if (!clock.best) return;
  const off = clock.best.off, nowT = performance.now(), keep = [];
  for (const o of obs) {
    const ts = map.get(o.n);
    if (ts === undefined) { if (nowT - o.now > 3000) counts.unmapped++; else keep.push(o); continue; }
    const src = ts + off;                               // sender time on this device's clock
    // received before it was drawn = the callback read a newer frame than its metadata describes: not a valid pair
    if (o.r != null && o.r - src < 0) { counts.mismatch++; continue; }
    const lat = o.d - src;
    live.push({ t: nowT, lat });
    if (phase.state === 'measure') {
      phase.lat.push(lat);
      if (o.r != null) phase.latRecv.push(o.r - src);
      if (o.c != null) phase.est.push(o.d - o.c);
      phase.lead.push(o.d - o.now);                     // display time ahead of the screen update that reported it
      if (o.r != null) phase.hold.push(o.d - o.r - (o.p != null ? o.p * 1000 : 0));   // decoded -> display, per frame
      const x = tap.get(o.n);
      if (x) {
        phase.tapInHand.push(x.t - src);                // frame enters the sender -> decoded frame in the page's hands
        phase.tapToShown.push(o.d - x.t);               // ... -> the video element's display time for that frame
        if (x.raf != null) phase.tapToUpdate.push(x.raf - x.t);   // ... -> start of the next screen update
      }
    }
  }
  obs = keep;
  while (live.length && nowT - live[0].t > 5000) live.shift();
  if (map.size > 3000) { let k = map.size - 2000; for (const key of map.keys()) { if (k-- <= 0) break; map.delete(key); } }
}

// ---------------------------------------------------------------- clock
function startClock(ch) {
  let sent = 0;
  const ping = () => {
    if (ch.readyState !== 'open') return;
    ch.send(JSON.stringify({ t0: performance.now() }));
    setTimeout(ping, ++sent < 20 ? 50 : 500);
  };
  ch.onopen = ping;
  if (ch.readyState === 'open') ping();
  ch.onmessage = e => {
    const t1 = performance.now(), m = JSON.parse(e.data);
    const rtt = t1 - m.t0;
    // wall: the same offset taken from the two pages' wall clocks. Only meaningful when sender and viewer run on one PC,
    // where it shows how far the ping estimate is off (a long or one-sided path cannot be seen from the round trip alone).
    clock.samples.push({ rtt, off: (m.t0 + t1) / 2 - m.ts, t: t1, wall: m.tw != null ? m.tw - m.ts - performance.timeOrigin : null });
    if (clock.samples.length > 120) clock.samples.shift();       // about the last minute, so drift is followed
    if (clock.samples.length >= 5) clock.best = clock.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  };
}

// ---------------------------------------------------------------- peer
function setupPc() {
  pc = new RTCPeerConnection({ iceServers: STUN ? [{ urls: STUN }] : [] });
  const p = pc;
  p.oniceconnectionstatechange = () => { conn.ice = p.iceConnectionState; report(`ice ${p.iceConnectionState}`); };
  p.onconnectionstatechange = () => { conn.state = p.connectionState; report(`connection ${p.connectionState}`); };
  pc.onicecandidate = e => { if (e.candidate && senderId) sig.send(senderId, { candidate: e.candidate }); };
  pc.ondatachannel = e => {
    if (e.channel.label === 'clock') startClock(e.channel);
    else if (e.channel.label === 'map') e.channel.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.m) for (const [n, t] of m.m) map.set(n, t);
      if (m.s) noteSender(m.s);
    };
  };
  pc.ontrack = e => {
    receiver = e.receiver;
    video.srcObject = e.streams[0] || new MediaStream([e.track]);
    report('track received');
    video.play().catch(e => {            // autoplay refused: one tap starts it
      report(`play refused: ${e && e.name}`);
      $('tap').hidden = false;
      $('tap').onclick = () => { $('tap').hidden = true; video.play().catch(showErr); };
    });
  };
}

function applyJb(v) {
  if (!receiver) return 'no receiver';
  const has = k => k in receiver;
  if (v === 'default') {
    if (jbTouched) {                    // only undo what this page set, so a library's own setting stays as found
      if (has('jitterBufferTarget')) receiver.jitterBufferTarget = null;
      else if (has('playoutDelayHint')) receiver.playoutDelayHint = null;
    }
    return 'browser default';
  }
  jbTouched = true;
  const ms = Number(v);
  if (has('jitterBufferTarget')) { receiver.jitterBufferTarget = ms; return 'jitterBufferTarget'; }
  if (has('playoutDelayHint')) { receiver.playoutDelayHint = ms / 1000; return 'playoutDelayHint'; }
  return 'not supported by this browser';
}

async function snap() {
  const st = await pc.getStats();
  let rtp = null, pair = null; const codecs = {}, cands = {};
  st.forEach(r => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') rtp = r;
    else if (r.type === 'codec') codecs[r.id] = r;
    else if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
    else if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
  });
  return { rtp, pair, codec: rtp && codecs[rtp.codecId], local: pair && cands[pair.localCandidateId], remote: pair && cands[pair.remoteCandidateId] };
}

function rxSummary(a, b) {
  const r0 = a && a.rtp, r1 = b && b.rtp;
  if (!r1) return {};
  const d = k => (r0 && r1[k] != null && r0[k] != null) ? r1[k] - r0[k] : null;
  const per = (num, den) => { const x = d(num), y = d(den); return (x != null && y) ? x / y * 1000 : null; };
  const dt = r0 ? (r1.timestamp - r0.timestamp) / 1000 : 0;
  return {
    codec: b.codec && b.codec.mimeType, width: r1.frameWidth, height: r1.frameHeight,
    fps: dt ? d('framesDecoded') / dt : r1.framesPerSecond,
    decoder: r1.decoderImplementation, hardware: r1.powerEfficientDecoder,
    decodeMs: per('totalDecodeTime', 'framesDecoded'),
    jitterBufferMs: per('jitterBufferDelay', 'jitterBufferEmittedCount'),
    jitterBufferTargetMs: per('jitterBufferTargetDelay', 'jitterBufferEmittedCount'),
    jitterBufferMinMs: per('jitterBufferMinimumDelay', 'jitterBufferEmittedCount'),
    processingMs: per('totalProcessingDelay', 'framesDecoded'),
    assemblyMs: per('totalAssemblyTime', 'framesAssembledFromMultiplePackets'),
    framesDecoded: d('framesDecoded'), framesDropped: d('framesDropped'), freezes: d('freezeCount'),
    packetsLost: d('packetsLost'), nack: d('nackCount'), pli: d('pliCount'), keyFrames: d('keyFramesDecoded'),
    kbps: dt ? d('bytesReceived') * 8 / dt / 1000 : null, jitterMs: r1.jitter != null ? r1.jitter * 1000 : null,
  };
}

function pathSummary(s) {
  if (!s || !s.pair) return {};
  return { rttMs: s.pair.currentRoundTripTime != null ? s.pair.currentRoundTripTime * 1000 : null,
    localType: s.local && s.local.candidateType, remoteType: s.remote && s.remote.candidateType,
    protocol: s.local && (s.local.relayProtocol || s.local.protocol),
    // the media server's end of the path (its address, not ours)
    server: s.remote && s.remote.address ? `${s.remote.address}:${s.remote.port}` : null };
}

async function post(s1) {
  const result = {
    label: LABEL, when: new Date().toISOString(), userAgent: navigator.userAgent,
    jbSetting: phase.jb, jbKnob: phase.knob, durationS: DUR, settleS: SETTLE,
    boundary: 'frame enters the sender -> expected display time in the browser (excludes capture card and panel)',
    lat: Object.assign(summarize(phase.lat), { hist: histogram(phase.lat) }),
    latReceive: summarize(phase.latRecv),              // frame enters the sender -> encoded frame received here
    browserEstimate: summarize(phase.est),             // the browser's own capture -> display estimate, when it gives one
    clock: clock.best ? { rttMs: clock.best.rtt, errMs: clock.best.rtt / 2, offsetMs: clock.best.off, samples: clock.samples.length,
      wallOffsetMs: clock.best.wall, pingMinusWallMs: clock.best.wall != null ? clock.best.off - clock.best.wall : null } : null,
    transport: SFU ? 'media server' : 'direct', sfu: sfuInfo, page: location.origin + location.pathname, jbBefore, streamEvents: streamEvents.slice(-20),
    rx: rxSummary(phase.s0, s1), path: pathSummary(s1), sender: senderStats, sentInRun, rxMinHeight: phase.rxMinH,
    counts: Object.assign({}, counts), refreshHz,
    // this run only (the counts above run from the page's start)
    run: (() => {
      const c = {}; for (const k in counts) c[k] = counts[k] - (phase.c0 ? phase.c0[k] : 0);
      const rx = rxSummary(phase.s0, s1), sec = (performance.now() - phase.t0) / 1000;
      const shown = presented != null && phase.p0 != null ? presented - phase.p0 : null;
      return Object.assign(c, { seconds: sec, decoded: rx.framesDecoded, presented: shown,
        notPresented: shown != null && rx.framesDecoded != null ? rx.framesDecoded - shown : null,
        refreshHz: (rafCount - phase.raf0) / sec });
    })(),
    hold: summarize(phase.hold),                       // decoded -> display time, per frame (needs processingDuration)
    lead: summarize(phase.lead),                       // display time ahead of the screen update that reported the frame
    tap: TAP ? { state: tapInfo, inHand: summarize(phase.tapInHand), toShown: summarize(phase.tapToShown),
      toUpdate: summarize(phase.tapToUpdate) } : null,
    room: P.get('room') || null,
    readCostMs: readCost.n ? readCost.sum / readCost.n : null, reader: reader.kind,
    hwStatsCapture: !!hwCapture,
    frameMetadata: Object.assign({}, meta),            // which per-frame fields this browser gives
    jbApplied: phase.knob !== 'not supported by this browser' && phase.knob !== 'no receiver',
    hiddenDuringRun: hiddenInRun, secureContext: isSecureContext,
    network: navigator.connection ? { type: navigator.connection.type, effectiveType: navigator.connection.effectiveType } : null,
    screen: { w: screen.width, h: screen.height, dpr: devicePixelRatio },
  };
  let saved = false;
  try {
    if (SFU) saved = await postViaRoom(result);
    else saved = (await fetch('/api/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(result) })).ok;
  } catch (e) { showErr(e); }
  posted.push(`jitter buffer ${phase.jb}: median ${fmt(result.lat.median, 1)} ms, p95 ${fmt(result.lat.p95, 1)} ms, ${result.lat.n} frames` +
    `${hiddenInRun ? ' · NOT VALID, the page was hidden' : ''}${saved ? '' : ' · NOT SAVED'}`);
}

// Media server mode: the result travels to the sender page as a data packet, which stores it on the bench PC and answers.
const savedWaiters = new Map();
let finished = false;
async function postViaRoom(result) {
  const rid = Math.random().toString(36).slice(2);
  let body = JSON.stringify({ rid, result });
  if (body.length > 13000) { result.lat.hist = undefined; result.streamEvents = undefined; body = JSON.stringify({ rid, result }); }
  const answer = new Promise(res => { savedWaiters.set(rid, res); setTimeout(() => res(false), 8000); });
  await send(room, 'result', body, { destinationIdentities: [senderId] });
  return answer;
}

function nextPhase() {
  phase.idx++;
  if (phase.idx >= SEQ.length) {
    phase.state = 'done'; document.title = 'DONE - latency bench viewer';
    // through a media server: leave the room, so a page left open stops taking video (the cloud plan counts the data)
    if (room) { const r = room; finished = true; setTimeout(() => r.disconnect().catch(() => {}), 1500); }
    return;
  }
  phase.jb = SEQ[phase.idx];
  phase.knob = applyJb(phase.jb);
  phase.state = 'settle'; phase.t0 = performance.now(); hiddenInRun = false;
}

async function tick() {
  try {
    resolve();
    const now = performance.now();
    if (phase.state === 'wait') { if (receiver && live.length > 30) nextPhase(); }
    else if (phase.state === 'settle') {
      if (now - phase.t0 >= SETTLE * 1000) {
        phase.s0 = await snap();
        phase.lat = []; phase.latRecv = []; phase.est = [];
        phase.lead = []; phase.hold = []; phase.tapInHand = []; phase.tapToShown = []; phase.tapToUpdate = [];
        phase.c0 = Object.assign({}, counts); phase.p0 = presented; phase.raf0 = rafCount;
        sentInRun = { samples: 0, minHeight: Infinity, minFps: Infinity, limitedSeconds: 0 }; phase.rxMinH = null;
        phase.state = 'measure'; phase.t0 = performance.now();
      }
    } else if (phase.state === 'measure') {
      if (now - phase.t0 >= DUR * 1000) {
        phase.state = 'posting';
        await post(await snap());
        nextPhase();
      }
    }
    if (pc && receiver && !finished) {
      lastSnap = { a: lastSnap ? lastSnap.b : null, b: await snap() };
      const h = rxSummary(lastSnap.a, lastSnap.b).height;
      if (phase.state === 'measure' && h) phase.rxMinH = phase.rxMinH == null ? h : Math.min(phase.rxMinH, h);
    }
    render();
  } catch (e) { showErr(e); }
  setTimeout(tick, 500);
}

function render() {
  const s = summarize(live.map(x => x.lat));
  $('med').textContent = fmt(s.median, 0);
  const rx = lastSnap ? rxSummary(lastSnap.a, lastSnap.b) : {};
  const p = lastSnap ? pathSummary(lastSnap.b) : {};
  const row = (k, v) => `<tr><td>${k}</td><td>${v}</td></tr>`;
  const step = phase.state === 'done' ? `FINISHED. Results are saved on the PC.${SFU ? ' Disconnected: this page takes no more video.' : ''}`
    : phase.state === 'wait' ? (SFU ? (room ? (receiver ? 'video arriving, reading frames' : 'connected to the media server, waiting for the sender') : 'connecting to the media server')
      : senderId ? `connecting to the sender (${conn.ice})` : 'waiting: no sender is running on the PC')
    : `${phase.state} · run ${phase.idx + 1} of ${SEQ.length} · jitter buffer ${phase.jb} (${phase.knob})`;
  $('t').innerHTML =
    row('Status', step) +
    row('p95 / min / max', `${fmt(s.p95, 0)} / ${fmt(s.min, 0)} / ${fmt(s.max, 0)} ms`) +
    row('Clock error bar', clock.best ? `± ${fmt(clock.best.rtt / 2, 2)} ms` : 'syncing') +
    row('Picture', `${rx.codec || '-'} ${rx.width || '?'}x${rx.height || '?'} @ ${fmt(rx.fps, 0)}`) +
    row('Decoder', `${rx.decoder || '-'}${rx.hardware ? ' (hardware)' : ''} · ${fmt(rx.decodeMs, 2)} ms`) +
    row('Jitter buffer', `${fmt(rx.jitterBufferMs)} ms`) +
    row('Path', `${p.localType || '-'} / ${p.remoteType || '-'} / ${p.protocol || '-'} · round trip ${fmt(p.rttMs, 1)} ms`) +
    row('Sender', senderStats ? `${senderStats.encoder || '-'} · encode ${fmt(senderStats.encodeMs, 2)} ms · ${fmt(senderStats.kbps, 0)} kbps` : '-') +
    row('Frames', `${counts.frames} shown · ${counts.undecodable} unread · ${counts.late} late · ${counts.unmapped} unmapped`) +
    row('Code read', `${reader.kind} · ${fmt(readCost.n ? readCost.sum / readCost.n : null, 2)} ms per frame`) +
    row('Screen refresh', refreshNow ? `${fmt(refreshNow, 0)} Hz` : '-') +
    row('Not shown / held twice', `${counts.skipped} frame numbers never seen · ${counts.longGaps} long gaps`) +
    row('This browser gives', `${Object.keys(meta).filter(k => meta[k]).join(', ') || 'no frame times yet'}`) +
    (posted.length ? row('Results', posted.join('<br>')) : '');
  $('lab').textContent = LABEL;
}

// ---------------------------------------------------------------- media server mode
async function startSfu() {
  const cred = await credentials(SFU, 'viewer', LABEL);
  const c = await connect(cred, msg => report(`media server: ${msg}`));
  const LK = c.LK;
  sfuInfo = c.info; senderId = cred.senderIdentity || 'sender'; room = c.room;
  for (const m of pendingLogs.splice(0)) send(room, 'log', { msg: String(m).slice(0, 480) });
  // the clock ping travels viewer -> media server -> sender and back, as lossy data packets
  const ch = { readyState: 'open', onmessage: null,
    send: s => send(room, 'ping', s, { reliable: false, destinationIdentities: [senderId] }) };
  room.on(LK.RoomEvent.DataReceived, (payload, participant, kind, topic) => {
    try {
      const text = dec(payload);
      if (topic === 'pong') { if (ch.onmessage) ch.onmessage({ data: text }); }
      else if (topic === 'map') { const m = JSON.parse(text); if (m.m) for (const [n, t] of m.m) map.set(n, t); if (m.s) noteSender(m.s); }
      else if (topic === 'saved') { const m = JSON.parse(text), w = savedWaiters.get(m.rid); if (w) { savedWaiters.delete(m.rid); w(!!m.ok); } }
    } catch (e) { report(`data packet: ${e.message}`); }
  });
  startClock(ch);
  const onTrack = track => {
    if (track.kind !== 'video') return;
    receiver = track.receiver;
    pc = { getStats: () => receiver.getStats(), close() {} };
    // what the library or browser had set before this page touches the jitter buffer
    jbBefore = { jitterBufferTarget: 'jitterBufferTarget' in receiver ? receiver.jitterBufferTarget : undefined,
      playoutDelayHint: 'playoutDelayHint' in receiver ? receiver.playoutDelayHint : undefined };
    video.srcObject = new MediaStream([track.mediaStreamTrack]);
    report('track received');
    if (TAP) startTap(track.mediaStreamTrack).catch(e => { tapInfo = String(e && e.message || e); report(`tap: ${tapInfo}`); });
    video.play().catch(e => {
      report(`play refused: ${e && e.name}`);
      $('tap').hidden = false;
      $('tap').onclick = () => { $('tap').hidden = true; video.play().catch(showErr); };
    });
  };
  room.on(LK.RoomEvent.TrackSubscribed, track => onTrack(track))
    .on(LK.RoomEvent.TrackUnsubscribed, () => report('track ended'))
    .on(LK.RoomEvent.TrackStreamStateChanged, (pub, state) => { streamEvents.push({ t: Math.round(performance.now()), state: String(state) }); report(`stream ${state}`); })
    .on(LK.RoomEvent.ConnectionQualityChanged, (q, p) => { if (p && p.isLocal) report(`connection quality ${q}`); });
  room.remoteParticipants.forEach(p => p.trackPublications.forEach(pub => { if (pub.track) onTrack(pub.track); }));
}

// ---------------------------------------------------------------- start
let sig = null, hwCapture = null;
(async () => {
  try {
    if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype))
      throw new Error('This browser has no requestVideoFrameCallback, so per-frame latency cannot be measured here.');
    let f = 0; const t0 = performance.now();
    const count = () => { f++; const dt = performance.now() - t0; if (dt < 1000) requestAnimationFrame(count); else refreshHz = f * 1000 / dt; };
    requestAnimationFrame(count);
    video.requestVideoFrameCallback(onFrame);
    // Chrome names the encoder / decoder in its stats only while the page is capturing. hwstats=1 holds an audio capture
    // open for that (never sent anywhere); the bench starts Chrome with a fake capture device, so no real microphone is used.
    if (P.get('hwstats') && navigator.mediaDevices)
      hwCapture = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null);
    report(`start: ${LABEL} · ${navigator.userAgent} · secure context ${isSecureContext} · runs ${SEQ.join(',')}`);
    if (SFU) { await startSfu(); tick(); return; }
    sig = await join('viewer', report);
    sig.on(async m => {
      if (m.type !== 'signal') return;
      const d = m.data;
      if (d.sdp) {
        senderId = m.from;
        if (pc) pc.close();
        setupPc();
        await pc.setRemoteDescription(d.sdp);
        await pc.setLocalDescription(await pc.createAnswer());
        sig.send(senderId, { sdp: pc.localDescription });
        for (const c of pendingCand) await pc.addIceCandidate(c);
        pendingCand = [];
      } else if (d.candidate) {
        if (pc && pc.remoteDescription) await pc.addIceCandidate(d.candidate); else pendingCand.push(d.candidate);
      }
    });
    tick();
  } catch (e) { showErr(e); }
})();
