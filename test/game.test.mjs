import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RULES, bodyShape, hitPart, createGun, fire, reload, updateGun,
  createHealth, updateHealth, damage, createTracker, track,
} from '../js/game.js';

// 정면으로 선 사람 (픽셀 좌표)
function person(dx = 0, hidden = []) {
  const pts = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
  const set = (i, x, y) => { pts[i] = { x: x + dx, y, visibility: hidden.includes(i) ? 0 : 1 }; };
  set(0, 200, 100);
  set(11, 240, 160); set(12, 160, 160);
  set(13, 270, 230); set(14, 130, 230);
  set(15, 280, 300); set(16, 120, 300);
  set(23, 225, 300); set(24, 175, 300);
  set(25, 225, 400); set(26, 175, 400);
  set(27, 225, 500); set(28, 175, 500);
  return pts;
}

test('부위별 명중 판정', () => {
  const shape = bodyShape(person());
  assert.equal(hitPart(shape, { x: 200, y: 100 }), 'head');
  assert.equal(hitPart(shape, { x: 200, y: 220 }), 'torso');
  assert.equal(hitPart(shape, { x: 225, y: 450 }), 'limb');
  assert.equal(hitPart(shape, { x: 350, y: 220 }), null);
  assert.equal(hitPart(shape, { x: 200, y: 450 }), null); // 다리 사이
});

test('가려진 부분은 맞지 않는다', () => {
  const shape = bodyShape(person(0, [23, 24, 25, 26, 27, 28]));
  assert.equal(hitPart(shape, { x: 225, y: 450 }), null);
  assert.equal(hitPart(shape, { x: 200, y: 180 }), 'torso');
  assert.equal(bodyShape(person(0, [11])), null);
});

test('탄창을 비우면 자동 재장전', () => {
  const gun = createGun();
  let now = 0;
  for (let i = 0; i < RULES.weapon.magazine; i++) {
    assert.equal(fire(gun, now), 'fired');
    now += RULES.weapon.fireIntervalMs;
  }
  assert.equal(fire(gun, now), 'reloading');
  updateGun(gun, now + RULES.weapon.reloadMs);
  assert.equal(gun.ammo, RULES.weapon.magazine);
  assert.equal(reload(gun, now + RULES.weapon.reloadMs), false);
});

test('연사 간격', () => {
  const gun = createGun();
  assert.equal(fire(gun, 1000), 'fired');
  assert.equal(fire(gun, 1001), 'cooldown');
});

test('피해, 자연회복, 탈락 후 부활', () => {
  const h = createHealth();
  assert.equal(damage(h, 'head', RULES.weapon, 0), 40);
  updateHealth(h, RULES.regenDelayMs - 1);
  assert.equal(h.hp, 60);
  updateHealth(h, RULES.regenDelayMs + 2000);
  assert.equal(Math.round(h.hp), 80);

  for (let i = 0; i < 5; i++) damage(h, 'torso', RULES.weapon, 8000);
  assert.equal(h.hp, 0);
  assert.equal(damage(h, 'torso', RULES.weapon, 8100), 0);
  updateHealth(h, 8000 + RULES.respawnMs);
  assert.equal(h.hp, RULES.maxHp);
});

test('움직여도 같은 번호를 유지하고, 새 사람은 새 번호', () => {
  const tracker = createTracker();
  const first = track(tracker, [bodyShape(person()), bodyShape(person(600))], 0);
  const next = track(tracker, [bodyShape(person(620)), bodyShape(person(15))], 100);
  assert.deepEqual(next.map((p) => p.id), [first[1].id, first[0].id]);
  assert.equal(next[1].health, first[0].health);
  const later = track(tracker, [bodyShape(person())], 5000);
  assert.equal(later[0].id, 3);
});
