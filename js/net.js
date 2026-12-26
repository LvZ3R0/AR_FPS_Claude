// 폰끼리 연결하는 부분 (P2P).
// 방에 처음 들어온 폰이 '방장'이 되어 다른 폰의 메시지를 전달합니다.
// 방장이 나가면 남은 폰 중 하나가 자동으로 새 방장이 됩니다.

export const NET = { maxPlayers: 2, timeoutMs: 10000, pingMs: 1000 };
const PREFIX = 'arfps-lvz3r0-';
const RELAYED = new Set(['hit', 'state', 'killed']);

export function cleanProfile(p) {
  const name = String(p?.name ?? '').slice(0, 10) || '이름없음';
  const samples = Array.isArray(p?.samples) ? p.samples.slice(0, 32).filter(validSample) : [];
  return { name, samples };
}

function validSample(s) {
  const hist = (h) => Array.isArray(h) && h.length === 28 && h.every(Number.isFinite);
  return hist(s?.torso) && (s.legs === null || hist(s.legs));
}

/**
 * handlers: onJoin(id, profile), onLeave(id), onMessage(fromId, msg), onStatus(text, kind)
 * 반환: { send(msg), sendTo(id, msg), leave(), id, isHost }
 */
export function joinRoom({ Peer, code, profile, handlers, retryDelay = () => 500 + Math.random() * 1000 }) {
  const roomId = PREFIX + code.toLowerCase();
  const known = new Map();   // id -> profile (나 제외)
  const members = new Map(); // 방장만 사용: id -> { conn, seenAt }
  let peer = null;
  let hostConn = null;
  let isHost = false;
  let closed = false;
  let retryTimer = null;
  let heardHostAt = 0;

  const safeSend = (conn, msg) => { if (conn?.open) conn.send(msg); };

  function addPlayer(id, p) {
    if (id === peer.id || known.has(id)) return;
    known.set(id, p);
    handlers.onJoin(id, p);
  }

  function removePlayer(id) {
    if (known.delete(id)) handlers.onLeave(id);
  }

  function restart(message) {
    if (closed || retryTimer) return;
    handlers.onStatus(message, 'wait');
    [...known.keys()].forEach(removePlayer);
    members.clear();
    hostConn = null;
    isHost = false;
    peer?.destroy();
    peer = null;
    retryTimer = setTimeout(() => { retryTimer = null; claimHost(); }, retryDelay());
  }

  // 1) 방장 자리를 먼저 시도
  function claimHost() {
    if (closed) return;
    handlers.onStatus('연결 중…', 'wait');
    const me = new Peer(roomId);
    peer = me;
    me.on('open', () => {
      if (peer !== me) return;
      isHost = true;
      handlers.onStatus('방을 열었어요. 친구를 기다리는 중', 'ok');
    });
    me.on('connection', (conn) => { if (peer === me) accept(conn); });
    me.on('disconnected', () => { if (peer === me && !closed) me.reconnect(); });
    me.on('error', (error) => {
      if (peer !== me) return;
      if (error.type === 'unavailable-id') { me.destroy(); joinAsGuest(); }
      else if (!isHost) restart(`연결 실패 (${error.type}). 다시 시도 중…`);
    });
  }

  // 2) 이미 방장이 있으면 손님으로 접속
  function joinAsGuest() {
    if (closed) return;
    const me = new Peer();
    peer = me;
    me.on('open', () => {
      if (peer !== me) return;
      const conn = me.connect(roomId, { reliable: true });
      hostConn = conn;
      heardHostAt = Date.now();
      conn.on('open', () => conn.send({ type: 'hello', profile }));
      conn.on('data', (msg) => { if (hostConn === conn) fromHost(msg); });
      conn.on('close', () => { if (hostConn === conn) restart('방장과 끊겼어요. 다시 연결 중…'); });
    });
    me.on('disconnected', () => { if (peer === me && !closed) me.reconnect(); });
    me.on('error', (error) => { if (peer === me) restart(`연결 실패 (${error.type}). 다시 시도 중…`); });
  }

  function accept(conn) {
    conn.on('data', (msg) => {
      if (msg?.type === 'hello' && !members.has(conn.peer)) {
        if (members.size >= NET.maxPlayers - 1) return safeSend(conn, { type: 'full' });
        const p = cleanProfile(msg.profile);
        const others = [...known].map(([id, prof]) => ({ id, profile: prof }));
        safeSend(conn, { type: 'welcome', players: [{ id: peer.id, profile }, ...others] });
        members.forEach((m) => safeSend(m.conn, { type: 'join', id: conn.peer, profile: p }));
        members.set(conn.peer, { conn, seenAt: Date.now() });
        addPlayer(conn.peer, p);
        handlers.onStatus('연결됨', 'ok');
        return;
      }
      const member = members.get(conn.peer);
      if (!member) return;
      member.seenAt = Date.now();
      if (!RELAYED.has(msg?.type)) return;
      // 보낸 사람은 방장이 직접 적어서 사칭을 막습니다
      const relayed = { ...msg, from: conn.peer };
      if (msg.to === peer.id) handlers.onMessage(conn.peer, relayed);
      else if (msg.to) safeSend(members.get(msg.to)?.conn, relayed);
      else {
        members.forEach((m, id) => { if (id !== conn.peer) safeSend(m.conn, relayed); });
        handlers.onMessage(conn.peer, relayed);
      }
    });
    conn.on('close', () => drop(conn.peer));
  }

  function drop(id) {
    const member = members.get(id);
    if (!member) return;
    members.delete(id);
    member.conn.close();
    members.forEach((m) => safeSend(m.conn, { type: 'leave', id }));
    removePlayer(id);
  }

  function fromHost(msg) {
    heardHostAt = Date.now();
    if (msg.type === 'welcome') {
      msg.players.forEach((p) => addPlayer(p.id, cleanProfile(p.profile)));
      handlers.onStatus('연결됨', 'ok');
    } else if (msg.type === 'join') addPlayer(msg.id, cleanProfile(msg.profile));
    else if (msg.type === 'leave') removePlayer(msg.id);
    else if (msg.type === 'full') { api.leave(); handlers.onStatus(`방이 가득 찼어요 (최대 ${NET.maxPlayers}명)`, 'full'); }
    else if (RELAYED.has(msg.type)) handlers.onMessage(msg.from, msg);
  }

  // 화면이 꺼지는 등 소리 없이 끊긴 상대를 정리
  const watchdog = setInterval(() => {
    const now = Date.now();
    if (isHost) {
      members.forEach((m, id) => {
        safeSend(m.conn, { type: 'ping' });
        if (now - m.seenAt > NET.timeoutMs) drop(id);
      });
    } else if (hostConn && now - heardHostAt > NET.timeoutMs) {
      restart('연결이 안 돼요. 다시 시도 중…');
    }
  }, NET.pingMs);

  const api = {
    get id() { return peer?.id ?? null; },
    get isHost() { return isHost; },
    send(msg) {
      if (isHost) members.forEach((m) => safeSend(m.conn, { ...msg, from: peer.id }));
      else safeSend(hostConn, msg);
    },
    sendTo(id, msg) {
      if (isHost) safeSend(members.get(id)?.conn, { ...msg, from: peer.id });
      else safeSend(hostConn, { ...msg, to: id });
    },
    leave() {
      if (closed) return; // 두 번 불려도 한 번만 정리
      closed = true;
      clearTimeout(retryTimer);
      clearInterval(watchdog);
      [...known.keys()].forEach(removePlayer);
      peer?.destroy();
    },
  };

  claimHost();
  return api;
}
