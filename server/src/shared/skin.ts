/* ================================================================
 * 국소 피부 표현 분석 (skin-presentation-1.0.0) — 순수 모듈
 *
 * 배경(실사용 피드백): 붉은기·잡티가 있는데도 피부톤 균일도가
 * 96점으로 나왔다. 원인 감사 결과:
 * 1. 기존 균일도는 볼 ROI의 MAD 기반 robust dispersion이라, 면적의
 *    절반 미만을 차지하는 국소 붉은기·잡티는 중앙값·MAD를 거의
 *    움직이지 않는다.
 * 2. ROI 통계가 중앙값에서 Lab 거리 18을 넘는 픽셀을 outlier로
 *    제거해, 정작 붉은 영역이 통계에서 삭제됐다.
 * 3. 붉은기(redness) feature는 개인 기준선 대비 컨디션에만 쓰이고
 *    현재 외형 점수에는 전혀 반영되지 않았다.
 * 4. mapping(mu=-6.5, sigma=2.2, p^0.45)이 dispersion 약 2에서
 *    이미 96점으로 포화됐다.
 *
 * 이 모듈은 전역 평균이 아니라 국소 대비를 측정한다.
 * - 피부를 여러 영역(region)과 작은 patch로 나누고, 각 픽셀의
 *   CIELAB 값을 주변 patch들의 중앙값(local reference)과 비교한다.
 * - rednessResidual = a*(x) - localReferenceA*(x)
 * - 국소 색상 잔차 크기로 잡티 후보 영역을 측정한다.
 * 전역 톤 균일도(U)는 기존 feature를 그대로 쓰고, 종합 피부 표현
 * 점수 S는 shared/scoring.ts가 U/R/B/T/L 하위 점수를 generalized
 * mean으로 결합한다. 전역 균일도가 높으면서 국소 붉은기가 있는
 * 경우 U는 높게, R·S는 낮게 나오는 것이 의도된 동작이다.
 *
 * 한계: 단일 사진으로 여드름·피부 질환을 진단하지 않는다. 블러셔,
 * 자연스러운 혈색, 조명 색상, 화이트밸런스와 국소 붉은기를 완전히
 * 구분할 수 없으므로 reliability 상한을 두고, 사용자 피드백에서는
 * "붉은 영역", "잡티처럼 보이는 국소 색상 차이"로만 설명한다.
 * threshold는 실측 calibration 전 초기 실험값이다.
 * ================================================================ */

export interface SkinSample {
  L: number;
  a: number;
  b: number;
  /** 영역 식별자 (forehead/cheekLeft/cheekRight/nose/chin 등) */
  region: string;
  /** 정규화 좌표계(양안 거리=1) 위치 — patch 분할용 */
  x: number;
  y: number;
}

export interface SkinRegionMetrics {
  region: string;
  sampleCount: number;
  rednessAreaRatio: number;
  blemishAreaRatio: number;
  medianA: number;
}

export interface SkinLocalMetrics {
  /** 유효 피부 샘플 수 */
  sampleCount: number;
  /** 샘플이 확보된 영역 수 */
  regionCount: number;
  /** rednessResidual > threshold 인 유효 샘플 비율 0..1 */
  rednessAreaRatio: number;
  /** rednessResidual 상위 5% 분위수 (CIELAB a* 단위) */
  rednessIntensityP95: number;
  /** rednessResidual 평균 초과분 (threshold 이상 부분만) */
  rednessMeanExcess: number;
  /** 국소 색상 잔차가 큰 잡티 후보 샘플 비율 0..1 */
  blemishAreaRatio: number;
  /** 잡티 후보가 몰린 patch 비율 0..1 (공간 응집도) */
  blemishPatchRatio: number;
  /** 가장 큰 연결 잡티 patch 덩어리 비율 0..1 */
  largestBlemishComponentRatio: number;
  perRegion: SkinRegionMetrics[];
}

export const SKIN_ANALYSIS_CONFIG = {
  version: "skin-presentation-1.0.0",
  /** patch 한 변 (정규화 좌표, 양안 거리=1 기준) */
  patchSize: 0.055,
  /** local reference 계산에 필요한 patch 최소 샘플 */
  patchMinSamples: 6,
  /** 붉은기 후보 threshold (a* 잔차) — 초기 실험값 */
  rednessThreshold: 4,
  /** 잡티 후보 threshold (가중 국소 색상 잔차) — 초기 실험값 */
  blemishThreshold: 7.0,
  /** patch를 잡티 patch로 볼 후보 비율 하한 */
  blemishPatchCandidateFrac: 0.3,
  /** 분석에 필요한 최소 유효 샘플 */
  minSamples: 120,
} as const;

function medianOf(values: number[]): number {
  const finite = values.filter((v) => Number.isFinite(v));
  if (!finite.length) return NaN;
  const s = finite.slice().sort((p, q) => p - q);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] ?? NaN) : ((s[mid - 1] ?? NaN) + (s[mid] ?? NaN)) / 2;
}

function quantileOf(sortedAsc: number[], q: number): number {
  if (!sortedAsc.length) return NaN;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor(sortedAsc.length * q)));
  return sortedAsc[idx] ?? NaN;
}

interface Patch {
  key: string;
  gx: number;
  gy: number;
  samples: SkinSample[];
  medianL: number;
  medianA: number;
  medianB: number;
}

/**
 * 피부 샘플에서 국소 붉은기·잡티 지표를 계산한다.
 * 샘플이 부족하면 null (측정 불가 — 100점 처리 금지).
 *
 * local reference: 같은 patch를 제외한 3x3 이웃 patch 중앙값들의
 * 중앙값. 이웃이 부족하면 해당 영역 전체 중앙값으로 fallback한다.
 * 전역 색상 이동(화이트밸런스·조명 색)은 잔차에서 상쇄된다.
 * 단, 넓은 붉은 영역 내부는 이웃도 붉어 국소 잔차가 사라지므로
 * 개인 피부 전체 중앙값 대비 편차(0.75배 감쇠)와 max로 결합한다.
 * 블러셔·혈색처럼 넓고 대칭적인 붉은기도 이 경로로 검출될 수
 * 있어 reliability 상한과 한계 문구로 다룬다 (구분 불가 명시).
 */
export function analyzeSkinSamples(
  samples: SkinSample[],
  config: typeof SKIN_ANALYSIS_CONFIG = SKIN_ANALYSIS_CONFIG,
): SkinLocalMetrics | null {
  if (
    !Number.isFinite(config.patchSize) || config.patchSize <= 0 ||
    !Number.isFinite(config.rednessThreshold) ||
    !Number.isFinite(config.blemishThreshold) ||
    !Number.isFinite(config.minSamples) || config.minSamples <= 0
  ) {
    return null;
  }
  const valid = samples.filter(
    (s) =>
      Number.isFinite(s.L) && Number.isFinite(s.a) && Number.isFinite(s.b) &&
      Number.isFinite(s.x) && Number.isFinite(s.y) &&
      typeof s.region === "string" && s.region.length > 0 &&
      s.L >= 12 && s.L <= 93 &&
      Math.abs(s.a) <= 128 && Math.abs(s.b) <= 128,
  );
  if (valid.length < config.minSamples) return null;

  const patchMap = new Map<string, Patch>();
  for (const s of valid) {
    const gx = Math.floor(s.x / config.patchSize);
    const gy = Math.floor(s.y / config.patchSize);
    const key = `${gx},${gy}`;
    let patch = patchMap.get(key);
    if (!patch) {
      patch = { key, gx, gy, samples: [], medianL: NaN, medianA: NaN, medianB: NaN };
      patchMap.set(key, patch);
    }
    patch.samples.push(s);
  }
  const patches = [...patchMap.values()].filter(
    (p) => p.samples.length >= config.patchMinSamples,
  );
  if (patches.length < 8) return null;
  for (const p of patches) {
    p.medianL = medianOf(p.samples.map((s) => s.L));
    p.medianA = medianOf(p.samples.map((s) => s.a));
    p.medianB = medianOf(p.samples.map((s) => s.b));
  }
  const patchByKey = new Map(patches.map((p) => [p.key, p]));

  // 영역별 전체 중앙값 (이웃 부족 시 fallback reference)
  const regionSamples = new Map<string, SkinSample[]>();
  for (const s of valid) {
    const arr = regionSamples.get(s.region) ?? [];
    arr.push(s);
    regionSamples.set(s.region, arr);
  }
  const regionMedian = new Map<string, { L: number; a: number; b: number }>();
  for (const [region, arr] of regionSamples) {
    regionMedian.set(region, {
      L: medianOf(arr.map((s) => s.L)),
      a: medianOf(arr.map((s) => s.a)),
      b: medianOf(arr.map((s) => s.b)),
    });
  }

  const globalMedian = {
    L: medianOf(valid.map((s) => s.L)),
    a: medianOf(valid.map((s) => s.a)),
    b: medianOf(valid.map((s) => s.b)),
  };

  const rednessResiduals: number[] = [];
  let redCount = 0;
  let redExcessSum = 0;
  let blemishCount = 0;
  let total = 0;
  const perRegionAgg = new Map<
    string,
    { n: number; red: number; blemish: number; aValues: number[] }
  >();
  const blemishPatchKeys = new Set<string>();

  for (const patch of patches) {
    // local reference: 이웃 patch 중앙값들의 중앙값 (자기 patch 제외 —
    // 국소 이상이 자기 reference를 끌어올려 희석되는 것을 막는다)
    const neighborMedians: { L: number; a: number; b: number }[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const n = patchByKey.get(`${patch.gx + dx},${patch.gy + dy}`);
        if (n) neighborMedians.push({ L: n.medianL, a: n.medianA, b: n.medianB });
      }
    }
    let patchBlemish = 0;
    for (const s of patch.samples) {
      const ref =
        neighborMedians.length >= 3
          ? {
              L: medianOf(neighborMedians.map((m) => m.L)),
              a: medianOf(neighborMedians.map((m) => m.a)),
              b: medianOf(neighborMedians.map((m) => m.b)),
            }
          : (regionMedian.get(s.region) ?? { L: s.L, a: s.a, b: s.b });
      const redResidual = Math.max(
        s.a - ref.a,
        0.75 * (s.a - globalMedian.a),
      );
      rednessResiduals.push(redResidual);
      // 국소 색상 잔차: 명도 차이는 조명 경계 영향이 커서 가중을 낮춘다
      const dLLocal = s.L - ref.L;
      const dL = Math.min(
        dLLocal,
        Math.min(0, 0.5 * (s.L - globalMedian.L)),
      );
      const da = Math.max(s.a - ref.a, 0.75 * (s.a - globalMedian.a));
      const db = s.b - ref.b;
      const colorResidual = Math.sqrt(0.36 * dL * dL + da * da + db * db);
      const isRed = redResidual > config.rednessThreshold;
      // 잡티 후보: 색상 잔차가 크고, 붉어지거나 어두워지는 방향일 때.
      // 밝아지는 방향(광택·하이라이트)은 shine 지표가 따로 담당한다.
      // 어두워지며 붉어지는 국소 패치는 잡티 후보다. isRed라는 이유만으로
      // 제외하면 붉은기 지표에만 잡히고 잡티 면적이 0이 된다. 반대로
      // 명도 변화 없는 순수 붉은 패치는 붉은기 지표가 담당한다.
      const isBlemish =
        colorResidual > config.blemishThreshold &&
        (dL < -5 || (!isRed && da > 2.5));
      total++;
      if (isRed) {
        redCount++;
        redExcessSum += redResidual - config.rednessThreshold;
      }
      if (isBlemish) {
        blemishCount++;
        patchBlemish++;
      }
      const agg = perRegionAgg.get(s.region) ?? { n: 0, red: 0, blemish: 0, aValues: [] };
      agg.n++;
      if (isRed) agg.red++;
      if (isBlemish) agg.blemish++;
      agg.aValues.push(s.a);
      perRegionAgg.set(s.region, agg);
    }
    if (
      patch.samples.length > 0 &&
      patchBlemish / patch.samples.length >= config.blemishPatchCandidateFrac
    ) {
      blemishPatchKeys.add(patch.key);
    }
  }
  if (total < config.minSamples) return null;

  // 연결 요소: 잡티 patch 덩어리의 최대 크기 (4-이웃 BFS)
  let largestComponent = 0;
  const visited = new Set<string>();
  for (const key of blemishPatchKeys) {
    if (visited.has(key)) continue;
    let size = 0;
    const stack = [key];
    visited.add(key);
    while (stack.length) {
      const cur = stack.pop() as string;
      size++;
      const [cx = 0, cy = 0] = cur.split(",").map(Number);
      for (const nk of [`${cx + 1},${cy}`, `${cx - 1},${cy}`, `${cx},${cy + 1}`, `${cx},${cy - 1}`]) {
        if (blemishPatchKeys.has(nk) && !visited.has(nk)) {
          visited.add(nk);
          stack.push(nk);
        }
      }
    }
    largestComponent = Math.max(largestComponent, size);
  }

  const sortedResiduals = rednessResiduals
    .filter((v) => Number.isFinite(v))
    .sort((p, q) => p - q);
  const ratio01 = (v: number) => Math.max(0, Math.min(1, v));
  return {
    sampleCount: total,
    regionCount: perRegionAgg.size,
    rednessAreaRatio: ratio01(redCount / total),
    rednessIntensityP95: quantileOf(sortedResiduals, 0.95),
    rednessMeanExcess: redCount ? redExcessSum / redCount : 0,
    blemishAreaRatio: ratio01(blemishCount / total),
    blemishPatchRatio: patches.length ? blemishPatchKeys.size / patches.length : 0,
    largestBlemishComponentRatio: patches.length
      ? largestComponent / patches.length
      : 0,
    perRegion: [...perRegionAgg.entries()].map(([region, agg]) => ({
      region,
      sampleCount: agg.n,
      rednessAreaRatio: agg.n ? agg.red / agg.n : 0,
      blemishAreaRatio: agg.n ? agg.blemish / agg.n : 0,
      medianA: medianOf(agg.aValues),
    })),
  };
}
