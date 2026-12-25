// 학습형 엔진 기능 테스트 — 합성 embedding만 사용한다.
// 실제 평가 품질 검증이 아니다 (TRAINING_DATA_REQUIRED).
import { describe, expect, test } from "bun:test";
import {
  ENCODER_DIM,
  FUSION_DIM,
  anchorLoss,
  buildFusionVector,
  buildPrototype,
  calibrate,
  computeNormalization,
  fitSigmoidCalibration,
  headParamCount,
  initMlpHead,
  kendallTau,
  mulberry32,
  pairwiseAccuracy,
  pairwiseLoss,
  prototypeRawScore,
  resolveEngineMode,
  scoreWithArtifact,
  sealArtifact,
  spearman,
  splitBySubject,
  suggestPairs,
  trainLinearHead,
  trainMlpHead,
  verifyArtifact,
  type ModelArtifact,
} from "../server/src/shared/learnedEngine";

function synthEmbedding(rand: () => number, signal: number): number[] {
  // signal 방향(첫 16차원)에 강도를 실은 합성 embedding
  return Array.from({ length: ENCODER_DIM }, (_, i) =>
    i < 16 ? signal + (rand() - 0.5) * 0.4 : (rand() - 0.5) * 0.4,
  );
}

describe("learned engine fusion", () => {
  test("528d fusion, 결측 mask, NaN 차단", () => {
    const rand = mulberry32(1);
    const stats = computeNormalization([[1, null, 2, 1, 0.1, 0.02, 0.5, 0.1]]);
    const x = buildFusionVector(
      synthEmbedding(rand, 1),
      {
        faceAspectRatio: { value: 1.2, reliability: 0.9, valid: true, reasons: [] },
        rednessAreaRatio: { value: null, reliability: 0, valid: false, reasons: ["occluded"] },
      },
      stats,
    );
    expect(x.length).toBe(FUSION_DIM);
    expect(x.every(Number.isFinite)).toBe(true);
    expect(x[ENCODER_DIM + 8]).toBe(1); // faceAspectRatio mask
    expect(x[ENCODER_DIM + 8 + 4]).toBe(0); // redness mask
    expect(() => buildFusionVector([1, 2], {}, stats)).toThrow();
    expect(() =>
      buildFusionVector(new Array(ENCODER_DIM).fill(NaN), {}, stats),
    ).toThrow();
  });

  test("engine mode flag 기본 legacy", () => {
    expect(resolveEngineMode(undefined)).toBe("legacy");
    expect(resolveEngineMode("prototype")).toBe("prototype");
    expect(resolveEngineMode("learned")).toBe("learned");
    expect(resolveEngineMode("bogus")).toBe("legacy");
  });
});

describe("prototype", () => {
  test("레퍼런스 방향이 강할수록 높은 z, 성별 prototype 분리", () => {
    const rand = mulberry32(2);
    const samples = [
      ...Array.from({ length: 6 }, () => ({
        gender: "female" as const,
        tier: "high" as const,
        embedding: synthEmbedding(rand, 2),
      })),
      ...Array.from({ length: 6 }, () => ({
        gender: "female" as const,
        tier: "ordinary" as const,
        embedding: synthEmbedding(rand, -1),
      })),
    ];
    const model = buildPrototype(samples);
    const strong = prototypeRawScore(model, synthEmbedding(rand, 2), "female")!;
    const weak = prototypeRawScore(model, synthEmbedding(rand, -1), "female")!;
    expect(strong).toBeGreaterThan(weak);
    // 남성 prototype 없음 → common fallback
    expect(prototypeRawScore(model, synthEmbedding(rand, 2), "male")).not.toBeNull();
  });
});

describe("heads + loss", () => {
  test("pairwise/anchor loss 기본 성질", () => {
    expect(pairwiseLoss(2, 0, 1)).toBeLessThan(pairwiseLoss(0, 2, 1));
    expect(pairwiseLoss(1, 1, 0.5)).toBeCloseTo(Math.log(2), 5);
    expect(anchorLoss(90, "high")).toBe(0);
    expect(anchorLoss(70, "high")).toBe(225);
    expect(anchorLoss(50, "unlabeled")).toBe(0);
  });

  test("linear head가 합성 선호를 학습한다 (기능 테스트)", () => {
    const rand = mulberry32(3);
    const stats = computeNormalization([]);
    const mk = (signal: number) =>
      buildFusionVector(synthEmbedding(rand, signal), {}, stats, {
        embeddingOnly: true,
      });
    const pairs = Array.from({ length: 40 }, () => ({
      xA: mk(2),
      xB: mk(-1),
      label: 1,
    }));
    const { head, finalLoss } = trainLinearHead(pairs, [], {
      kind: "sigmoid",
      center: 0,
      temperature: 1,
      version: "t",
    });
    expect(finalLoss).toBeLessThan(0.3);
    const acc = pairwiseAccuracy(
      pairs.map((p) => ({
        zA: head.weights.reduce((s, w, i) => s + w * p.xA[i]!, 0),
        zB: head.weights.reduce((s, w, i) => s + w * p.xB[i]!, 0),
        label: 1,
      })),
    );
    expect(acc).toBe(1);
  });

  test("mlp head 파라미터 규모와 학습 감소", () => {
    const head = initMlpHead(FUSION_DIM, 42);
    expect(headParamCount(head)).toBeGreaterThan(30_000);
    expect(headParamCount(head)).toBeLessThan(40_000);
    const rand = mulberry32(4);
    const stats = computeNormalization([]);
    const mk = (signal: number) =>
      buildFusionVector(synthEmbedding(rand, signal), {}, stats, {
        embeddingOnly: true,
      });
    const pairs = Array.from({ length: 24 }, () => ({
      xA: mk(2),
      xB: mk(-1),
      label: 1,
    }));
    const res = trainMlpHead(pairs, {
      learningRate: 0.05,
      weightDecay: 1e-4,
      epochs: 60,
      seed: 42,
      lambdaAnchor: 0,
      earlyStoppingPatience: 60,
    });
    expect(res.history[res.history.length - 1]!).toBeLessThan(res.history[0]!);
  });
});

describe("calibration + evaluation", () => {
  test("sigmoid/piecewise 단조, 범위 0~100", () => {
    const cal = { kind: "sigmoid" as const, center: 0, temperature: 0.5, version: "t" };
    expect(calibrate(cal, -10)).toBeGreaterThanOrEqual(0);
    expect(calibrate(cal, 10)).toBeLessThanOrEqual(100);
    expect(calibrate(cal, 1)).toBeGreaterThan(calibrate(cal, 0));
    const pw = {
      kind: "piecewise" as const,
      points: [
        { z: -1, score: 60 },
        { z: 0, score: 78 },
        { z: 1, score: 92 },
      ],
      version: "t",
    };
    expect(calibrate(pw, 0.5)).toBeCloseTo(85);
    expect(calibrate(pw, 5)).toBe(92);
  });

  test("calibration fit은 tier 구간 방향을 맞춘다", () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, i) => ({ z: 1 + i * 0.05, tier: "high" as const })),
      ...Array.from({ length: 10 }, (_, i) => ({ z: -1 + i * 0.05, tier: "ordinary" as const })),
    ];
    const cal = fitSigmoidCalibration(rows);
    expect(calibrate(cal, 1.2)).toBeGreaterThan(calibrate(cal, -0.8));
  });

  test("spearman/kendall/split 누수 방지/active learning", () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1);
    expect(kendallTau([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
    const samples = Array.from({ length: 40 }, (_, i) => ({
      subjectGroupId: `s${Math.floor(i / 2)}`,
      id: String(i),
    }));
    const split = splitBySubject(samples);
    const seen = new Map<string, string>();
    for (const [name, list] of Object.entries(split))
      for (const s of list) {
        if (seen.has(s.subjectGroupId))
          expect(seen.get(s.subjectGroupId)).toBe(name);
        seen.set(s.subjectGroupId, name);
      }
    const pairs = suggestPairs(
      [
        { id: "a", z: 0 },
        { id: "b", z: 0.01 },
        { id: "c", z: 5 },
      ],
      new Set(),
      1,
    );
    expect(pairs[0]).toMatchObject({ aId: "a", bId: "b" });
  });
});

describe("artifact", () => {
  test("seal/verify/score, 손상 시 null fallback", () => {
    const rand = mulberry32(5);
    const model = buildPrototype([
      { gender: "male", tier: "exceptional", embedding: synthEmbedding(rand, 2) },
      { gender: "male", tier: "ordinary", embedding: synthEmbedding(rand, -1) },
    ]);
    const artifact = sealArtifact({
      manifest: {
        modelVersion: "neujoh-learned-1.0.0-proto-test",
        encoderId: "clip-vit-b-32",
        encoderRevision: "test",
        encoderChecksum: "test",
        featureSchemaVersion: "learned-features-1.0.0",
        preprocessingVersion: "learned-preprocess-1.0.0",
        headArchitecture: "prototype",
        embeddingOnly: true,
        datasetVersion: "synthetic-test",
        calibrationVersion: "calibration-default-1.0.0",
        trainConfig: null,
        evaluation: {},
        createdAt: new Date().toISOString(),
        status: "TRAINING_DATA_REQUIRED",
      },
      prototype: model,
      calibration: { kind: "sigmoid", center: 0, temperature: 0.3, version: "t" },
      normalization: computeNormalization([]),
    });
    expect(verifyArtifact(artifact)).toBe(true);
    const scored = scoreWithArtifact(artifact, synthEmbedding(rand, 2), {}, "male");
    expect(scored).not.toBeNull();
    expect(scored!.score).toBeGreaterThan(50);
    const tampered: ModelArtifact = {
      ...artifact,
      calibration: { kind: "sigmoid", center: 5, temperature: 0.3, version: "t" },
    };
    expect(scoreWithArtifact(tampered, synthEmbedding(rand, 2), {}, "male")).toBeNull();
  });
});
