// 게임 규칙만 담은 파일 (카메라·화면과 무관해서 따로 검사할 수 있어요)

// 숫자를 바꾸면 게임 밸런스가 바뀝니다.
export const RULES = {
  maxHp: 100,
  regenDelayMs: 5000,   // 이 시간 동안 안 맞으면 회복 시작
  regenPerSec: 10,
  respawnMs: 3000,
  weapon: {
    name: '권총',
    damage: 20,
    headMultiplier: 2,
    magazine: 12,
    reloadMs: 1500,
    fireIntervalMs: 300,
  },
};

// ---------- 명중 판정 ----------

const VISIBLE = 0.5;

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const seen = (p) => p && (p.visibility ?? 1) >= VISIBLE;

function distToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function insidePolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

// MediaPipe의 0~1 좌표를 영상 픽셀 좌표로 바꿉니다.
export function toPixels(landmarks, width, height) {
  return landmarks.map((p) => ({ x: p.x * width, y: p.y * height, visibility: p.visibility }));
}

// 관절 점들로부터 머리·몸통·팔다리의 모양을 만듭니다. 보이지 않는 부분은 제외해요.
export function bodyShape(pts) {
  const [ls, rs, lh, rh] = [pts[11], pts[12], pts[23], pts[24]];
  if (!seen(ls) || !seen(rs)) return null;

  const shoulderW = dist(ls, rs);
  const hipsSeen = seen(lh) && seen(rh);
  const torsoLen = hipsSeen ? dist(mid(ls, rs), mid(lh, rh)) : shoulderW;
  const size = Math.max(shoulderW, torsoLen * 0.6); // 옆모습이면 어깨가 좁아 보여서 보정

  const head = seen(pts[0]) ? { x: pts[0].x, y: pts[0].y, r: size * 0.32 } : null;

  // 골반이 가려졌으면 어깨 아래 조금만 몸통으로 인정 (엄폐)
  const torso = hipsSeen
    ? [ls, rs, rh, lh]
    : [ls, rs, { x: rs.x, y: rs.y + size * 0.5 }, { x: ls.x, y: ls.y + size * 0.5 }];

  const limbs = [[11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28]]
    .filter(([a, b]) => seen(pts[a]) && seen(pts[b]))
    .map(([a, b]) => [pts[a], pts[b]]);

  const thighs = [[23, 25], [24, 26]]
    .filter(([a, b]) => seen(pts[a]) && seen(pts[b]))
    .map(([a, b]) => [pts[a], pts[b]]);

  return { head, torso, limbs, thighs, size };
}

// 조준점이 어느 부위에 있는지: 'head' | 'torso' | 'limb' | null
export function hitPart(shape, point) {
  if (!shape) return null;
  if (shape.head && dist(point, shape.head) <= shape.head.r) return 'head';
  const { torso, limbs, size } = shape;
  const nearTorsoEdge = torso.some((a, i) => distToSegment(point, a, torso[(i + 1) % torso.length]) <= size * 0.12);
  if (insidePolygon(point, torso) || nearTorsoEdge) return 'torso';
  if (limbs.some(([a, b]) => distToSegment(point, a, b) <= size * 0.14)) return 'limb';
  return null;
}

// ---------- 총 ----------

export function createGun(weapon = RULES.weapon) {
  return { weapon, ammo: weapon.magazine, reloadUntil: 0, nextShotAt: 0 };
}

export function updateGun(gun, now) {
  if (gun.reloadUntil && now >= gun.reloadUntil) {
    gun.ammo = gun.weapon.magazine;
    gun.reloadUntil = 0;
  }
}

export function reload(gun, now) {
  updateGun(gun, now);
  if (gun.reloadUntil || gun.ammo === gun.weapon.magazine) return false;
  gun.reloadUntil = now + gun.weapon.reloadMs;
  return true;
}

// 'fired' | 'reloading' | 'cooldown'
export function fire(gun, now) {
  updateGun(gun, now);
  if (gun.reloadUntil) return 'reloading';
  if (now < gun.nextShotAt) return 'cooldown';
  gun.ammo -= 1;
  gun.nextShotAt = now + gun.weapon.fireIntervalMs;
  if (gun.ammo <= 0) reload(gun, now); // 다 쏘면 자동 재장전
  return 'fired';
}

// ---------- 체력 ----------

export function createHealth() {
  return { hp: RULES.maxHp, lastHitAt: -Infinity, deadAt: null, updatedAt: null };
}

export function updateHealth(h, now) {
  const last = h.updatedAt ?? now;
  h.updatedAt = now;
  if (h.deadAt !== null) {
    if (now - h.deadAt >= RULES.respawnMs) {
      h.hp = RULES.maxHp;
      h.deadAt = null;
    }
    return;
  }
  const regenStart = h.lastHitAt + RULES.regenDelayMs;
  const elapsed = now - Math.max(last, regenStart);
  if (elapsed > 0) h.hp = Math.min(RULES.maxHp, h.hp + (elapsed / 1000) * RULES.regenPerSec);
}

export function damage(h, part, weapon, now) {
  updateHealth(h, now);
  if (h.deadAt !== null) return 0;
  const amount = weapon.damage * (part === 'head' ? weapon.headMultiplier : 1);
  h.hp = Math.max(0, h.hp - amount);
  h.lastHitAt = now;
  if (h.hp === 0) h.deadAt = now;
  return amount;
}

// ---------- 추적: 같은 사람에게 같은 번호와 체력을 유지 ----------

const FORGET_MS = 1500;

export function createTracker() {
  return { nextId: 1, tracks: [] };
}

// shapes: 이번 화면에서 찾은 사람들. 반환값은 [{ id, health, shape }]
export function track(tracker, shapes, now) {
  tracker.tracks = tracker.tracks.filter((t) => now - t.seenAt <= FORGET_MS);
  const centers = shapes.map((s) => mid(s.torso[0], s.torso[1]));

  // 가까운 짝부터 연결
  const pairs = [];
  shapes.forEach((s, i) => {
    tracker.tracks.forEach((t) => {
      const d = dist(centers[i], t.center);
      if (d <= Math.max(s.size, t.size) * 1.5) pairs.push({ i, t, d });
    });
  });
  pairs.sort((a, b) => a.d - b.d);

  const assigned = new Map();
  const used = new Set();
  for (const { i, t } of pairs) {
    if (!assigned.has(i) && !used.has(t)) {
      assigned.set(i, t);
      used.add(t);
    }
  }

  return shapes.map((shape, i) => {
    let t = assigned.get(i);
    if (!t) {
      t = { id: tracker.nextId++, health: createHealth() };
      tracker.tracks.push(t);
    }
    t.center = centers[i];
    t.size = shape.size;
    t.seenAt = now;
    return { id: t.id, health: t.health, shape, memory: t };
  });
}
