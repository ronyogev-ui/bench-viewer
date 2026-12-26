// Consultant side of a session (prototype).  Opens from an invitation link whose fragment carries the server address
// and a time-limited token for one session (#u=...&t=...).  Everyone enters as a watcher.  When the other side makes
// this person the active consultant, the media server allows camera, microphone and marks, and the tools appear.
// The page talks to the media server only: it can be served from any web host, and works with touch.
import { connect, send, dec } from './sfu.js';
import { MarkLayer, videoPictureBox, COLORS, HOST } from './marks.js';

const P = new URLSearchParams(location.search);
const $ = id => document.getElementById(id);
// On the bench PC only (the page is served by the bench server there): what happens is written to that server's log,
// and ?test=... runs a test routine.  Anywhere else the page talks to the media server only.
const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const TEST = LOCAL ? P.get('test') : null;
const report = msg => { if (LOCAL) fetch('/api/log', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ page: 'consult' + (TEST ? '-' + TEST : ''), msg }) }).catch(() => {}); };
// what a person can do about a camera or microphone that did not open
const deviceErr = (e, what) => new Error(
  e && e.name === 'NotAllowedError' ? `The browser did not allow the ${what}. Allow it with the icon at the left of the address bar, then press the button again.`
  : e && e.name === 'NotFoundError' ? `No ${what} was found on this device.`
  : e && e.name === 'NotReadableError' ? `The ${what} could not be opened. Another program may be using it.`
  : `The ${what} could not be switched on: ${e && e.message || e}`);
const showErr = (e, where = 'err') => {
  const msg = `${e && e.name && e.name !== 'Error' ? e.name + ': ' : ''}${e && e.message || e}`;
  $(where).textContent = msg; console.error(e); report('error: ' + msg);
};

// ---------------------------------------------------------------- the invitation
// Taken out of the address at once (so it is not left in the address bar or the history) and kept for this tab only,
// which lets a reload rejoin.
function invitation() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get('t') && h.get('u')) {
    sessionStorage.setItem('invitation', JSON.stringify({ url: h.get('u'), token: h.get('t') }));
    history.replaceState(null, '', location.pathname + location.search);
  }
  try { return JSON.parse(sessionStorage.getItem('invitation')); } catch (e) { return null; }
}
function claims(token) {                           // for display only; the media server is what checks the token
  try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)))); }
  catch (e) { return {}; }
}

const S = { room: null, LK: null, me: null, active: false, tool: 'pen', color: COLORS[0], mine: [], orName: 'the other side' };
let layer = null;
const hooks = { onActive: null, onJoined: null };     // set by the test routines, on the bench PC only
const meta = p => { try { return JSON.parse(p.metadata || '{}'); } catch (e) { return {}; } };
const mayMark = p => p.identity === HOST || !!(p.permissions && p.permissions.canPublishData);

// ---------------------------------------------------------------- marking
const mark = (m, opt) => { layer.apply(m, S.me); send(S.room, 'mark', m, opt); };
const newId = () => Math.random().toString(36).slice(2, 10);
function setupDrawing() {
  const cv = $('marks'), v = $('v');
  const at = ev => {
    const r = cv.getBoundingClientRect(), b = videoPictureBox(v);
    if (!b) return null;
    return [(ev.clientX - r.left - b.x) / b.w, (ev.clientY - r.top - b.y) / b.h];
  };
  const inside = p => p && p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1;
  const clamp = p => [Math.min(1, Math.max(0, p[0])), Math.min(1, Math.max(0, p[1]))];
  let cur = null;          // the mark being drawn: { id, tool, pending: [], last: [x, y], timer }
  let ptrAt = 0;
  const flush = () => {
    if (!cur) return;
    if (cur.tool === 'pen' && cur.pending.length) { send(S.room, 'mark', { t: 'add', id: cur.id, p: cur.pending }); cur.pending = []; }
    if (cur.tool === 'arrow' && cur.moved) { send(S.room, 'mark', { t: 'set', id: cur.id, p: cur.last }); cur.moved = false; }
  };
  cv.addEventListener('pointerdown', ev => {
    if (!S.active || ev.button > 0) return;
    const p = at(ev);
    if (!inside(p)) return;
    ev.preventDefault();
    cv.setPointerCapture(ev.pointerId);
    if (S.tool === 'ptr') return mark({ t: 'ptr', x: p[0], y: p[1], color: S.color }, { reliable: false });
    cur = { id: newId(), tool: S.tool, pending: [], last: p, moved: false, timer: setInterval(flush, 40) };
    mark({ t: 'begin', id: cur.id, tool: S.tool, color: S.color, w: 0.005, p: S.tool === 'arrow' ? [...p, ...p] : p });
  });
  cv.addEventListener('pointermove', ev => {
    if (!S.active) return;
    if (S.tool === 'ptr') {
      // mouse: the pointer follows without pressing; touch: while the finger is down
      if (ev.pointerType !== 'mouse' && !ev.buttons && !ev.pressure) return;
      const p = at(ev), now = performance.now();
      if (!inside(p) || now - ptrAt < 33) return;
      ptrAt = now;
      return mark({ t: 'ptr', x: p[0], y: p[1], color: S.color }, { reliable: false });
    }
    if (!cur) return;
    for (const e of (ev.getCoalescedEvents ? ev.getCoalescedEvents() : [ev])) {
      const p = at(e);
      if (!p) continue;
      const q = clamp(p);
      if (Math.hypot(q[0] - cur.last[0], q[1] - cur.last[1]) < 0.002) continue;
      cur.last = q;
      if (cur.tool === 'pen') { layer.apply({ t: 'add', id: cur.id, p: q }, S.me); cur.pending.push(...q); }
      else { layer.apply({ t: 'set', id: cur.id, p: q }, S.me); cur.moved = true; }
    }
  });
  const end = ev => {
    if (S.tool === 'ptr' && S.active && ev.pointerType !== 'mouse') mark({ t: 'ptr', off: true }, { reliable: false });
    if (!cur) return;
    flush(); clearInterval(cur.timer);
    S.mine.push(cur.id); cur = null;
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('pointerleave', ev => { if (S.tool === 'ptr' && S.active) mark({ t: 'ptr', off: true }, { reliable: false }); });

  const tools = { pen: $('tPen'), arrow: $('tArrow'), ptr: $('tPtr') };
  for (const [name, b] of Object.entries(tools)) b.onclick = () => {
    S.tool = name;
    for (const [n, x] of Object.entries(tools)) x.classList.toggle('on', n === name);
  };
  for (const c of COLORS) {
    const b = document.createElement('button');
    b.className = 'swatch' + (c === S.color ? ' on' : ''); b.style.background = c; b.title = 'Colour'; b.setAttribute('aria-label', 'Colour ' + c);
    b.onclick = () => { S.color = c; for (const x of $('colors').children) x.classList.toggle('on', x === b); };
    $('colors').append(b);
  }
  $('undo').onclick = () => { const id = S.mine.pop(); if (id) mark({ t: 'undo', id }); };
  $('clear').onclick = () => { S.mine = []; mark({ t: 'clear' }); };
}

// ---------------------------------------------------------------- camera and microphone
async function setCam(on) {
  const lp = S.room.localParticipant;
  await lp.setCameraEnabled(on, { resolution: { width: 640, height: 360, frameRate: 24 }, facingMode: 'user' },
    { simulcast: false, videoEncoding: { maxBitrate: 600000, maxFramerate: 24 } });
  $('cam').textContent = on ? 'Camera on' : 'Camera off'; $('cam').classList.toggle('on', on);
  const pub = lp.getTrackPublication(S.LK.Track.Source.Camera);
  if (on && pub && pub.track) { pub.track.attach($('doc')); $('docEmpty').hidden = true; $('docWho').hidden = false; $('docWho').textContent = 'You'; }
  else { $('doc').srcObject = null; $('docEmpty').hidden = false; $('docWho').hidden = true; }
  report(`camera ${on ? 'on' : 'off'}`);
}
async function setMic(on) {
  await S.room.localParticipant.setMicrophoneEnabled(on);
  $('mic').textContent = on ? 'Microphone on' : 'Microphone off'; $('mic').classList.toggle('on', on);
  report(`microphone ${on ? 'on' : 'off'}`);
}

function roleChanged() {
  const lp = S.room.localParticipant, was = S.active;
  S.active = !!(lp.permissions && lp.permissions.canPublish && lp.permissions.canPublishData);
  const kind = meta(lp).kind;
  // a consultant always sees the tools; they work only while active.  An observer never gets them.
  $('tools').hidden = kind !== 'consultant';
  for (const b of $('tools').querySelectorAll('button')) b.disabled = !S.active;
  $('marks').classList.toggle('draw', S.active);
  if (S.active) $('err').textContent = '';
  $('status').innerHTML = '';
  const b = document.createElement('b');
  b.textContent = S.active ? 'You are the active consultant.' : kind === 'consultant' ? 'You are watching.' : 'You are watching as an observer.';
  $('status').append(b, S.active ? ' You can draw on the video, and switch on your camera and microphone.'
    : kind === 'consultant' ? ' Waiting for the other side to make you the active consultant. Then you can draw, and switch on your camera and microphone.' : '');
  if (was !== S.active) report(`role: ${S.active ? 'active' : 'watching'}`);
  if (was && !S.active) {
    // the media server has already stopped this person's camera and microphone; put the buttons back
    lp.setCameraEnabled(false).catch(() => {}); lp.setMicrophoneEnabled(false).catch(() => {});
    $('cam').textContent = 'Camera off'; $('cam').classList.remove('on');
    $('mic').textContent = 'Microphone off'; $('mic').classList.remove('on');
    $('doc').srcObject = null; $('docEmpty').hidden = false; $('docWho').hidden = true;
    S.mine = [];
  }
  if (!was && S.active && hooks.onActive) hooks.onActive();
}

// ---------------------------------------------------------------- session
async function run(inv) {
  $('start').hidden = true; $('live').hidden = false;
  layer = new MarkLayer($('marks'), () => videoPictureBox($('v')));
  const { LK, room } = await connect({ url: inv.url, token: inv.token, target: 'link' }, msg => report(`media server: ${msg}`));
  S.LK = LK; S.room = room; S.me = room.localParticipant.identity;
  $('me').textContent = room.localParticipant.name || '';
  const E = LK.RoomEvent;
  room.startAudio().catch(() => {});
  // keep a phone's screen on while watching (needs https; asked again when the page comes back to the front)
  const awake = () => { if (navigator.wakeLock && !document.hidden) navigator.wakeLock.request('screen').catch(() => {}); };
  awake(); document.addEventListener('visibilitychange', awake);
  setupDrawing();

  const onTrack = (track, pub, p) => {
    report(`receiving ${track.kind} from ${p.identity}`);
    if (track.kind === 'audio') { const a = track.attach(); a.dataset.who = p.identity; $('sounds').append(a); return; }
    if (p.identity === HOST) {
      track.attach($('v'));
      $('v').onresize = () => { $('badge').textContent = `Live · ${$('v').videoWidth}x${$('v').videoHeight}`; layer.dirty = true; report(`video ${$('v').videoWidth}x${$('v').videoHeight}`); };
    } else {
      track.attach($('doc'));
      $('docEmpty').hidden = true; $('docWho').hidden = false; $('docWho').textContent = p.name || 'Consultant';
    }
  };
  room.on(E.TrackSubscribed, onTrack);
  room.on(E.TrackUnsubscribed, (track, pub, p) => {
    track.detach().forEach(el => { if (el !== $('v') && el !== $('doc')) el.remove(); });
    if (track.kind !== 'video') return;
    if (p.identity === HOST) $('badge').textContent = 'Waiting for the video';
    else { $('docEmpty').hidden = false; $('docWho').hidden = true; }
  });
  room.on(E.DataReceived, (payload, p, kind, topic) => {
    if (topic !== 'mark' || !p || !mayMark(p)) return;
    let m; try { m = JSON.parse(dec(payload)); } catch (e) { return; }
    const ok = layer.apply(m, p.identity);
    if (m.t === 'clear') S.mine = [];
    if (m.t !== 'ptr' && m.t !== 'add' && m.t !== 'set') report(`mark from ${p.identity}: ${m.t}${ok ? '' : ' (refused)'}, ${layer.count()} on screen`);
  });
  room.on(E.ParticipantPermissionsChanged, (prev, p) => { if (p === room.localParticipant) roleChanged(); else if (!mayMark(p)) layer.dropPointer(p.identity); });
  room.on(E.ParticipantMetadataChanged, (prev, p) => { if (p === room.localParticipant) roleChanged(); });
  room.on(E.ParticipantDisconnected, p => layer.dropPointer(p.identity));
  room.on(E.Disconnected, reason => {
    const R = LK.DisconnectReason || {};
    const text = reason === R.ROOM_DELETED ? 'The session has ended.' : reason === R.PARTICIPANT_REMOVED ? 'You have been removed from the session.'
      : reason === R.DUPLICATE_IDENTITY ? 'This invitation was opened somewhere else.' : 'The connection to the session was lost.';
    if (reason === R.ROOM_DELETED || reason === R.PARTICIPANT_REMOVED) sessionStorage.removeItem('invitation');
    $('live').hidden = true; $('start').hidden = false; $('join').hidden = true;
    $('hello').textContent = 'Live session'; $('intro').textContent = text;
    report(`disconnected: ${text}`);
  });
  for (const p of room.remoteParticipants.values())
    for (const pub of p.trackPublications.values()) if (pub.track) onTrack(pub.track, pub, p);
  roleChanged();

  $('cam').onclick = () => { $('err').textContent = ''; setCam(!room.localParticipant.isCameraEnabled).catch(e => { report(`camera: ${e && e.name} ${e && e.message}`); showErr(deviceErr(e, 'camera')); }); };
  $('mic').onclick = () => { $('err').textContent = ''; setMic(!room.localParticipant.isMicrophoneEnabled).catch(e => { report(`microphone: ${e && e.name} ${e && e.message}`); showErr(deviceErr(e, 'microphone')); }); };

  setInterval(async () => {
    try {
      const rows = [['People in the session', String(room.remoteParticipants.size + 1)], ['Marks on screen', String(layer.count())]];
      const vt = $('v').srcObject && $('v').srcObject.getVideoTracks()[0];
      if (vt) { const st = vt.getSettings(); rows.unshift(['Video', `${$('v').videoWidth}x${$('v').videoHeight}${st.frameRate ? ' @ ' + Math.round(st.frameRate) + ' fps' : ''}`]); }
      const t = $('stats'); t.textContent = '';
      for (const [k, v] of rows) { const tr = t.insertRow(); tr.insertCell().textContent = k; tr.insertCell().textContent = v; }
    } catch (e) { /* a convenience */ }
  }, 2000);

  if (hooks.onJoined) hooks.onJoined();
}

// ---------------------------------------------------------------- start
(() => {
  const inv = invitation();
  if (!inv) { $('intro').textContent = 'This page opens from an invitation link. Ask the person who invited you for a new link.'; return; }
  const c = claims(inv.token);
  if (c.name) $('hello').textContent = `Welcome, ${c.name}`;
  if (c.exp && c.exp * 1000 < Date.now()) { $('intro').textContent = 'This invitation has expired. Ask for a new link.'; return; }
  $('intro').textContent = 'You have been invited to a live session. Joining plays its sound; your camera and microphone stay off until you switch them on.';
  const go = async () => {
    try {
      // test routines live in a file of their own, which is not part of a published copy of this page
      if (TEST) await import('./consult_test.js').then(m => m.install({ TEST, S, hooks, mark, send, setCam, setMic, report, newId, COLORS })).catch(() => {});
      await run(inv);
    } catch (e) { $('live').hidden = true; $('start').hidden = false; showErr(e, 'err0'); }
  };
  if (TEST && P.get('auto')) return go();
  $('join').hidden = false;
  $('join').onclick = () => { $('join').disabled = true; go().finally(() => { $('join').disabled = false; }); };
})();
