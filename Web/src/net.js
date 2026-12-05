// PeerJS adapter: gives room.js plain string channels over WebRTC data channels.
// PeerJS (vendor/peerjs, pinned) is loaded only when a lobby is created or joined; solo play never touches it.
// Signalling runs through the public PeerJS server; the room code, prefixed, is the host's peer id.
import { CODE_ALPHABET, CODE_LENGTH } from './room.js';

const PREFIX = 'bluff-harbour-v1-';
const OPEN_MS = 12000, CONNECT_MS = 15000;

// Lobbies need WebRTC and a real origin; a sandboxed frame (opaque origin, e.g. the Studio play page) has neither
// a usable origin nor outside connections, so the entry stays hidden there.
export function lobbySupported() {
  try {
    if (typeof RTCPeerConnection !== 'function') return false;
    if (self.origin === 'null' || location.origin === 'null') return false;
    if (!/^https?:$/.test(location.protocol)) return false;
    localStorage.getItem('probe');
    return true;
  } catch { return false; }
}

export function newRoomCode() {
  const b = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(b);
  return Array.from(b, x => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
}
// Inside the Android app the page URL is not shareable: the app names the public site through
// BluffHarbourHost.publicUrl(). Its answer is untrusted text: only an https URL counts, cut to origin + path
// ending in '/'. Anything else, or no such method, falls back to the current page (sub-path and index.html kept).
function appSiteBase() {
  const host = globalThis.BluffHarbourHost;
  if (typeof host?.publicUrl !== 'function') return null;
  try {
    const u = new URL(String(host.publicUrl()));
    if (u.protocol !== 'https:' || !u.hostname) return null;
    return u.origin + (u.pathname.endsWith('/') ? u.pathname : u.pathname + '/');
  } catch { return null; }
}
export function inviteLink(code) {
  const page = appSiteBase() || location.origin + location.pathname;
  return page + '?room=' + encodeURIComponent(code);
}

export class NetError extends Error {
  constructor(code, detail) { super(code + (detail ? ': ' + detail : '')); this.code = code; this.detail = detail || ''; }
}

let loading = null;
function loadPeerJS() {
  if (globalThis.peerjs?.Peer) return Promise.resolve(globalThis.peerjs.Peer);
  loading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('../vendor/peerjs/peerjs.min.js', import.meta.url).href;
    s.onload = () => (globalThis.peerjs?.Peer ? resolve(globalThis.peerjs.Peer) : reject(new NetError('library', 'PeerJS did not register')));
    s.onerror = () => { loading = null; s.remove(); reject(new NetError('library', 'could not load ' + s.src)); };
    document.head.append(s);
  });
  return loading;
}

const timeout = (ms, err) => new Promise((_, reject) => setTimeout(() => reject(err), ms));

// Waits for a Peer to register with the signalling server.
function opened(peer) {
  return Promise.race([
    new Promise((resolve, reject) => {
      peer.once('open', resolve);
      peer.once('error', e => reject(new NetError(e?.type === 'unavailable-id' ? 'taken' : 'signalling', e?.type || String(e))));
    }),
    timeout(OPEN_MS, new NetError('signalling', 'no answer from the signalling server')),
  ]);
}

// Wraps a PeerJS DataConnection as a room.js channel and wires its events to a receiver.
function wire(conn, onText, onClose) {
  let closed = false;
  const close = () => { if (closed) return; closed = true; onClose(); };
  conn.on('data', d => { if (typeof d === 'string') onText(d); });
  conn.on('close', close);
  conn.on('error', close);
  return {
    send(text) { if (conn.open) conn.send(text); },
    close() { try { conn.close(); } catch { /* already closed */ } },
  };
}

// Opens the host side: registers the room code and hands each guest connection to `attach(channel)`, which returns
// room.js's port. Returns { code, close }. Retries with a fresh code if one is taken.
export async function hostRoom({ attach, onTrouble }) {
  const Peer = await loadPeerJS();
  let peer = null, code = '';
  for (let tries = 0; tries < 4; tries++) {
    code = newRoomCode();
    peer = new Peer(PREFIX + code, { debug: 0 });
    try { await opened(peer); break; }
    catch (e) { peer.destroy(); peer = null; if (e.code !== 'taken') throw e; }
  }
  if (!peer) throw new NetError('signalling', 'no free room code');
  peer.on('connection', conn => {
    if (conn.serialization !== 'raw') { conn.close(); return; }
    let port = null;
    const start = () => {
      if (port) return;
      port = attach(wire(conn, t => port.receive(t), () => port.drop()));
    };
    if (conn.open) start(); else conn.on('open', start);
  });
  // Losing the signalling server does not end open data channels; reconnect so new guests can still find the room.
  peer.on('disconnected', () => { if (!peer.destroyed) setTimeout(() => { try { if (!peer.destroyed) peer.reconnect(); } catch { /* retried on the next drop */ } }, 2000); });
  peer.on('error', e => { if (onTrouble) onTrouble(e?.type || String(e)); });
  return { code, close: () => { try { peer.destroy(); } catch { /* ignore */ } } };
}

// Opens the guest side: connects to the room's host. Resolves with a channel once the data channel is open;
// `onText` / `onClose` receive traffic. Errors: 'library', 'signalling', 'no-room', 'unreachable'.
export async function joinRoom({ code, onText, onClose }) {
  const Peer = await loadPeerJS();
  const peer = new Peer({ debug: 0 });
  try { await opened(peer); } catch (e) { peer.destroy(); throw e.code === 'taken' ? new NetError('signalling', e.detail) : e; }
  const conn = peer.connect(PREFIX + code, { serialization: 'raw', reliable: true });
  try {
    await Promise.race([
      new Promise((resolve, reject) => {
        conn.on('open', resolve);
        peer.on('error', e => reject(new NetError(e?.type === 'peer-unavailable' ? 'no-room' : e?.type === 'network' || e?.type === 'server-error' || e?.type === 'socket-error' ? 'signalling' : 'unreachable', e?.type || String(e))));
        conn.on('error', e => reject(new NetError('unreachable', e?.type || String(e))));
        conn.on('close', () => reject(new NetError('unreachable', 'connection closed while opening')));
      }),
      timeout(CONNECT_MS, new NetError('unreachable', 'no direct connection after ' + CONNECT_MS / 1000 + ' s')),
    ]);
  } catch (e) { peer.destroy(); throw e; }
  const ch = wire(conn, onText, () => { onClose(); setTimeout(() => peer.destroy(), 0); });
  return { send: ch.send, close() { ch.close(); setTimeout(() => peer.destroy(), 0); } };
}

// Player-facing wording for each failure.
export function failureText(e, role) {
  const code = e?.code || 'unreachable';
  if (code === 'library') return 'The connection library failed to load. Reload the page and try again.';
  if (code === 'signalling') return role === 'host'
    ? 'Could not open a lobby: the matchmaking server (PeerJS) did not answer. Check your connection and try again.'
    : 'Could not reach the matchmaking server (PeerJS). Check your connection and try again.';
  if (code === 'no-room') return 'No table is open under this code. The host may have closed it, or the link is incomplete.';
  return 'Could not connect to the host. Your network may block direct connections between players, and this game has no relay server of its own. Try another network, or play solo.';
}
