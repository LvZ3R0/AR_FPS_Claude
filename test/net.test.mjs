import test from 'node:test';
import assert from 'node:assert/strict';
import { joinRoom } from '../js/net.js';

// 인터넷 없이 시험하는 가짜 PeerJS
const registry = new Map();
let serial = 0;
const later = (fn) => setTimeout(fn, 0);

class Emitter {
  handlers = {};
  on(event, fn) { (this.handlers[event] ??= []).push(fn); }
  emit(event, value) { (this.handlers[event] ?? []).forEach((fn) => fn(value)); }
}
class Conn extends Emitter {
  open = false;
  constructor(peer) { super(); this.peer = peer; }
  send(msg) { const data = structuredClone(msg); later(() => this.other.open && this.other.emit('data', data)); }
  close() {
    if (!this.open) return;
    this.open = false;
    this.other.open = false;
    later(() => { this.emit('close'); this.other.emit('close'); });
  }
}
class FakePeer extends Emitter {
  conns = [];
  constructor(id) {
    super();
    this.id = id ?? `guest-${++serial}`;
    later(() => {
      if (registry.has(this.id)) return this.emit('error', { type: 'unavailable-id' });
      registry.set(this.id, this);
      this.emit('open', this.id);
    });
  }
  connect(id) {
    const mine = new Conn(id);
    const theirs = new Conn(this.id);
    mine.other = theirs;
    theirs.other = mine;
    this.conns.push(mine);
    later(() => {
      const host = registry.get(id);
      if (!host) return this.emit('error', { type: 'peer-unavailable' });
      host.conns.push(theirs);
      host.emit('connection', theirs);
      mine.open = theirs.open = true;
      theirs.emit('open');
      mine.emit('open');
    });
    return mine;
  }
  destroy() {
    if (registry.get(this.id) === this) registry.delete(this.id);
    this.conns.forEach((c) => c.close());
  }
}

const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

function player(name, code = '1234') {
  const p = { seen: new Map(), inbox: [], status: '' };
  p.room = joinRoom({
    Peer: FakePeer,
    code,
    profile: { name, samples: [] },
    retryDelay: () => 5,
    handlers: {
      onJoin: (id, profile) => p.seen.set(id, profile.name),
      onLeave: (id) => p.seen.delete(id),
      onMessage: (from, msg) => p.inbox.push({ from, ...msg }),
      onStatus: (text, kind) => { p.status = kind; },
    },
  });
  return p;
}
const names = (p) => [...p.seen.values()].sort();

test('입장, 메시지 전달, 인원 제한, 방장 교체', async (t) => {
  const all = [];
  t.after(() => all.forEach((p) => p.room.leave()));
  const join = async (name) => { all.push(player(name)); await wait(); return all.at(-1); };

  const a = await join('a');
  const b = await join('b');
  const c = await join('c');
  assert.equal(a.room.isHost, true);
  assert.deepEqual(names(a), ['b', 'c']);
  assert.deepEqual(names(c), ['a', 'b']);

  // 손님 → 손님 (방장이 전달). 보낸 사람은 속일 수 없음
  b.room.sendTo(c.room.id, { type: 'hit', part: 'head', from: 'fake' });
  await wait();
  assert.deepEqual(c.inbox.map((m) => [m.type, m.from]), [['hit', b.room.id]]);
  assert.equal(a.inbox.length, 0);
  b.room.send({ type: 'state', hp: 50 });
  await wait();
  assert.equal(a.inbox.at(-1).from, b.room.id);
  assert.equal(c.inbox.at(-1).hp, 50);

  await join('d');
  const e = await join('e');
  assert.equal(e.status, 'full');
  assert.equal(a.seen.size, 3);

  a.room.leave();
  await wait(200);
  const rest = all.slice(1, 4);
  assert.equal(rest.filter((p) => p.room.isHost).length, 1);
  rest.forEach((p) => assert.equal(p.seen.size, 2));
});
