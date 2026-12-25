// 카메라, 화면, 버튼을 게임 규칙과 연결합니다.
import {
  RULES, toPixels, bodyShape, hitPart, createGun, updateGun, reload, fire,
  updateHealth, damage, createTracker, track, createHealth,
} from './game.js';
import { createDetector } from './detector.js';
import { describe, identify, similarity } from './appearance.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('overlay');
const ctx = canvas.getContext('2d');
const cropCanvas = document.createElement('canvas');

const SCOPE_ZOOM = 2.5;
const PART_NAME = { head: '머리', torso: '몸통', limb: '팔다리' };

const gun = createGun();
const tracker = createTracker();
let detector = null;
let people = [];
let detectedAt = 0;
let lastVideoTime = -1;
let scoped = false;
let kills = 0;
let frames = 0;
let rate = 0;
let rateSince = 0;

// ---------- 선수 등록 정보 (옷 색 숫자만 이 폰에 저장) ----------
const STORE_KEY = 'ar-fps-players';
const MAX_PLAYERS = 3;
const CAPTURE_MS = 4000;
const sampleCanvas = document.createElement('canvas');
const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
let players = loadPlayers();
let identifiedAt = 0;
let draft = null; // 등록 중인 선수

function loadPlayers() {
  try {
    const list = JSON.parse(localStorage.getItem(STORE_KEY)) ?? [];
    return list.map((p) => ({ ...p, health: createHealth() }));
  } catch {
    return [];
  }
}

function savePlayers() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(players.map(({ id, name, samples }) => ({ id, name, samples }))));
  } catch { /* 저장이 막힌 브라우저에서는 새로고침 전까지만 유지 */ }
}

const playerOf = (person) => players.find((p) => p.id === person.memory.playerId) ?? null;

// 등록한 선수가 없으면 1단계처럼 아무나 연습 표적
const targetHealth = (person) => (players.length ? playerOf(person)?.health ?? null : person.health);

function snapshot() {
  const scale = 320 / Math.max(video.videoWidth, video.videoHeight);
  sampleCanvas.width = Math.round(video.videoWidth * scale);
  sampleCanvas.height = Math.round(video.videoHeight * scale);
  sampleCtx.drawImage(video, 0, 0, sampleCanvas.width, sampleCanvas.height);
  return { image: sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height), scale };
}

// 0.2초마다: 옷 색을 읽어 누구인지 판단하고, 등록 중이면 샘플 수집
function recognize(now) {
  if (now - identifiedAt < 200 || !people.length || (!players.length && !draft)) return;
  identifiedAt = now;
  const { image, scale } = snapshot();

  if (draft?.until) {
    const subject = subjectAtCenter();
    const desc = subject && describe(image, subject.shape, scale);
    if (desc) draft.samples.push(desc);
  }
  identify(people.map((p) => ({ memory: p.memory, desc: describe(image, p.shape, scale) })), players);
}

// 등록 대상: 조준점에 있는 사람, 없으면 가장 크게 보이는 사람
function subjectAtCenter() {
  const center = { x: video.videoWidth / 2, y: video.videoHeight / 2 };
  const bySize = [...people].sort((a, b) => b.shape.size - a.shape.size);
  return bySize.find((p) => hitPart(p.shape, center)) ?? bySize[0] ?? null;
}

if (/KAKAOTALK|Instagram|FBAN|FBAV|NAVER|Line\//i.test(navigator.userAgent)) {
  $('inapp').hidden = false;
}

function cameraErrorMessage(error) {
  if (error.name === 'NotAllowedError') return '카메라 권한이 거부됐어요. 브라우저 설정에서 카메라를 허용한 뒤 새로고침해 주세요.';
  if (error.name === 'NotFoundError') return '카메라를 찾지 못했어요.';
  if (error.name === 'NotReadableError') return '다른 앱이 카메라를 쓰고 있어요. 그 앱을 닫고 다시 시도해 주세요.';
  return `카메라를 열지 못했어요: ${error.message}`;
}

$('start').addEventListener('click', async () => {
  $('start').disabled = true;
  const status = $('status');
  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('이 브라우저에서는 카메라를 쓸 수 없어요. https 주소를 Safari나 Chrome에서 열어 주세요.');
    }
    status.textContent = '카메라를 여는 중…';
    video.srcObject = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    }).catch((error) => { throw new Error(cameraErrorMessage(error)); });
    await video.play();

    status.textContent = '사람 인식 모델을 받는 중… (처음엔 조금 걸려요)';
    detector = await createDetector().catch((error) => {
      throw new Error(`인식 모델을 불러오지 못했어요. 인터넷 연결을 확인해 주세요. (${error.message || error})`);
    });

    $('menu').hidden = true;
    $('hud').hidden = false;
    requestAnimationFrame(loop);
  } catch (error) {
    status.textContent = error.message;
    video.srcObject?.getTracks().forEach((t) => t.stop());
    $('start').disabled = false;
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && video.srcObject) video.play().catch(() => {});
});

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

function flash(text, kind) {
  const el = $('message');
  el.textContent = text;
  el.className = kind;
  el.getAnimations().forEach((a) => a.cancel());
  el.animate([{ opacity: 1 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }], { duration: 700, fill: 'forwards' });
}

function shoot() {
  if (draft) return;
  const now = performance.now();
  const result = fire(gun, now);
  if (result === 'reloading') flash('재장전 중', 'info');
  if (result !== 'fired') return;

  $('crosshair').animate([{ transform: 'scale(1.8)' }, { transform: 'scale(1)' }], 150);
  const target = aimed(now);
  if (!target) return flash('빗나감', 'info');

  const health = targetHealth(target.person);
  if (!health) return flash('누구인지 확인 안 됨', 'info');

  const amount = damage(health, target.part, gun.weapon, now);
  if (health.deadAt !== null) {
    kills += 1;
    flash(`처치! (${playerOf(target.person)?.name ?? `${target.person.id}번`})`, 'kill');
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
    const player = playerOf(person);
    const health = targetHealth(person);
    const dead = health != null && health.deadAt !== null;
    const unknown = health === null;
    ctx.strokeStyle = dead ? '#888' : unknown ? '#ffd166' : '#3df5a6';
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

    // 머리 위 체력 막대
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
    const label = !players.length ? `${id}번` : player ? `${player.name} ${percent}` : `? ${percent}`;
    ctx.fillText(dead ? `${player?.name ?? ''} 탈락` : label, cx, y - unit * 2);
  }
}

function loop(now) {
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
  players.forEach((p) => updateHealth(p.health, now));
  recognize(now);
  if (draft) updateDraft(now);

  draw();
  $('crosshair').classList.toggle('on-target', Boolean(aimed(now)));
  $('debug').textContent = `인식 ${people.length}명 · 초당 ${rate}회 · ${detector.delegate}`;
  $('ammo').textContent = gun.reloadUntil ? '재장전…' : `${gun.ammo} / ${gun.weapon.magazine}`;
  $('kills').textContent = `처치 ${kills}`;
}

$('fire').addEventListener('pointerdown', shoot);
$('reload').addEventListener('click', () => reload(gun, performance.now()));
$('scope').addEventListener('click', () => {
  scoped = !scoped;
  document.body.classList.toggle('scoped', scoped);
  $('scope').setAttribute('aria-pressed', String(scoped));
});
document.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- 선수 등록 화면 ----------

function renderPlayerButton() {
  $('register').textContent = `선수 등록 (${players.length}/${MAX_PLAYERS})`;
}

function openRegister() {
  const used = new Set(players.map((p) => p.id));
  const id = [1, 2, 3].find((n) => !used.has(n));
  draft = { id, samples: [], front: 0, back: 0, until: 0, side: null, note: '' };
  $('bottom').hidden = true;
  $('register').hidden = true;
  $('panel').hidden = false;
}

function closeRegister() {
  draft = null;
  $('bottom').hidden = false;
  $('register').hidden = false;
  $('panel').hidden = true;
  renderPlayerButton();
}

function startCapture(side) {
  if (!draft?.id || draft.until) return;
  draft.side = side;
  draft.before = draft.samples.length;
  draft.until = performance.now() + CAPTURE_MS;
}

function updateDraft(now) {
  if (draft.until && now >= draft.until) {
    const got = draft.samples.length - draft.before;
    draft[draft.side] += got;
    draft.note = got ? '' : '사람이 잡히지 않았어요. 상반신이 보이게 다시 찍어 주세요.';
    draft.until = 0;
    const twin = players.find((p) => draft.samples.some((s) => p.samples.some((t) => similarity(s, t) > 0.85)));
    if (twin) draft.note = `${twin.name}와 옷 색이 비슷해서 헷갈릴 수 있어요.`;
  }
  const full = !draft.id;
  $('guide').textContent = full
    ? '3명이 모두 등록됐어요. 새로 하려면 전체 삭제를 눌러 주세요.'
    : draft.until
      ? `선수${draft.id} 촬영 중… ${Math.ceil((draft.until - now) / 1000)}초 (조금씩 움직여도 돼요)`
      : draft.note || `선수${draft.id}를 조준점에 맞추고 앞모습, 뒷모습을 차례로 찍어 주세요.`;
  $('front').textContent = `앞모습 ${draft.front ? '✓' : ''}`;
  $('back').textContent = `뒷모습 ${draft.back ? '✓' : ''}`;
  $('front').disabled = $('back').disabled = full || Boolean(draft.until);
  $('save').disabled = full || Boolean(draft.until) || !draft.samples.length;
}

$('register').addEventListener('click', openRegister);
$('front').addEventListener('click', () => startCapture('front'));
$('back').addEventListener('click', () => startCapture('back'));
$('cancel').addEventListener('click', closeRegister);
$('save').addEventListener('click', () => {
  players.push({ id: draft.id, name: `선수${draft.id}`, samples: draft.samples.slice(-40), health: createHealth() });
  savePlayers();
  people.forEach((p) => { p.memory.scores = {}; });
  closeRegister();
});
$('clear').addEventListener('click', () => {
  players = [];
  savePlayers();
  people.forEach((p) => { p.memory.scores = {}; p.memory.playerId = null; });
  closeRegister();
});
renderPlayerButton();
