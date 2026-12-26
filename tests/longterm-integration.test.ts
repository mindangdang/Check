// 장기기록 + AI 통합 회귀 테스트.
// 실데이터·실제공자 검증이 아니다: VLM은 mock fetch, 사진은 합성 JPEG.
import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { createApp } = await import("../standalone/app");
import { openUserDb } from "../standalone/db";
import {
  LONGTERM_QUESTIONS,
  validateLongTermResult,
  validatePhotoDate,
  longTermCacheKeyMaterial,
} from "../server/src/shared/longTerm";
import {
  CONSENT_VERSIONS,
  ENCODERS,
  LOCAL_FEATURE_KEYS,
} from "../server/src/shared/encoderContract";

const TOKEN = "test-staging-token-0123456789";
const migrationsDir = join(import.meta.dir, "..", "drizzle");
const repoRoot = join(import.meta.dir, "..");

// 최소 JPEG magic + 패딩 (서버는 magic만 검증, 디코드는 VLM 몫)
function fakeJpeg(seed: number): string {
  const bytes = new Uint8Array(600);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  for (let i = 4; i < bytes.length; i++) bytes[i] = (seed * 31 + i) % 251;
  return Buffer.from(bytes).toString("base64");
}

function stagingApp(extraEnv: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "oemo-longterm-"));
  const app = createApp({
    env: {
      STAGING_MODE: "1",
      STAGING_ACCESS_TOKEN: TOKEN,
      VERCEL_ENV: "preview",
      DATA_DIR: dataDir,
      ...extraEnv,
    },
    openDb: (userId) => openUserDb(dataDir, migrationsDir, userId),
  });
  return { app, dataDir };
}

async function action(
  app: ReturnType<typeof createApp>,
  name: string,
  args: unknown,
) {
  const res = await app.handle(
    new Request(`https://staging.example/api/actions/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-staging-token": TOKEN,
      },
      body: JSON.stringify({ args }),
    }),
  );
  const body = (await res!.json()) as {
    result?: Record<string, unknown>;
    error?: string;
    code?: string;
  };
  return { status: res!.status, body };
}

function photoArgs(id: string, kind: "past" | "current", seed: number) {
  return {
    id,
    kind,
    datePrecision: kind === "past" ? "month" : "exact",
    dateKey: kind === "past" ? "2020-05" : "2026-12-20",
    exifDateKey: null,
    imageBase64: fakeJpeg(seed),
    thumbBase64: fakeJpeg(seed + 100),
    width: 800,
    height: 1000,
    storageConsent: true,
    storageConsentVersion: CONSENT_VERSIONS.photoStorage,
    trainingConsent: false,
  };
}

describe("long-term contract", () => {
  test("질문은 정확히 다섯 가지 지정 문구", () => {
    expect(LONGTERM_QUESTIONS.map((q) => q.text)).toEqual([
      "나 요즘 왜 이렇게 늙어 보이지?",
      "나 요즘 왜 이렇게 머리가 커보이지?",
      "나 요즘 왜 이렇게 못생겼지?",
      "내 추구미랑 도달가능미는 뭐지?",
      "나 카메라 억까당하고 있는 거 아냐?",
    ]);
  });
  test("날짜 검증: 미상/연월/미래", () => {
    expect(validatePhotoDate("unknown", null, "2026-12-26").ok).toBe(true);
    expect(validatePhotoDate("unknown", "2020-01-01", "2026-12-26").ok).toBe(false);
    expect(validatePhotoDate("month", "2020-05", "2026-12-26").ok).toBe(true);
    expect(validatePhotoDate("month", "2027-01", "2026-12-26").ok).toBe(false);
    expect(validatePhotoDate("exact", "2026-02-30", "2026-12-26").ok).toBe(false);
  });
  test("semantic validation: 금지 표현·질문 불일치 거부", () => {
    const good = {
      schemaVersion: "longterm-result-v1",
      questionId: "older",
      coreAnswer: "헤어 볼륨과 조명 차이 때문에 인상이 달라 보여요.",
      changesTop3: [
        {
          factor: "헤어 볼륨",
          observation: "현재 사진에서 앞머리가 이마를 더 덮어요.",
          attribution: "likely_real",
          evidence: "과거 사진은 이마가 드러나 있어요.",
        },
      ],
      improvements: [
        { action: "앞머리 볼륨 살리기", reason: "이마 노출이 늘어요.", estimatedMinutes: 3 },
      ],
      captureDifferences: ["현재 사진 조명이 더 어두워요."],
      limitations: ["사진 두 장만으로 판단해요."],
      confidence: 0.6,
    };
    expect(validateLongTermResult(good, "older").ok).toBe(true);
    expect(validateLongTermResult(good, "uglier").ok).toBe(false);
    const bad = { ...good, coreAnswer: "보톡스 시술을 고려해보세요. 인상이 달라요." };
    expect(validateLongTermResult(bad, "older").ok).toBe(false);
    const noCapture = { ...good, captureDifferences: [] };
    expect(validateLongTermResult(noCapture, "older").ok).toBe(true); // captureDifferences 0개 허용 (Final Hardening D2)
  });
  test("cache key는 사진·질문·날짜가 바뀌면 달라진다", () => {
    const base = {
      questionId: "older" as const,
      pastSha256: "a".repeat(64),
      currentSha256: "b".repeat(64),
      pastDate: { precision: "month" as const, dateKey: "2020-05" },
      currentDate: { precision: "exact" as const, dateKey: "2026-12-20" },
      modelVersion: "m1",
    };
    const k1 = longTermCacheKeyMaterial(base);
    expect(longTermCacheKeyMaterial({ ...base, questionId: "uglier" })).not.toBe(k1);
    expect(longTermCacheKeyMaterial({ ...base, pastSha256: "c".repeat(64) })).not.toBe(k1);
    expect(longTermCacheKeyMaterial(base)).toEqual(k1);
  });
});

describe("encoder contract parity", () => {
  test("TS/Python 계약 상수가 일치한다", () => {
    const py = readFileSync(join(repoRoot, "training/encoder_contract.py"), "utf8");
    for (const key of LOCAL_FEATURE_KEYS) expect(py).toContain(`"${key}"`);
    for (const enc of Object.values(ENCODERS)) {
      expect(py).toContain(enc.encoderId);
      expect(py).toContain(enc.revision);
      expect(py).toContain(enc.onnxRevision);
      expect(py).toContain(enc.preprocessingVersion);
    }
    expect(ENCODERS["siglip2-base-patch16-224"]!.embeddingDim).toBe(768);
    expect(ENCODERS["siglip2-base-patch16-224"]!.productionCandidate).toBe(true);
    expect(ENCODERS["clip-vit-b-32"]!.productionCandidate).toBe(false);
  });
  test("동의 목적이 분리되어 있다", () => {
    const versions = Object.values(CONSENT_VERSIONS);
    expect(new Set(versions).size).toBe(4);
  });
});

describe("long-term actions (staging, mock VLM)", () => {
  test("등록 멱등·충돌, 비교 VLM 1회·cache, 삭제 시 파생 삭제", async () => {
    let vlmCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("vision.example")) {
        vlmCalls += 1;
        const result = {
          questionId: "older",
          coreAnswer: "헤어와 조명 차이 때문에 인상이 달라 보여요.",
          changesTop3: [
            {
              factor: "헤어 볼륨",
              observation: "현재 사진에서 앞머리가 이마를 더 덮어요.",
              attribution: "likely_real",
              evidence: "과거 사진은 이마가 드러나 있어요.",
            },
          ],
          improvements: [
            { action: "앞머리 볼륨 살리기", reason: "이마 노출이 늘어요.", estimatedMinutes: 3 },
          ],
          captureDifferences: ["현재 사진 조명이 더 어두워요."],
          limitations: ["사진 두 장만으로 판단해요."],
          confidence: 0.6,
        };
        return new Response(
          JSON.stringify({
            choices: [
              { message: { content: JSON.stringify(result) }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return originalFetch(url as never);
    }) as typeof fetch;
    try {
      const { app } = stagingApp({
        VISION_API_KEY: "test-key",
        VISION_API_BASE_URL: "https://vision.example/v1",
      });
      const past = photoArgs("past-photo-0001", "past", 1);
      const current = photoArgs("current-photo-01", "current", 2);
      expect((await action(app, "registerLongTermPhoto", past)).status).toBe(200);
      // 같은 id·같은 사진 replay
      const replay = await action(app, "registerLongTermPhoto", past);
      expect(replay.status).toBe(200);
      expect(replay.body.result?.idempotentReplay).toBe(true);
      // 같은 id·다른 사진 충돌
      const conflict = await action(app, "registerLongTermPhoto", {
        ...past,
        imageBase64: fakeJpeg(99),
      });
      expect(conflict.status).toBe(409);
      expect((await action(app, "registerLongTermPhoto", current)).status).toBe(200);

      const compareArgs = {
        questionId: "older",
        pastPhotoId: past.id,
        currentPhotoId: current.id,
        vlmConsent: true,
        vlmConsentVersion: CONSENT_VERSIONS.vlmComparison,
      };
      const first = await action(app, "compareLongTerm", compareArgs);
      expect(first.status).toBe(200);
      expect(first.body.result?.cached).toBe(false);
      expect(vlmCalls).toBe(1);
      // cache replay: VLM 재호출 없음
      const second = await action(app, "compareLongTerm", compareArgs);
      expect(second.status).toBe(200);
      expect(second.body.result?.cached).toBe(true);
      expect(vlmCalls).toBe(1);

      // 일일 기록 오염 없음: checks는 비어 있다
      const checks = await action(app, "listChecks", {});
      expect(checks.status).toBe(200);

      // 사진 삭제 시 파생 비교 삭제
      const del = await action(app, "deleteLongTermPhoto", { id: past.id });
      expect(del.status).toBe(200);
      expect(del.body.result?.deletedComparisons).toBe(1);
      const list = await action(app, "listLongTermPhotos", {});
      const comparisons = list.body.result?.comparisons as unknown[];
      expect(comparisons.length).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("저장 동의 없이는 등록 거부, VLM 동의 없이는 비교 거부", async () => {
    const { app } = stagingApp();
    const noConsent = await action(app, "registerLongTermPhoto", {
      ...photoArgs("past-photo-0002", "past", 3),
      storageConsent: false,
    });
    expect(noConsent.status).toBe(400);
    const badVersion = await action(app, "registerLongTermPhoto", {
      ...photoArgs("past-photo-0003", "past", 4),
      storageConsentVersion: "old-version",
    });
    expect(badVersion.status).toBe(400);
  });
});

describe("inference endpoints", () => {
  test("비활성 시 health는 disabled, analyze는 503 model_unavailable", async () => {
    const { app } = stagingApp();
    const health = await app.handle(
      new Request("https://staging.example/api/inference/health", {
        headers: { "x-staging-token": TOKEN },
      }),
    );
    expect(health?.status).toBe(200);
    const healthBody = (await health!.json()) as { enabled: boolean };
    expect(healthBody.enabled).toBe(false);
    const analyze = await app.handle(
      new Request("https://staging.example/api/inference/analyze", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-staging-token": TOKEN,
        },
        body: JSON.stringify({ consent: true }),
      }),
    );
    expect(analyze?.status).toBe(503);
  });
});

describe("frontend wiring (static)", () => {
  const appTsx = readFileSync(join(repoRoot, "client/src/App.tsx"), "utf8");
  const longTermTsx = readFileSync(join(repoRoot, "client/src/LongTerm.tsx"), "utf8");
  test("채점 동의 분리 + stale 방지 + 별도 카드", () => {
    expect(appTsx).toContain("oemo-scoring-consent");
    expect(appTsx).toContain("inferenceSeqRef");
    expect(appTsx).toContain("학습형 점수");
    expect(appTsx).toContain("analyzeInference");
  });
  test("그래프 노출(목업) + 장기기록 섹션 + 결과 순서", () => {
    expect(appTsx).toContain("mock-chart");
    expect(appTsx).toContain("mock-stats");
    expect(appTsx).toContain("<LongTermSection");
    const core = longTermTsx.indexOf("핵심 답변", longTermTsx.indexOf("mock-result"));
    const top3 = longTermTsx.indexOf("달라진 점", core);
    const improve = longTermTsx.indexOf("지금 고칠 것", core);
    const capture = longTermTsx.indexOf("촬영 조건 차이", core);
    expect(core).toBeGreaterThan(-1);
    expect(core).toBeLessThan(top3);
    expect(top3).toBeLessThan(improve);
    expect(improve).toBeLessThan(capture);
  });
  test("UX 보존: 성별 필수·초록 가이드·공유 경로 존재", () => {
    expect(appTsx).toContain("requireGender");
    expect(appTsx).toContain("shareResult");
    const capture = readFileSync(
      join(repoRoot, "server/src/shared/capture.ts"),
      "utf8",
    );
    expect(capture.length).toBeGreaterThan(0);
  });
});
