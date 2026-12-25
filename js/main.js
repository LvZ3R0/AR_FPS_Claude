// 카메라, 화면, 버튼을 게임 규칙·인식·연결과 이어 줍니다.
import {
  RULES, toPixels, bodyShape, hitPart, createGun, updateGun, reload, fire,
  updateHealth, damage, createTracker, track, createHealth,
} from './game.js';
import { createDetector } from './detector.js';
import { describe, identify } from './appearance.js';
import { joinRoom, cleanProfile } from './net.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('overlay');
const ctx = canvas.getContext('2d');
const cropCanvas = document.createElement('canvas');
const sampleCanvas = document.createElement('canvas');
const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

const PEERJS_URL = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js';
const FFA_CODE = 'ffa';
const STORE_KEY = 'ar-fps-me';
const SCOPE_ZOOM = 2.5;
const COUNTDOWN_MS = 5000;
const CAPTURE_MS = 4000;
const SAMPLES_PER_SIDE = 16;
const PART_NAME = { head: '머리', torso: '몸통', limb: '팔다리' };

let mode = 'lobby'; // 'lobby' | 'capture' | 'practice' | 'room'
let detector = null;
let facing = 'environment';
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
const remotes = new Map(); // id -> { id, name, samples, health, kills, deaths }
let me = loadMe();
let draft = null; // 내 옷차림 촬영 중 상태

// ---------- 저장 (이름과 옷 색 숫자만) ----------

function loadMe() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY));
    return saved ? cleanProfile(saved) : { name: '', samples: [] };
  } catch {
    return { name: '', samples: [] };
  }
}

function saveMe() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(me));
  } catch { /* 저장이 막힌 브라우저에서는 새로고침 전까지만 유지 */ }
}

function renderLobby() {
  $('outfit').textContent = me.samples.length ? '내 옷차림: 등록됨 ✓ (옷을 갈아입으면 다시 등록)' : '내 옷차림: 아직 없음';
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

async function openCamera(wanted) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('이 브라우저에서는 카메라를 쓸 수 없어요. https 주소를 Safari나 Chrome에서 열어 주세요.');
  }
  stopCamera();
  facing = wanted;
  video.srcObject = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: wanted }, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false,
  }).catch((error) => { throw new Error(cameraErrorMessage(error)); });
  await video.play();
  // 셀카는 거울처럼 보여 줍니다
  document.body.classList.toggle('mirrored', wanted === 'user');
}

async function prepare(wanted) {
  const status = $('status');
  status.textContent = '카메라를 여는 중…';
  await openCamera(wanted);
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
    $('panel').hidden = next !== 'capture';
    $('bottom').hidden = next === 'capture';
    $('stats').hidden = next === 'capture';
    $('leave').hidden = next === 'capture';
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
}

function toLobby(message = '') {
  room?.leave();
  room = null;
  remotes.clear();
  draft = null;
  mode = 'lobby';
  scoped = false;
  document.body.classList.remove('scoped', 'mirrored', 'dead');
  $('scope').setAttribute('aria-pressed', 'false');
  $('room-status').textContent = '';
  $('hud').hidden = true;
  $('menu').hidden = false;
  stopCamera();
  renderLobby();
  $('status').textContent = message;
}

function startRoom(code) {
  me.name = $('name').value.trim().slice(0, 10) || me.name || `선수${Math.floor(Math.random() * 90) + 10}`;
  $('name').value = me.name;
  saveMe();
  if (!me.samples.length) {
    $('status').textContent = '먼저 내 옷차림을 등록해 주세요. 그래야 친구 화면에서 나를 알아볼 수 있어요.';
    return;
  }
  enter('room', async () => {
    await prepare('environment');
    $('status').textContent = '연결 준비 중…';
    await loadPeerJs();
    resetMatch();
    roomCode = code;
    room = joinRoom({ Peer: window.Peer, code, profile: me, handlers: roomHandlers });
  });
}

const roomHandlers = {
  onStatus(text, kind) {
    if (kind === 'full') return toLobby(text);
    $('room-status').textContent = `${roomCode === FFA_CODE ? 'FFA 방' : `방 ${roomCode}`} · ${text}`;
  },
  onJoin(id, profile) {
    remotes.set(id, { id, ...profile, health: createHealth(), kills: 0, deaths: 0 });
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
      flash(`${other.name} 처치!`, 'kill');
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
  flash(`${shooter.name}에게 맞음`, 'kill');
  if (myHealth.deadAt !== null) {
    deaths += 1;
    room.send({ type: 'killed', by: shooter.id });
  }
  sendState();
}

// ---------- 내 옷차림 촬영 ----------

let audio = null;
function beep(freq = 880, seconds = 0.12) {
  if (!audio) return;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.frequency.value = freq;
  gain.gain.value = 0.2;
  osc.connect(gain).connect(audio.destination);
  osc.start();
  osc.stop(audio.currentTime + seconds);
}

function openCapture() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (Audio) {
    audio ??= new Audio();
    audio.resume();
  }
  enter('capture', async () => {
    await prepare('user');
    draft = { front: [], back: [], side: null, startAt: 0, endAt: 0, lastBeep: 0, note: '' };
  });
}

function startCapture(side) {
  if (!draft || draft.side) return;
  const now = performance.now();
  Object.assign(draft, { side, startAt: now + COUNTDOWN_MS, endAt: now + COUNTDOWN_MS + CAPTURE_MS, lastBeep: 0 });
  draft[side] = [];
}

function updateCapture(now) {
  if (draft.side) {
    const second = Math.ceil((draft.startAt - now) / 1000);
    if (now < draft.startAt && second !== draft.lastBeep) {
      draft.lastBeep = second;
      beep();
    }
    if (now >= draft.endAt) {
      draft.note = draft[draft.side].length ? '' : '사람이 잡히지 않았어요. 상반신 이상 보이게 다시 찍어 주세요.';
      beep(draft.note ? 220 : 1320, 0.4);
      draft.side = null;
    }
  }
  const side = draft.side === 'front' ? '앞모습' : '뒷모습';
  $('guide').textContent = !draft.side
    ? draft.note || '폰을 세워 두고 촬영을 누른 뒤 2~3걸음 물러나세요. 친구가 찍어 줄 땐 카메라를 전환하세요.'
    : now < draft.startAt
      ? `${side}: ${Math.ceil((draft.startAt - now) / 1000)}초 뒤 촬영`
      : `${side} 촬영 중… ${Math.ceil((draft.endAt - now) / 1000)}`;
  $('front').textContent = `앞모습 ${draft.front.length ? '✓' : ''}`;
  $('back').textContent = `뒷모습 ${draft.back.length ? '✓' : ''}`;
  $('front').disabled = $('back').disabled = $('flip').disabled = Boolean(draft.side);
  $('save').disabled = Boolean(draft.side) || !(draft.front.length || draft.back.length);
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
  if (now - identifiedAt < 200 || !people.length) return;
  if (mode === 'capture') {
    if (!draft.side || now < draft.startAt || draft[draft.side].length >= SAMPLES_PER_SIDE) return;
    identifiedAt = now;
    const { image, scale } = snapshot();
    const biggest = [...people].sort((a, b) => b.shape.size - a.shape.size)[0];
    const desc = describe(image, biggest.shape, scale);
    if (desc) draft[draft.side].push(desc);
  } else if (mode === 'room' && remotes.size) {
    identifiedAt = now;
    const { image, scale } = snapshot();
    identify(
      people.map((p) => ({ memory: p.memory, desc: describe(image, p.shape, scale) })),
      [...remotes.values()],
    );
  }
}

const playerOf = (person) => remotes.get(person.memory.playerId) ?? null;

// 연습 모드는 아무나 표적, 방에서는 알아본 선수만
const targetHealth = (person) => (mode === 'room' ? playerOf(person)?.health ?? null : person.health);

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

function shoot() {
  if (mode === 'capture' || myHealth.deadAt !== null) return;
  const now = performance.now();
  const result = fire(gun, now);
  if (result === 'reloading') flash('재장전 중', 'info');
  if (result !== 'fired') return;

  $('crosshair').animate([{ transform: 'scale(1.8)' }, { transform: 'scale(1)' }], 150);
  const target = aimed(now);
  if (!target) return flash('빗나감', 'info');

  if (mode === 'room') {
    const player = playerOf(target.person);
    if (!player) return flash('누구인지 확인 안 됨', 'info');
    room.sendTo(player.id, { type: 'hit', part: target.part });
    return flash(`${player.name} ${PART_NAME[target.part]} 명중`, 'hit');
  }

  const amount = damage(target.person.health, target.part, gun.weapon, now);
  if (target.person.health.deadAt !== null) {
    kills += 1;
    flash(`처치! (${target.person.id}번)`, 'kill');
  } else {
    flash(`${PART_NAME[target.part]} 명중 -${amount}`, 'hit');
  }
}

function draw() {
  const { videoWidth: w, videoHeight: h } = video;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.clearRect(0, 0, w, h);
  const unit = Math.max(w, h) / 400;

  for (const person of people) {
    const { id, shape, memory } = person;
    const player = mode === 'room' ? playerOf(person) : null;
    const health = mode === 'capture' ? null : targetHealth(person);
    const dead = health != null && health.deadAt !== null;
    ctx.strokeStyle = dead ? '#888' : mode === 'room' && !player ? '#ffd166' : '#3df5a6';
    ctx.lineWidth = unit;

    ctx.beginPath();
    shape.torso.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    for (const [a, b] of shape.limbs) {
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
    if (shape.head) {
      ctx.beginPath();
      ctx.arc(shape.head.x, shape.head.y, shape.head.r, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (mode === 'capture') continue; // 거울 화면에서는 글자를 그리지 않음

    const top = shape.head ? shape.head.y - shape.head.r : shape.torso[0].y - shape.size * 0.5;
    const cx = (shape.torso[0].x + shape.torso[1].x) / 2;
    const barW = Math.max(shape.size, unit * 30);
    const y = Math.max(unit * 12, top - unit * 8);
    if (health) {
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillRect(cx - barW / 2, y, barW, unit * 4);
      ctx.fillStyle = health.hp > 40 ? '#3df5a6' : '#ff5a5a';
      ctx.fillRect(cx - barW / 2, y, (barW * health.hp) / RULES.maxHp, unit * 4);
    }
    ctx.fillStyle = '#fff';
    ctx.font = `bold ${unit * 8}px sans-serif`;
    ctx.textAlign = 'center';
    // 닮은 정도(%)는 시험용 표시
    const percent = `${Math.round((memory.score ?? 0) * 100)}%`;
    const label = mode !== 'room' ? `${id}번` : player ? `${player.name} ${percent}` : `? ${percent}`;
    ctx.fillText(dead ? `${player?.name ?? ''} 탈락` : label, cx, y - unit * 2);
  }
}

function renderStats() {
  const inRoom = mode === 'room';
  const dead = myHealth.deadAt !== null;
  $('hp').hidden = !inRoom;
  $('hp-fill').style.width = `${(myHealth.hp / RULES.maxHp) * 100}%`;
  $('hp-text').textContent = dead ? '탈락' : Math.ceil(myHealth.hp);
  document.body.classList.toggle('dead', inRoom && dead);
  const scores = inRoom
    ? [{ name: `${me.name}(나)`, kills, deaths }, ...remotes.values()]
      .sort((a, b) => b.kills - a.kills || a.deaths - b.deaths)
      .map((p) => `${p.name}  ${p.kills}킬 ${p.deaths}데스`)
    : [`처치 ${kills}`];
  $('scores').textContent = scores.join('\n');
  $('ammo').textContent = gun.reloadUntil ? '재장전…' : `${gun.ammo} / ${gun.weapon.magazine}`;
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
  if (mode === 'capture') updateCapture(performance.now());

  draw();
  renderStats();
  $('crosshair').classList.toggle('on-target', mode !== 'capture' && Boolean(aimed(performance.now())));
  $('debug').textContent = `인식 ${people.length}명 · 초당 ${rate}회 · ${detector.delegate}`;
}

// ---------- 버튼 ----------

$('name').value = me.name;
$('name').addEventListener('change', () => { me.name = $('name').value.trim().slice(0, 10); saveMe(); });
$('register').addEventListener('click', openCapture);
$('practice').addEventListener('click', () => enter('practice', async () => {
  await prepare('environment');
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
$('ffa').addEventListener('click', () => startRoom(FFA_CODE));
$('leave').addEventListener('click', () => toLobby());

$('front').addEventListener('click', () => startCapture('front'));
$('back').addEventListener('click', () => startCapture('back'));
$('flip').addEventListener('click', () => {
  openCamera(facing === 'user' ? 'environment' : 'user').catch((error) => toLobby(error.message));
});
$('cancel').addEventListener('click', () => toLobby());
$('save').addEventListener('click', () => {
  me.samples = [...draft.front, ...draft.back];
  saveMe();
  toLobby('옷차림을 등록했어요. 이제 방에 들어가세요.');
});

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
renderLobby();
