import test from 'node:test';
import assert from 'node:assert/strict';
import { colorBin, describe, identify, similarity } from '../js/appearance.js';

// 상의·하의 색을 지정해 가짜 화면 만들기
function scene(top, bottom) {
  const width = 100;
  const height = 200;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([...(i < width * 100 ? top : bottom), 255], i * 4);
  return { data, width, height };
}
const shape = {
  torso: [{ x: 30, y: 40 }, { x: 70, y: 40 }, { x: 65, y: 95 }, { x: 35, y: 95 }],
  thighs: [[{ x: 40, y: 110 }, { x: 40, y: 160 }], [{ x: 60, y: 110 }, { x: 60, y: 160 }]],
  size: 40,
};
const look = (top, bottom) => describe(scene(top, bottom), shape, 1);

const RED = [200, 30, 40];
const BLUE = [30, 60, 200];
const BLACK = [15, 15, 15];
const red = { id: 1, samples: [look(RED, BLACK)] };
const blue = { id: 2, samples: [look(BLUE, BLACK)] };

test('색 분류', () => {
  assert.equal(colorBin(10, 10, 10), 0);
  assert.equal(colorBin(240, 240, 240), 3);
  assert.equal(colorBin(220, 20, 30), colorBin(220, 30, 20)); // 빨강 경계
});

test('조명이 조금 어두워져도 같은 옷은 닮음', () => {
  assert.ok(similarity(look(RED, BLACK), look([160, 24, 32], BLACK)) > 0.95);
  assert.ok(similarity(look(RED, BLACK), look(BLUE, BLACK)) < 0.5);
});

test('선수를 구분하고 낯선 사람은 ?', () => {
  const entries = [look(BLUE, BLACK), look(RED, BLACK), look([40, 180, 60], [240, 240, 240])]
    .map((desc) => ({ memory: {}, desc }));
  identify(entries, [red, blue]);
  assert.deepEqual(entries.map((e) => e.memory.playerId), [2, 1, null]);
});

test('옷이 똑같은 두 선수는 확정하지 않는다', () => {
  const memory = {};
  identify([{ memory, desc: look(RED, BLACK) }], [red, { id: 2, samples: red.samples }]);
  assert.equal(memory.playerId, null);
});

test('한 선수가 두 사람에게 붙지 않는다', () => {
  const entries = [look(RED, BLACK), look(RED, BLACK)].map((desc) => ({ memory: {}, desc }));
  identify(entries, [red]);
  assert.equal(entries.filter((e) => e.memory.playerId === 1).length, 1);
});

test('작게 보여 색을 못 읽으면 건너뜀', () => {
  assert.equal(describe(scene(RED, BLACK), shape, 0.05), null);
});

test('1대1: 지정한 상대만 인정하고 바지 색만 같은 행인은 제외', () => {
  const target = { id: 'target', samples: [look(RED, BLACK)] };
  const entries = [look([160, 24, 32], BLACK), look(BLUE, BLACK), look([240, 240, 240], BLACK)]
    .map((desc) => ({ memory: {}, desc }));
  identify(entries, [target]);
  assert.deepEqual(entries.map((e) => e.memory.playerId), ['target', null, null]);
});
