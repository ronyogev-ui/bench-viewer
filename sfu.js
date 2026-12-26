// Media server transport for the bench pages (LiveKit, local test instance or cloud project).
// The pages keep measuring exactly as in the direct mode; only the way video and messages travel changes:
//   video     sender -> media server -> viewer
//   messages  data packets through the same server, by topic: ping / pong (lossy), map, log, result, saved (reliable)
const te = new TextEncoder(), td = new TextDecoder();
export const enc = s => te.encode(s);
export const dec = b => td.decode(b);

export async function loadLib() {
  if (window.LivekitClient) return window.LivekitClient;
  await new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'livekit-client.umd.js';
    s.onload = res; s.onerror = () => rej(new Error('cannot load the media server library'));
    document.head.appendChild(s);
  });
  return window.LivekitClient;
}

// A link carries the server address and a time-limited token in its fragment (#u=...&t=...), which is never sent to the
// web host. On the bench PC they come from the local bench server instead.
export function linkCredentials() {
  const h = new URLSearchParams(location.hash.slice(1));
  return h.get('t') ? { url: h.get('u'), token: h.get('t'), target: 'link', senderIdentity: 'sender', label: h.get('label') } : null;
}

export async function credentials(target, role, label) {
  const link = linkCredentials();
  if (link) return link;
  // room=...: a test room with its own settings (made by the bench server); without it, the usual room
  const room = new URLSearchParams(location.search).get('room');
  const r = await fetch(`/api/cloud/token?target=${encodeURIComponent(target)}&role=${role}&label=${encodeURIComponent(label || '')}` +
    (room ? `&room=${encodeURIComponent(room)}` : ''));
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `token request failed (${r.status})`);
  return j;
}

export async function connect(cred, say = () => {}) {
  const LK = await loadLib();
  // adaptive stream and dynacast would pause or shrink the stream to fit the page; the bench wants it untouched
  const room = new LK.Room({ adaptiveStream: false, dynacast: false, disconnectOnPageLeave: true });
  const E = LK.RoomEvent;
  room.on(E.Reconnecting, () => say('reconnecting'))
    .on(E.Reconnected, () => say('reconnected'))
    .on(E.Disconnected, reason => say(`disconnected (${reason})`))
    .on(E.ParticipantConnected, p => say(`joined: ${p.identity}`))
    .on(E.ParticipantDisconnected, p => say(`left: ${p.identity}`));
  // A media server on this PC needs no address discovery: without this line the browser would ask the public STUN
  // servers the server suggests, which is traffic leaving the PC in a test meant to stay on it.
  const here = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(cred.url).hostname);
  await room.connect(cred.url, cred.token, here ? { rtcConfig: { iceServers: [] } } : undefined);
  const info = { target: cred.target, host: new URL(cred.url).host,
    region: room.serverInfo && room.serverInfo.region || null, version: room.serverInfo && room.serverInfo.version || null,
    // identifiers the provider can look up: which of its machines answered, and this session's room ID
    nodeId: room.serverInfo && room.serverInfo.nodeId || null, roomName: room.name || null,
    roomSid: await Promise.race([room.getSid(), new Promise(r => setTimeout(() => r(null), 3000))]).catch(() => null) };
  say(`connected to ${info.host}${info.region ? ' (' + info.region + ')' : ''}`);
  return { LK, room, info };
}

export const send = (room, topic, obj, opt = {}) =>
  room.localParticipant.publishData(enc(typeof obj === 'string' ? obj : JSON.stringify(obj)), Object.assign({ reliable: true, topic }, opt)).catch(() => {});
