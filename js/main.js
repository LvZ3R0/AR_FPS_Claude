// 카메라, 화면, 버튼을 게임 규칙·인식·연결과 이어 줍니다.
import {
  RULES, toPixels, bodyShape, hitPart, createGun, updateGun, reload, fire,
  updateHealth, damage, createTracker, track, createHealth,
} from './game.js';
import { createDetector } from './detector.js';
import { describe, identify } from './appearance.js';
import { joinRoom } from './net.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('overlay');
const ctx = canvas.getContext('2d');
const cropCanvas = document.createElement('canvas');
const sampleCanvas = document.createElement('canvas');
const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

const PEERJS_URL = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js';
const STORE_KEY = 'ar-fps-name';
const SCOPE_ZOOM = 2.5;
const LOCK_MS = 4000;
const MAX_SAMPLES = 20;
const TARGET = 'target';
const PART_NAME = { head: '머리', torso: '몸통', limb: '팔다리' };

let mode = 'lobby'; // 'lobby' | 'practice' | 'room'
let detector = null;
let people = [];
let detectedAt = 0;
let identifiedAt = 0;
let lastVideoTime = -1;
let scoped = false;
let frames = 0;
let rate = 0;
let rateSince = 0;
let looping = false;

let gun = createGun();
let tracker = createTracker();
let myHealth = createHealth();
let kills = 0;
let deaths = 0;
let room = null;
let roomCode = '';
let stateSentAt = 0;
let myName = loadName();
const remotes = new Map(); // id -> { id, name, health, kills, deaths } (1대1이라 최대 1명)

// 상대 지정: 상대의 옷 색 숫자. 이 폰 안에서만 쓰고 나가면 지웁니다.
let lock = null;    // { name, samples }
let locking = null; // 지정하는 중 { memory, until, samples }

const opponent = () => remotes.values().next().value ?? null;

function loadName() {
  try { return localStorage.getItem(STORE_KEY) ?? ''; } catch { return ''; }
}

function saveName() {
  try { localStorage.setItem(STORE_KEY, myName); } catch { /* 저장이 막힌 브라우저 */ }
}

// ---------- 카메라·인식 준비 ----------

if (/KAKAOTALK|Instagram|FBAN|FBAV|NAVER|Line\//i.test(navigator.userAgent)) {
  $('inapp').hidden = false;
}

function cameraErrorMessage(error) {
  if (error.name === 'NotAllowedError') return '카메라 권한이 거부됐어요. 브라우저 설정에서 카메라를 허용한 뒤 새로고침해 주세요.';
  if (error.name === 'NotFoundError') return '카메라를 찾지 못했어요.';
  if (error.name === 'NotReadableError') return '다른 앱이 카메라를 쓰고 있어요. 그 앱을 닫고 다시 시도해 주세요.';
  return `카메라를 열지 못했어요: ${error.message}`;
}

function stopCamera() {
  video.srcObject?.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
}

async function prepare() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('이 브라우저에서는 카메라를 쓸 수 없어요. https 주소를 Safari나 Chrome에서 열어 주세요.');
  }
  const status = $('status');
  status.textContent = '카메라를 여는 중…';
  stopCamera();
  video.srcObject = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false,
  }).catch((error) => { throw new Error(cameraErrorMessage(error)); });
  await video.play();
  if (!detector) {
    status.textContent = '사람 인식 모델을 받는 중… (처음엔 조금 걸려요)';
    detector = await createDetector().catch((error) => {
      throw new Error(`인식 모델을 불러오지 못했어요. 인터넷 연결을 확인해 주세요. (${error.message || error})`);
    });
  }
  status.textContent = '';
}

function loadPeerJs() {
  if (window.Peer) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = PEERJS_URL;
    script.onload = resolve;
    script.onerror = () => { script.remove(); reject(new Error('연결 도구를 불러오지 못했어요. 인터넷을 확인해 주세요.')); };
    document.head.append(script);
  });
}

// ---------- 화면 전환 ----------

async function enter(next, work) {
  const buttons = document.querySelectorAll('#menu button');
  buttons.forEach((b) => { b.disabled = true; });
  try {
    await work();
    mode = next;
    people = [];
    tracker = createTracker();
    $('menu').hidden = true;
    $('hud').hidden = false;
    if (!looping) {
      looping = true;
      requestAnimationFrame(loop);
    }
    navigator.wakeLock?.request('screen').catch(() => {});
  } catch (error) {
    $('status').textContent = error.message;
    stopCamera();
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

function resetMatch() {
  gun = createGun();
  myHealth = createHealth();
  kills = 0;
  deaths = 0;
  lock = null;
  locking = null;
}

function toLobby(message = '') {
  room?.leave();
  room = null;
  remotes.clear();
  mode = 'lobby';
  lock = null;
  locking = null;
  scoped = false;
  document.body.classList.remove('scoped', 'dead');
  $('scope').setAttribute('aria-pressed', 'false');
  $('room-status').textContent = '';
  $('hud').hidden = true;
  $('menu').hidden = false;
  stopCamera();
  $('status').textContent = message;
}

function startRoom(code) {
  myName = $('name').value.trim().slice(0, 10) || `선수${Math.floor(Math.random() * 90) + 10}`;
  $('name').value = myName;
  saveName();
  enter('room', async () => {
    await prepare();
    $('status').textContent = '연결 준비 중…';
    await loadPeerJs();
    resetMatch();
    roomCode = code;
    room = joinRoom({
      Peer: window.Peer, code, profile: { name: myName, samples: [] }, handlers: roomHandlers,
    });
  });
}

const roomHandlers = {
  onStatus(text, kind) {
    if (kind === 'full') return toLobby(text);
    $('room-status').textContent = `방 ${roomCode} · ${text}`;
  },
  onJoin(id, profile) {
    // 다른 사람이 들어오면 상대를 다시 지정해야 합니다
    if (lock && lock.name !== profile.name) clearLock();
    remotes.set(id, { id, name: profile.name, health: createHealth(), kills: 0, deaths: 0 });
    flash(`${profile.name} 입장`, 'info');
  },
  onLeave(id) {
    const name = remotes.get(id)?.name;
    remotes.delete(id);
    if (name) flash(`${name} 퇴장`, 'info');
  },
  onMessage(from, msg) {
    const other = remotes.get(from);
    if (!other) return;
    if (msg.type === 'state') {
      // 상대 체력은 상대 폰이 알려 주는 값을 그대로 씁니다
      other.health.hp = Math.max(0, Math.min(RULES.maxHp, Number(msg.hp) || 0));
      other.health.deadAt = msg.dead ? 1 : null;
      other.kills = Number(msg.kills) || 0;
      other.deaths = Number(msg.deaths) || 0;
    } else if (msg.type === 'hit') {
      takeHit(other, msg.part);
    } else if (msg.type === 'killed' && msg.by === room.id) {
      kills += 1;
      mark('kill');
      sendState();
    }
  },
};

function sendState() {
  stateSentAt = performance.now();
  room?.send({ type: 'state', hp: myHealth.hp, dead: myHealth.deadAt !== null, kills, deaths });
}

function takeHit(shooter, part) {
  if (!PART_NAME[part] || myHealth.deadAt !== null) return;
  damage(myHealth, part, RULES.weapon, performance.now());
  navigator.vibrate?.(150);
  $('damage').animate([{ opacity: 0.8 }, { opacity: 0 }], 400);
  if (myHealth.deadAt !== null) {
    deaths += 1;
    room.send({ type: 'killed', by: shooter.id });
  }
  sendState();
}

// ---------- 상대 지정 ----------

function forgetScores() {
  people.forEach((p) => { p.memory.scores = {}; p.memory.score = 0; p.memory.playerId = null; });
}

function clearLock() {
  lock = null;
  locking = null;
  forgetScores();
}

function startLock() {
  if (mode === 'room' && !opponent()) return flash('상대가 아직 안 들어왔어요', 'info');
  const center = { x: video.videoWidth / 2, y: video.videoHeight / 2 };
  const subject = people
    .filter((p) => hitPart(p.shape, center))
    .sort((a, b) => b.shape.size - a.shape.size)[0];
  if (!subject) return flash('조준점을 상대 몸에 맞추고 눌러 주세요', 'info');
  clearLock();
  locking = { memory: subject.memory, until: performance.now() + LOCK_MS, samples: [] };
}

function finishLock() {
  const { memory, samples } = locking;
  locking = null;
  if (samples.length < 3) return flash('놓쳤어요. 다시 지정해 주세요', 'info');
  lock = { name: opponent()?.name ?? null, samples: samples.slice(-MAX_SAMPLES) };
  forgetScores();
  memory.playerId = TARGET;
  memory.scores = { [TARGET]: 1 };
  memory.score = 1;
  flash('상대 지정 완료', 'hit');
}

// ---------- 인식 ----------

// 스코프 중에는 가운데만 잘라서 인식시켜 먼 사람을 더 크게 보여줍니다.
function detect(now) {
  const zoom = scoped ? SCOPE_ZOOM : 1;
  let source = video;
  if (scoped) {
    const w = video.videoWidth;
    const h = video.videoHeight;
    cropCanvas.width = w;
    cropCanvas.height = h;
    cropCanvas.getContext('2d').drawImage(video, (w - w / zoom) / 2, (h - h / zoom) / 2, w / zoom, h / zoom, 0, 0, w, h);
    source = cropCanvas;
  }
  // 잘라낸 화면의 좌표를 원래 화면 좌표로 되돌리기
  const poses = detector.detect(source, now).map((pose) => pose.map((p) => ({
    ...p, x: 0.5 + (p.x - 0.5) / zoom, y: 0.5 + (p.y - 0.5) / zoom,
  })));
  const shapes = poses
    .map((pose) => bodyShape(toPixels(pose, video.videoWidth, video.videoHeight)))
    .filter(Boolean);
  people = track(tracker, shapes, now);
  detectedAt = now;
}

function snapshot() {
  const scale = 320 / Math.max(video.videoWidth, video.videoHeight);
  sampleCanvas.width = Math.round(video.videoWidth * scale);
  sampleCanvas.height = Math.round(video.videoHeight * scale);
  sampleCtx.drawImage(video, 0, 0, sampleCanvas.width, sampleCanvas.height);
  return { image: sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height), scale };
}

// 0.2초마다 옷 색 읽기
function recognize(now) {
  if (now - identifiedAt < 200 || !people.length || (!lock && !locking)) return;
  identifiedAt = now;
  const { image, scale } = snapshot();
  if (locking) {
    // 처음 고른 그 사람만 계속 촬영 (행인이 섞이지 않게)
    const subject = people.find((p) => p.memory === locking.memory);
    const desc = subject && describe(image, subject.shape, scale);
    if (desc) locking.samples.push(desc);
    return;
  }
  identify(
    people.map((p) => ({ memory: p.memory, desc: describe(image, p.shape, scale) })),
    [{ id: TARGET, samples: lock.samples }],
  );
}

const isTarget = (person) => Boolean(lock) && person.memory.playerId === TARGET;

// 맞힐 수 있는 사람의 체력. null이면 맞지 않음.
// 연습 모드는 지정 전에는 아무나, 지정 후에는 그 사람만.
function targetHealth(person) {
  if (mode === 'room') return isTarget(person) ? opponent()?.health ?? null : null;
  return !lock || isTarget(person) ? person.health : null;
}

// 화면 가운데(조준점)에 있는 사람. 겹치면 더 크게 보이는(가까운) 사람.
function aimed(now) {
  if (now - detectedAt > 400) return null;
  const center = { x: video.videoWidth / 2, y: video.videoHeight / 2 };
  return people
    .filter((p) => targetHealth(p)?.deadAt == null)
    .map((person) => ({ person, part: hitPart(person.shape, center) }))
    .filter((c) => c.part)
    .sort((a, b) => b.person.shape.size - a.person.shape.size)[0] ?? null;
}

// ---------- 발사와 그리기 ----------

function flash(text, kind) {
  const el = $('message');
  el.textContent = text;
  el.className = kind;
  el.getAnimations().forEach((a) => a.cancel());
  el.animate([{ opacity: 1 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }], { duration: 900, fill: 'forwards' });
}

// 화면 가운데 표시: body(흰 ✕) head(노란 ✕) kill(큰 빨간 ✕) no(⊘ 상대 아님)
function mark(kind) {
  const el = $('marker');
  el.className = kind;
  el.getAnimations().forEach((a) => a.cancel());
  const size = kind === 'kill' ? 2 : kind === 'head' ? 1.4 : 1;
  el.animate(
    [{ opacity: 1, transform: `scale(${size * 1.3})` }, { opacity: 1, transform: `scale(${size})`, offset: 0.4 }, { opacity: 0, transform: `scale(${size})` }],
    { duration: kind === 'kill' ? 900 : 450, fill: 'forwards' },
  );
}

function shoot() {
  if (locking || myHealth.deadAt !== null) return;
  if (mode === 'room') {
    if (!opponent()) return flash('상대를 기다리는 중', 'info');
    if (!lock) return flash('먼저 상대를 지정해 주세요', 'info');
  }
  const now = performance.now();
  const result = fire(gun, now);
  if (result !== 'fired') return;

  $('crosshair').animate([{ transform: 'scale(1.8)' }, { transform: 'scale(1)' }], 150);
  const target = aimed(now);
  if (!target) return;
  const health = targetHealth(target.person);
  if (!health) return mark('no');
  const kind = target.part === 'head' ? 'head' : 'body';

  if (mode === 'room') {
    room.sendTo(opponent().id, { type: 'hit', part: target.part });
    return mark(kind);
  }

  damage(health, target.part, gun.weapon, now);
  if (health.deadAt !== null) kills += 1;
  mark(health.deadAt !== null ? 'kill' : kind);
}

// target: 상대 / unset: 지정 전 / other: 행인 / down: 탈락 / locking: 지정하는 중
const LOOK = {
  target: { color: '#ff3b3b', width: 2, fill: 'rgba(255,59,59,0.3)', glow: true },
  unset: { color: '#ffd166', width: 1, dash: true },
  other: { color: 'rgba(255,255,255,0.35)', width: 0.6 },
  down: { color: '#888', width: 1, fill: 'rgba(0,0,0,0.45)' },
  locking: { color: '#fff', width: 2 },
};

function stateOf(person) {
  if (locking?.memory === person.memory) return 'locking';
  const health = targetHealth(person);
  if (health && health.deadAt !== null) return 'down';
  if (!lock) return 'unset';
  return health ? 'target' : 'other';
}

function drawBody(shape, look, state, unit) {
  ctx.save();
  ctx.strokeStyle = look.color;
  ctx.lineWidth = unit * look.width;
  if (look.dash) ctx.setLineDash([unit * 4, unit * 3]);
  if (look.glow) {
    ctx.shadowColor = look.color;
    ctx.shadowBlur = unit * 6;
  }
  ctx.beginPath();
  shape.torso.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
  if (look.fill) {
    ctx.fillStyle = look.fill;
    ctx.fill();
  }
  if (state !== 'other') {
    for (const [a, b] of shape.limbs) {
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
  }
  ctx.stroke();
  if (shape.head) {
    ctx.beginPath();
    ctx.arc(shape.head.x, shape.head.y, shape.head.r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function draw(now) {
  const { videoWidth: w, videoHeight: h } = video;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.clearRect(0, 0, w, h);
  const unit = Math.max(w, h) / 400;

  for (const person of people) {
    const { shape } = person;
    const state = stateOf(person);
    drawBody(shape, LOOK[state], state, unit);

    const top = shape.head ? shape.head.y - shape.head.r : shape.torso[0].y - shape.size * 0.5;
    const cx = (shape.torso[0].x + shape.torso[1].x) / 2;
    const barW = Math.max(shape.size, unit * 30);
    const y = Math.max(unit * 22, top - unit * 8);

    const health = targetHealth(person);
    if (health && state !== 'down' && state !== 'locking') {
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillRect(cx - barW / 2, y, barW, unit * 4);
      ctx.fillStyle = health.hp > 40 ? '#3df5a6' : '#ff5a5a';
      ctx.fillRect(cx - barW / 2, y, (barW * health.hp) / RULES.maxHp, unit * 4);
    }
    if (state === 'target') {
      // 머리 위 ▼
      ctx.fillStyle = LOOK.target.color;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = unit;
      ctx.beginPath();
      ctx.moveTo(cx - unit * 9, y - unit * 18);
      ctx.lineTo(cx + unit * 9, y - unit * 18);
      ctx.lineTo(cx, y - unit * 4);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (state === 'down') {
      const [a, b, c, d] = shape.torso;
      ctx.strokeStyle = '#ddd';
      ctx.lineWidth = unit * 2;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(c.x, c.y);
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(d.x, d.y);
      ctx.stroke();
    } else if (state === 'locking') {
      // 차오르는 고리 = 지정 진행률
      const done = 1 - Math.max(0, locking.until - now) / LOCK_MS;
      const cy = (shape.torso[0].y + shape.torso[2].y) / 2;
      ctx.strokeStyle = '#2f81f7';
      ctx.lineWidth = unit * 4;
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(shape.size * 0.5, unit * 20), -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * done);
      ctx.stroke();
    }
  }
}

// 기준값 조절용: 조준점에 있는 사람이 상대와 닮은 정도
function similarityText() {
  if (!lock) return '';
  const center = { x: video.videoWidth / 2, y: video.videoHeight / 2 };
  const person = people.find((p) => hitPart(p.shape, center));
  return person ? ` · 닮음 ${Math.round((person.memory.score ?? 0) * 100)}%` : '';
}

function hintText(now) {
  if (locking) return `상대 지정 중… ${Math.ceil((locking.until - now) / 1000)}초\n계속 비춰 주세요. 상대가 한 바퀴 돌면 좋아요`;
  if (lock) return '';
  if (mode === 'practice') return "'상대 지정'을 하면 그 사람만 맞아요";
  return opponent() ? "조준점을 상대에게 맞추고 '상대 지정'" : '상대를 기다리는 중';
}

function renderStats() {
  const inRoom = mode === 'room';
  const dead = myHealth.deadAt !== null;
  $('hp').hidden = !inRoom;
  $('hp-fill').style.width = `${(myHealth.hp / RULES.maxHp) * 100}%`;
  $('hp-text').textContent = dead ? '탈락' : Math.ceil(myHealth.hp);
  document.body.classList.toggle('dead', inRoom && dead);
  const scores = inRoom
    ? [{ name: `${myName}(나)`, kills, deaths }, ...remotes.values()]
      .map((p) => `${p.name}  ${p.kills}킬 ${p.deaths}데스`)
    : [`처치 ${kills}`];
  $('scores').textContent = scores.join('\n');
  $('ammo').textContent = gun.reloadUntil ? '재장전…' : `${gun.ammo} / ${gun.weapon.magazine}`;
  $('lock').textContent = lock ? '상대 다시 지정' : '상대 지정';
}

function loop(now) {
  if (mode === 'lobby') {
    looping = false;
    return;
  }
  requestAnimationFrame(loop);
  if (video.readyState < 2 || !video.videoWidth) return;

  updateGun(gun, now);
  if (video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    detect(performance.now());
    frames += 1;
  }
  if (now - rateSince >= 1000) {
    rate = Math.round((frames * 1000) / (now - rateSince));
    frames = 0;
    rateSince = now;
  }
  if (now - detectedAt > 400) people = [];
  people.forEach((p) => updateHealth(p.health, now));
  const wasDead = myHealth.deadAt !== null;
  updateHealth(myHealth, performance.now());
  if (mode === 'room' && (now - stateSentAt > 500 || (wasDead && myHealth.deadAt === null))) sendState();
  recognize(performance.now());
  if (locking && performance.now() >= locking.until) finishLock();

  draw(performance.now());
  renderStats();
  $('hint').textContent = hintText(performance.now());
  const target = aimed(performance.now());
  $('crosshair').classList.toggle('on-target', Boolean(target && targetHealth(target.person)));
  $('debug').textContent = `인식 ${people.length}명 · 초당 ${rate}회 · ${detector.delegate}${similarityText()}`;
}

// ---------- 버튼 ----------

$('name').value = myName;
$('name').addEventListener('change', () => { myName = $('name').value.trim().slice(0, 10); saveName(); });
$('practice').addEventListener('click', () => enter('practice', async () => {
  await prepare();
  resetMatch();
}));
$('join').addEventListener('click', () => {
  const code = $('code').value.trim();
  if (!/^\d{4}$/.test(code)) {
    $('status').textContent = '방 코드는 숫자 4자리예요.';
    return;
  }
  startRoom(code);
});
$('create').addEventListener('click', () => {
  const code = String(Math.floor(Math.random() * 9000) + 1000);
  $('code').value = code;
  startRoom(code);
});
$('leave').addEventListener('click', () => toLobby());
$('lock').addEventListener('click', startLock);
$('fire').addEventListener('pointerdown', shoot);
$('reload').addEventListener('click', () => reload(gun, performance.now()));
$('scope').addEventListener('click', () => {
  scoped = !scoped;
  document.body.classList.toggle('scoped', scoped);
  $('scope').setAttribute('aria-pressed', String(scoped));
});
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !video.srcObject) return;
  video.play().catch(() => {});
  navigator.wakeLock?.request('screen').catch(() => {});
});
