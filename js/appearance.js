// 옷 색으로 누구인지 구분하는 부분. 사진은 저장하지 않고 "색 비율"(숫자)만 사용합니다.

export const MATCH = {
  min: 0.62,     // 이 점수(0~1)보다 낮으면 '?'
  margin: 0.07,  // 2등과 이만큼 차이가 안 나면 '?'
  smooth: 0.35,  // 새 점수를 반영하는 비율 (깜빡임 방지)
};

const BINS = 28; // 검정·진회색·연회색·흰색 4칸 + 색상 12종 × 진하기 2단계

export function colorBin(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const v = max / 255;
  const s = max ? (max - min) / max : 0;
  if (v < 0.2) return 0;
  if (s < 0.22) return v < 0.45 ? 1 : v < 0.7 ? 2 : 3;

  const d = max - min;
  let h;
  if (max === r) h = ((g - b) / d + 6) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  // 빨강처럼 칸 경계에 걸치는 색이 흔들리지 않게 반 칸 밀어서 나눕니다
  const hue = Math.floor((h * 2 + 0.5) % 12);
  return 4 + hue * 2 + (s < 0.55 ? 0 : 1);
}

function insidePolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

// image: { data, width, height } (canvas의 getImageData 결과)
function histogram(image, polygons) {
  const hist = new Array(BINS).fill(0);
  let count = 0;
  for (const poly of polygons) {
    const xs = poly.map((p) => p.x);
    const ys = poly.map((p) => p.y);
    const x0 = Math.max(0, Math.floor(Math.min(...xs)));
    const x1 = Math.min(image.width - 1, Math.ceil(Math.max(...xs)));
    const y0 = Math.max(0, Math.floor(Math.min(...ys)));
    const y1 = Math.min(image.height - 1, Math.ceil(Math.max(...ys)));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (!insidePolygon(x, y, poly)) continue;
        const i = (y * image.width + x) * 4;
        hist[colorBin(image.data[i], image.data[i + 1], image.data[i + 2])] += 1;
        count += 1;
      }
    }
  }
  return count >= 30 ? hist.map((n) => Math.round((n / count) * 1000) / 1000) : null;
}

// 배경이 섞이지 않게 가운데 쪽으로 줄이기
function shrink(poly, ratio) {
  const cx = poly.reduce((s, p) => s + p.x, 0) / poly.length;
  const cy = poly.reduce((s, p) => s + p.y, 0) / poly.length;
  return poly.map((p) => ({ x: cx + (p.x - cx) * ratio, y: cy + (p.y - cy) * ratio }));
}

// 다리 뼈대를 폭이 있는 띠 모양으로
function band([a, b], half) {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const nx = (-(b.y - a.y) / len) * half;
  const ny = ((b.x - a.x) / len) * half;
  return [
    { x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny },
    { x: b.x - nx, y: b.y - ny }, { x: a.x - nx, y: a.y - ny },
  ];
}

// 한 사람의 상의·하의 색 요약. scale: 영상 좌표 → 분석용 작은 그림 좌표
export function describe(image, shape, scale) {
  const small = (p) => ({ x: p.x * scale, y: p.y * scale });
  const torso = histogram(image, [shrink(shape.torso.map(small), 0.75)]);
  if (!torso) return null;
  const legs = shape.thighs.length
    ? histogram(image, shape.thighs.map((t) => band(t.map(small), shape.size * scale * 0.1)))
    : null;
  return { torso, legs };
}

// 두 색 요약이 얼마나 닮았는지 (0~1)
export function similarity(a, b) {
  const same = (x, y) => Math.min(1, x.reduce((sum, v, i) => sum + Math.sqrt(v * y[i]), 0));
  const torso = same(a.torso, b.torso);
  return a.legs && b.legs ? torso * 0.65 + same(a.legs, b.legs) * 0.35 : torso;
}

// 등록해 둔 여러 장 중 가장 닮은 3장의 평균
export function matchScore(desc, samples) {
  const best = samples.map((s) => similarity(desc, s)).sort((a, b) => b - a).slice(0, 3);
  return best.length ? best.reduce((a, b) => a + b, 0) / best.length : 0;
}

/**
 * 화면 속 사람들에게 선수를 배정합니다.
 * entries: [{ memory, desc }] — memory는 그 사람을 추적하는 동안 유지되는 객체
 * 결과는 memory.playerId (모르면 null), memory.score 에 기록됩니다.
 */
export function identify(entries, players) {
  const pairs = [];
  for (const { memory, desc } of entries) {
    memory.scores ??= {};
    if (desc) {
      for (const p of players) {
        const score = matchScore(desc, p.samples);
        const old = memory.scores[p.id];
        memory.scores[p.id] = old === undefined ? score : old + (score - old) * MATCH.smooth;
      }
    }
    const ranked = players
      .map((p) => ({ id: p.id, score: memory.scores[p.id] ?? 0 }))
      .sort((a, b) => b.score - a.score);
    memory.score = ranked[0]?.score ?? 0;
    if (ranked[0] && ranked[0].score >= MATCH.min && ranked[0].score - (ranked[1]?.score ?? 0) >= MATCH.margin) {
      pairs.push({ memory, id: ranked[0].id, score: ranked[0].score });
    }
    memory.playerId = null;
  }
  // 한 선수가 두 명에게 붙지 않도록 점수 높은 순서로 배정
  const taken = new Set();
  for (const { memory, id } of pairs.sort((a, b) => b.score - a.score)) {
    if (!taken.has(id)) {
      memory.playerId = id;
      taken.add(id);
    }
  }
}
