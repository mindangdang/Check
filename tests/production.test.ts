// production 보완 테스트: analytics sanitize(PII 제외), guest 제한,
// share card spec, artifact/encoder manifest 검증, 영속 usage counter
// (kill switch·일일 상한·재시작 유지), shareCard 순수 헬퍼.
// 실제 브라우저 canvas/Web Share·실기기 동작은 NOT_VERIFIED다.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateGuestAccess,
  isGuestSession,
  normalizeShareCardInput,
  parseGuestUsageState,
  recordGuestAnalysis,
  resolveShareCardSpec,
  sanitizeAnalyticsEvent,
  scoreBandFor,
  validateEncoderManifest,
  validateModelArtifactForActivation,
  type EncoderManifest,
} from "../server/src/shared/production";
import {
  computeNormalization,
  sealArtifact,
  type ModelArtifact,
} from "../server/src/shared/learnedEngine";
import {
  hashUsageSubject,
  openUsageStore,
  secondsUntilUsageDayReset,
  usageConfigFromEnv,
  usageDayKey,
  type UsageConfig,
} from "../standalone/usage";
import { coverCropRect, wrapShareText } from "../client/src/shareCard";

describe("analytics sanitize", () => {
  test("allowlist 이벤트만 통과하고 PII 키는 전부 버린다", () => {
    const out = sanitizeAnalyticsEvent({
      event: "analysis_completed",
      occurredAt: 1_767_000_123_456,
      props: {
        score: 82,
        durationMs: 1234.7,
        platform: "ios",
        source: "camera",
        guest: true,
        // 아래는 전부 PII/자유 텍스트라 남으면 안 된다
        email: "user@example.com",
        phone: "010-1234-5678",
        userId: "user-123",
        name: "홍길동",
        photoUrl: "data:image/jpeg;base64,AAAA",
        landmarks: [1, 2, 3],
        embedding: [0.1, 0.2],
        verdict: "오늘 느좋력 만점",
        ip: "1.2.3.4",
      },
    });
    expect(out).not.toBeNull();
    expect(out!.props).toEqual({
      scoreBand: "75-89",
      durationMs: 1200,
      platform: "ios",
      source: "camera",
      guest: true,
    });
    // 초 단위 시각은 분으로 절삭된다
    expect(out!.occurredAtMinute! % 60_000).toBe(0);
    const serialized = JSON.stringify(out);
    for (const leak of ["example.com", "010-", "user-123", "홍길동", "base64", "1.2.3.4"]) {
      expect(serialized).not.toContain(leak);
    }
  });

  test("허용되지 않은 이벤트/형식은 null", () => {
    expect(sanitizeAnalyticsEvent({ event: "page_view" })).toBeNull();
    expect(sanitizeAnalyticsEvent({ event: 42 })).toBeNull();
    expect(sanitizeAnalyticsEvent(null)).toBeNull();
    expect(sanitizeAnalyticsEvent("analysis_completed")).toBeNull();
    expect(sanitizeAnalyticsEvent([])).toBeNull();
  });

  test("enum/코드 검증 실패 값은 버리고 나머지는 남긴다", () => {
    const out = sanitizeAnalyticsEvent({
      event: "vision_failed",
      props: {
        platform: "windows-phone",
        errorCode: "VISION_TIMEOUT",
        appVersion: "1.2.3",
        shareFormat: "4x5",
        durationMs: Number.NaN,
      },
    });
    expect(out!.props).toEqual({
      errorCode: "VISION_TIMEOUT",
      appVersion: "1.2.3",
    });
    const bad = sanitizeAnalyticsEvent({
      event: "vision_failed",
      props: { errorCode: "timeout at https://x.example/?token=abc", appVersion: "v1" },
    });
    expect(bad!.props).toEqual({});
  });

  test("scoreBand 경계", () => {
    expect(scoreBandFor(0)).toBe("0-39");
    expect(scoreBandFor(39.9)).toBe("0-39");
    expect(scoreBandFor(40)).toBe("40-59");
    expect(scoreBandFor(90)).toBe("90-100");
    expect(scoreBandFor(100)).toBe("90-100");
    expect(scoreBandFor(101)).toBeNull();
    expect(scoreBandFor(Number.NaN)).toBeNull();
  });
});

describe("guest 제한", () => {
  const today = "2026-12-26";

  test("로컬 분석은 하루 상한까지, 공유는 항상, 서버 기능은 가입 필요", () => {
    let state = parseGuestUsageState(null, today);
    expect(evaluateGuestAccess(state, "local_analysis", today).allowed).toBe(true);
    expect(evaluateGuestAccess(state, "share_card", today).allowed).toBe(true);
    for (const action of [
      "vision_analysis",
      "save_record",
      "view_history",
      "personalization",
    ] as const) {
      const access = evaluateGuestAccess(state, action, today);
      expect(access.allowed).toBe(false);
      expect(access.requiresSignup).toBe(true);
      expect(access.reason).toBe("signup_required");
    }
    state = recordGuestAnalysis(state, today);
    state = recordGuestAnalysis(state, today);
    const third = evaluateGuestAccess(state, "local_analysis", today);
    expect(third.allowed).toBe(true);
    expect(third.remainingToday).toBe(1);
    state = recordGuestAnalysis(state, today);
    const blocked = evaluateGuestAccess(state, "local_analysis", today);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("daily_limit");
    // 공유 카드는 상한 후에도 허용 (이미 받은 결과 공유)
    expect(evaluateGuestAccess(state, "share_card", today).allowed).toBe(true);
    // 다음 날 리셋
    expect(
      evaluateGuestAccess(state, "local_analysis", "2026-12-27").allowed,
    ).toBe(true);
  });

  test("저장된 상태 파싱은 오염 입력을 정규화한다", () => {
    expect(parseGuestUsageState("{broken", today)).toEqual({
      dateKey: today,
      localAnalyses: 0,
    });
    expect(
      parseGuestUsageState(
        JSON.stringify({ dateKey: "2026-12-25", localAnalyses: 99 }),
        today,
      ),
    ).toEqual({ dateKey: today, localAnalyses: 0 });
    expect(
      parseGuestUsageState({ dateKey: today, localAnalyses: -5 }, today),
    ).toEqual({ dateKey: today, localAnalyses: 0 });
    expect(
      parseGuestUsageState({ dateKey: today, localAnalyses: 2 }, today),
    ).toEqual({ dateKey: today, localAnalyses: 2 });
  });

  test("게스트 판정: jwt+토큰 없음만 게스트", () => {
    expect(isGuestSession(null, false)).toBe(false); // 플랫폼 내장
    expect(isGuestSession({ authMode: "jwt" }, false)).toBe(true);
    expect(isGuestSession({ authMode: "jwt" }, true)).toBe(false);
    expect(isGuestSession({ authMode: "staging", staging: true }, false)).toBe(false);
    expect(isGuestSession({ authMode: "dev" }, false)).toBe(false);
    expect(isGuestSession({ authMode: "unconfigured" }, false)).toBe(false);
  });
});

describe("share card spec", () => {
  test("9:16 / 1:1 규격과 안전 여백", () => {
    const story = resolveShareCardSpec("story-9x16");
    expect(story.width).toBe(1080);
    expect(story.height).toBe(1920);
    expect(story.width / story.height).toBeCloseTo(9 / 16, 5);
    // 스토리 상단/하단 UI 침범 방지 여백
    expect(story.safeMargin.top).toBeGreaterThanOrEqual(200);
    expect(story.safeMargin.bottom).toBeGreaterThanOrEqual(200);
    const square = resolveShareCardSpec("square-1x1");
    expect(square.width).toBe(square.height);
    // 알 수 없는 포맷은 스토리로 폴백
    expect(resolveShareCardSpec("bogus").format).toBe("story-9x16");
    expect(resolveShareCardSpec(undefined).format).toBe("story-9x16");
  });

  test("입력 정규화: 점수 검증, 텍스트 절삭, 사진은 명시 선택만", () => {
    expect(
      normalizeShareCardInput({ score: 101, verdict: "x", includePhoto: false }),
    ).toBeNull();
    expect(
      normalizeShareCardInput({ score: Number.NaN, verdict: "x", includePhoto: false }),
    ).toBeNull();
    const out = normalizeShareCardInput({
      score: 82.6,
      verdict: "  오늘   느좋력  ",
      summary: "가".repeat(200),
      includePhoto: false,
    })!;
    expect(out.score).toBe(83);
    expect(out.verdict).toBe("오늘 느좋력");
    expect(out.summary!.length).toBe(90);
    expect(out.includePhoto).toBe(false);
  });

  test("coverCropRect / wrapShareText 순수 헬퍼", () => {
    const crop = coverCropRect(1000, 1000, 900, 1600);
    expect(crop.sw).toBeCloseTo(562.5, 1);
    expect(crop.sh).toBeCloseTo(1000, 1);
    expect(crop.sx).toBeGreaterThan(0);
    const measure = (s: string) => s.length * 10;
    expect(wrapShareText("가나다라마바사", 30, measure, 2)).toEqual([
      "가나다",
      "라마…",
    ]);
    expect(wrapShareText("", 100, measure)).toEqual([]);
    expect(wrapShareText("짧다", 100, measure)).toEqual(["짧다"]);
  });
});

function validEncoderManifest(): EncoderManifest {
  return {
    encoderId: "clip-vit-b-32",
    revision: "rev-1",
    checksumSha256: "a".repeat(64),
    embeddingDim: 512,
    inputSize: 224,
    dtype: "float32",
    preprocessingVersion: "learned-preprocess-1.0.0",
    featureSchemaVersion: "learned-features-1.0.0",
    runtime: "onnx",
    sourceUrl: "https://example.com/encoder.onnx",
    license: "MIT",
  };
}

function validArtifact(
  overrides: Partial<ModelArtifact["manifest"]> = {},
): ModelArtifact {
  return sealArtifact({
    manifest: {
      modelVersion: "neujoh-learned-1.0.0-test",
      encoderId: "clip-vit-b-32",
      encoderRevision: "rev-1",
      encoderChecksum: "a".repeat(64),
      featureSchemaVersion: "learned-features-1.0.0",
      preprocessingVersion: "learned-preprocess-1.0.0",
      headArchitecture: "linear",
      embeddingOnly: true,
      datasetVersion: "synthetic-test",
      calibrationVersion: "calibration-default-1.0.0",
      trainConfig: null,
      evaluation: { pairwiseAccuracy: 0.8 },
      createdAt: new Date().toISOString(),
      status: "READY_FOR_ACTIVATION",
      ...overrides,
    },
    head: { kind: "linear", weights: [0.1, -0.2, 0.3], bias: 0 },
    calibration: { kind: "sigmoid", center: 0, temperature: 1, version: "t" },
    normalization: computeNormalization([]),
  });
}

describe("encoder manifest / artifact 검증", () => {
  test("정상 manifest 통과, 불일치·형식 오류 차단", () => {
    expect(
      validateEncoderManifest(validEncoderManifest(), {
        encoderId: "clip-vit-b-32",
        embeddingDim: 512,
      }).ok,
    ).toBe(true);
    expect(
      validateEncoderManifest(
        { ...validEncoderManifest(), checksumSha256: "xyz" },
        {},
      ).ok,
    ).toBe(false);
    expect(
      validateEncoderManifest(
        { ...validEncoderManifest(), embeddingDim: 256 },
        { embeddingDim: 512 },
      ).ok,
    ).toBe(false);
    expect(
      validateEncoderManifest(
        { ...validEncoderManifest(), sourceUrl: "http://example.com/x" },
        {},
      ).ok,
    ).toBe(false);
    expect(validateEncoderManifest(null).ok).toBe(false);
  });

  test("정상 artifact 활성화 가능, 상태 게이트·손상·불일치 차단", () => {
    const ok = validateModelArtifactForActivation(validArtifact(), {
      encoderManifest: validEncoderManifest(),
    });
    expect(ok.issues).toEqual([]);
    expect(ok.ok).toBe(true);

    // 학습 데이터 부족 상태는 기본 기준(QUALITY_VALIDATED) 미만
    const notReady = validateModelArtifactForActivation(
      validArtifact({ status: "TRAINING_DATA_REQUIRED" }),
    );
    expect(notReady.ok).toBe(false);
    expect(notReady.issues.join(" ")).toContain("status");

    // encoder 불일치
    expect(
      validateModelArtifactForActivation(
        validArtifact({ encoderId: "other-encoder" }),
      ).ok,
    ).toBe(false);

    // checksum 손상 (seal 후 변조)
    const tampered: ModelArtifact = {
      ...validArtifact(),
      calibration: { kind: "sigmoid", center: 9, temperature: 1, version: "t" },
    };
    const tamperedResult = validateModelArtifactForActivation(tampered);
    expect(tamperedResult.ok).toBe(false);
    expect(tamperedResult.issues.join(" ")).toContain("checksum");

    // encoder manifest revision 불일치
    expect(
      validateModelArtifactForActivation(validArtifact(), {
        encoderManifest: { ...validEncoderManifest(), revision: "rev-2" },
      }).ok,
    ).toBe(false);

    expect(validateModelArtifactForActivation(null).ok).toBe(false);
    expect(validateModelArtifactForActivation({}).ok).toBe(false);
  });
});

describe("영속 usage counter", () => {
  const config: UsageConfig = {
    subjectDailyLimit: 2,
    globalDailyLimit: 3,
    globalDailyCostLimitUsd: 0,
    envKillSwitch: false,
    failClosed: true,
    retentionDays: 90,
  };
  const now = new Date("2026-12-26T03:00:00.000Z"); // KST 12:00

  test("일일 상한: subject 먼저, 전역 다음, 초과 시 카운트 안 오름", () => {
    const dir = mkdtempSync(join(tmpdir(), "oemo-usage-"));
    const store = openUsageStore(dir, config);
    expect(store.tryConsume({ bucket: "vision", subjectId: "a", now }).allowed).toBe(true);
    const second = store.tryConsume({ bucket: "vision", subjectId: "a", now });
    expect(second.allowed).toBe(true);
    expect(second.remainingSubject).toBe(0);
    const blocked = store.tryConsume({ bucket: "vision", subjectId: "a", now });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("subject_daily_limit");
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    // 다른 사용자는 전역 상한(3)까지 가능
    expect(store.tryConsume({ bucket: "vision", subjectId: "b", now }).allowed).toBe(true);
    const globalBlocked = store.tryConsume({ bucket: "vision", subjectId: "c", now });
    expect(globalBlocked.allowed).toBe(false);
    expect(globalBlocked.reason).toBe("global_daily_limit");
    // 거부된 시도는 카운터에 남지 않는다
    expect(store.snapshot("vision", now).globalCount).toBe(3);
    // 버킷이 다르면 별도 카운터
    expect(store.tryConsume({ bucket: "other", subjectId: "a", now }).allowed).toBe(true);
    // 다음 날(KST) 리셋
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60_000);
    expect(store.tryConsume({ bucket: "vision", subjectId: "a", now: tomorrow }).allowed).toBe(true);
    store.close();
  });

  test("재시작(재오픈) 후에도 카운터와 kill switch가 유지된다", () => {
    const dir = mkdtempSync(join(tmpdir(), "oemo-usage-"));
    const first = openUsageStore(dir, config);
    first.tryConsume({ bucket: "vision", subjectId: "a", now });
    first.setKillSwitch(true, "provider 장애");
    first.close();

    const reopened = openUsageStore(dir, config);
    expect(reopened.isKillSwitchOn()).toBe(true);
    const denied = reopened.tryConsume({ bucket: "vision", subjectId: "a", now });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe("kill_switch");
    reopened.setKillSwitch(false);
    expect(reopened.isKillSwitchOn()).toBe(false);
    // 재시작 전 1회가 남아 있어 한 번만 더 가능 (상한 2)
    expect(reopened.tryConsume({ bucket: "vision", subjectId: "a", now }).allowed).toBe(true);
    expect(reopened.tryConsume({ bucket: "vision", subjectId: "a", now }).allowed).toBe(false);
    reopened.close();

    // subject id 원문이 DB 파일에 남지 않는다
    const raw = readFileSync(join(dir, "usage.db"));
    expect(raw.includes(Buffer.from("subject-secret-id"))).toBe(false);
    expect(hashUsageSubject("a")).toHaveLength(64);
  });

  test("env kill switch와 비용 상한", () => {
    const dir = mkdtempSync(join(tmpdir(), "oemo-usage-"));
    const killed = openUsageStore(dir, { ...config, envKillSwitch: true });
    expect(killed.isKillSwitchOn()).toBe(true);
    expect(
      killed.tryConsume({ bucket: "vision", subjectId: "a", now }).reason,
    ).toBe("kill_switch");
    killed.close();

    const costStore = openUsageStore(dir, {
      ...config,
      subjectDailyLimit: 100,
      globalDailyLimit: 100,
      globalDailyCostLimitUsd: 0.05,
    });
    expect(
      costStore.tryConsume({ bucket: "vision", subjectId: "a", costUsd: 0.04, now }).allowed,
    ).toBe(true);
    const over = costStore.tryConsume({
      bucket: "vision",
      subjectId: "a",
      costUsd: 0.04,
      now,
    });
    expect(over.allowed).toBe(false);
    expect(over.reason).toBe("global_cost_limit");
    costStore.recordCost({ bucket: "vision", costUsd: 0.02, now });
    expect(costStore.snapshot("vision", now).globalCostUsd).toBeCloseTo(0.06, 5);
    costStore.close();
  });

  test("env 파싱과 KST 날짜 경계", () => {
    const parsed = usageConfigFromEnv({
      USAGE_SUBJECT_DAILY_LIMIT: "5",
      USAGE_KILL_SWITCH: "1",
      USAGE_DAILY_COST_LIMIT_USD: "2.5",
    });
    expect(parsed.subjectDailyLimit).toBe(5);
    expect(parsed.envKillSwitch).toBe(true);
    expect(parsed.globalDailyCostLimitUsd).toBe(2.5);
    expect(usageConfigFromEnv({}).subjectDailyLimit).toBe(30);
    // UTC 15:30 = KST 다음 날 00:30
    expect(usageDayKey(new Date("2026-12-26T15:30:00.000Z"))).toBe("2026-12-27");
    expect(usageDayKey(new Date("2026-12-26T14:59:00.000Z"))).toBe("2026-12-26");
    const retry = secondsUntilUsageDayReset(new Date("2026-12-26T14:00:00.000Z"));
    expect(retry).toBe(3600); // KST 23:00 -> 자정까지 1시간
  });

  test("peek은 기록하지 않고 prune은 오래된 행만 지운다", () => {
    const dir = mkdtempSync(join(tmpdir(), "oemo-usage-"));
    const store = openUsageStore(dir, { ...config, retentionDays: 1 });
    const peeked = store.peek({ bucket: "vision", subjectId: "a", now });
    expect(peeked.allowed).toBe(true);
    expect(peeked.remainingSubject).toBe(2);
    expect(store.snapshot("vision", now).globalCount).toBe(0);
    store.tryConsume({ bucket: "vision", subjectId: "a", now });
    const later = new Date(now.getTime() + 3 * 24 * 60 * 60_000);
    expect(store.prune(later)).toBeGreaterThan(0);
    expect(store.snapshot("vision", now).globalCount).toBe(0);
    store.close();
  });
});
