// 개인화 스타일링 프로필·랭킹·Vision 맥락 synthetic 테스트.
// 실제 사진·실기기 검증이 아니다.
import { describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  applyRecommendationFeedback,
  buildLocalAdvice,
  defaultCategoriesForProfile,
  isCategoryRecommendable,
  personalizeRecommendations,
  preferenceMatchForCategory,
  recommendationPriority,
  topPersonalizedRecommendations,
  validateAppearanceAdvice,
  type AdvisorFeatureInput,
  type StyleColorContext,
  type StylingProfile,
} from "../server/src/shared/advisor";
import { buildContentPrompt } from "../server/src/shared/viral";
import { openUserDb, userDbFileName } from "../standalone/db";
import { createInference } from "../standalone/vision";

mock.module("@hatch/space-sdk", () =>
  import("../standalone/shims/space-sdk"),
);
const { Actions } = await import("../server/src/actions");

const migrationsDir = join(import.meta.dir, "..", "drizzle");

const features = (
  over: Partial<AdvisorFeatureInput> = {},
): AdvisorFeatureInput => ({
  zByFeature: {
    underEyeDiff: -1.5,
    redness: -1.2,
    eyeOpenness: -1.1,
    cheekWidthRatio: -1.0,
    glossDeviation: -1.2,
  },
  reliabilityByFeature: {
    underEyeDiff: 0.9,
    redness: 0.9,
    eyeOpenness: 0.9,
    cheekWidthRatio: 0.9,
    glossDeviation: 0.9,
  },
  categories: { puffiness: null, skin: null, fatigue: null },
  baselineDays: 10,
  lightingQuality: 0.9,
  shadowDiff: 1,
  skinLocal: {
    rednessAreaRatio: 0.08,
    blemishAreaRatio: 0.05,
    rednessScore: 40,
    blemishScore: 45,
  },
  ...over,
});

const colors = (over: Partial<StyleColorContext> = {}): StyleColorContext => ({
  lip: { h: 355, s: 0.12, l: 0.58, hex: "#BE9A9E" },
  skin: { h: 25, s: 0.35, l: 0.62, hex: "#D9A184" },
  outfit: { h: 225, s: 0.45, l: 0.18, hex: "#1B2A4A" },
  outfitVisible: true,
  hairSideCoverage: 0.7,
  hairVisible: true,
  ...over,
});

const profile = (over: Partial<StylingProfile> = {}): StylingProfile => ({
  genderPreference: "unspecified",
  preferredVibes: [],
  preferredCategories: [],
  excludedCategories: [],
  makeupPreference: "unspecified",
  availableTimeSeconds: 300,
  onboardingDone: true,
  categoryFeedback: {},
  ...over,
});

const adviceFor = (p: StylingProfile | null) =>
  buildLocalAdvice(features(), colors(), {
    occasion: null,
    makeup: null,
    desiredStyle: null,
    referenceAvailable: false,
    profile: p,
  });

describe("gender-aware 기본 카테고리", () => {
  test("남성 기본값: hair/brow/grooming/skin/fashion, 메이크업·립 없음", () => {
    expect(defaultCategoriesForProfile(profile({ genderPreference: "male" })))
      .toEqual(["hair", "brow", "grooming", "skin", "fashion"]);
    const advice = adviceFor(profile({ genderPreference: "male" }));
    const top3 = topPersonalizedRecommendations(
      advice.personalizedRecommendations ?? [],
    );
    expect(top3.length).toBe(3);
    expect(
      top3.every((r) =>
        ["hair", "brow", "grooming", "skin", "fashion"].includes(r.category),
      ),
    ).toBe(true);
    expect(
      (advice.personalizedRecommendations ?? []).every(
        (r) => r.category !== "makeup" && r.category !== "lip",
      ),
    ).toBe(true);
    expect(validateAppearanceAdvice(advice)).not.toBeNull();
  });

  test("여성 기본값: makeup/lip/hair/skin/fashion 중심", () => {
    expect(defaultCategoriesForProfile(profile({ genderPreference: "female" })))
      .toEqual(["makeup", "lip", "hair", "skin", "fashion"]);
    const advice = adviceFor(profile({ genderPreference: "female" }));
    const top3 = topPersonalizedRecommendations(
      advice.personalizedRecommendations ?? [],
    );
    expect(top3.length).toBe(3);
    expect(
      top3.every((r) =>
        ["makeup", "lip", "hair", "skin", "fashion"].includes(r.category),
      ),
    ).toBe(true);
    expect(top3.some((r) => r.category === "makeup" || r.category === "lip"))
      .toBe(true);
    const lip = (advice.personalizedRecommendations ?? []).find(
      (r) => r.category === "lip",
    );
    expect(lip?.colorSwatches?.[0]?.hex).toMatch(/^#[0-9A-F]{6}$/);
    expect(lip?.reason).toContain("오늘 사진 기준");
  });

  test("미설정/unspecified는 중립 기준으로 추천한다", () => {
    for (const p of [null, profile({ genderPreference: "unspecified" })]) {
      const advice = adviceFor(p);
      const top3 = topPersonalizedRecommendations(
        advice.personalizedRecommendations ?? [],
      );
      expect(top3.length).toBe(3);
      expect(
        top3.some((r) => r.personalizationReason.includes("사진에서 눈에 띈")),
      ).toBe(true);
      for (const r of advice.personalizedRecommendations ?? []) {
        expect(r.observation.length).toBeGreaterThan(0);
        expect(r.recommendation.length).toBeGreaterThan(0);
        expect(r.personalizationReason.length).toBeGreaterThan(0);
        expect(r.evidenceConfidence).toBeGreaterThanOrEqual(0);
        expect(r.evidenceConfidence).toBeLessThanOrEqual(1);
      }
    }
  });

  test("메이크업 관심 있는 남성은 명시 선호가 기본값을 이긴다", () => {
    const advice = adviceFor(
      profile({
        genderPreference: "male",
        makeupPreference: "regular",
        preferredCategories: ["lip", "makeup"],
      }),
    );
    const top3 = topPersonalizedRecommendations(
      advice.personalizedRecommendations ?? [],
    );
    expect(top3.some((r) => r.category === "makeup" || r.category === "lip"))
      .toBe(true);
  });

  test("메이크업 관심 없음이면 lip/makeup을 반복 추천하지 않는다", () => {
    const advice = adviceFor(
      profile({ genderPreference: "female", makeupPreference: "none" }),
    );
    expect(
      (advice.personalizedRecommendations ?? []).every(
        (r) => r.category !== "makeup" && r.category !== "lip",
      ),
    ).toBe(true);
    expect(
      (advice.personalizedRecommendations ?? []).some(
        (r) => r.category === "skin",
      ),
    ).toBe(true);
  });

  test("제외 영역은 TOP3와 전체 추천에서 빠진다", () => {
    const advice = adviceFor(
      profile({ genderPreference: "female", excludedCategories: ["hair", "makeup"] }),
    );
    const all = advice.personalizedRecommendations ?? [];
    expect(all.every((r) => r.category !== "hair" && r.category !== "makeup"))
      .toBe(true);
    expect(
      topPersonalizedRecommendations(all).every(
        (r) => r.category !== "hair" && r.category !== "makeup",
      ),
    ).toBe(true);
  });

  test("기준선이 없으면 평소 대비 변화를 만들지 않는다", () => {
    const advice = buildLocalAdvice(
      features({ baselineDays: 0 }),
      colors(),
      {
        occasion: null,
        makeup: null,
        desiredStyle: null,
        referenceAvailable: false,
        profile: profile({ genderPreference: "male" }),
      },
    );
    expect(
      advice.observations.every((o) => o.baselineDifference === null),
    ).toBe(true);
    expect(
      (advice.personalizedRecommendations ?? []).every(
        (r) => !r.observation.includes("평소보다"),
      ),
    ).toBe(true);
  });
});

describe("피드백과 랭킹 공식", () => {
  test("not_helpful 1회는 영구 차단이 아니라 가중 조정만 한다", () => {
    const base = profile({ genderPreference: "female" });
    const once = applyRecommendationFeedback(base, "lip", "not_helpful");
    expect(once.excludedCategories).not.toContain("lip");
    expect(once.categoryFeedback?.lip).toBe(-0.2);
    expect(isCategoryRecommendable("lip", once)).toBe(true);
    expect(preferenceMatchForCategory("lip", once)).toBeLessThan(
      preferenceMatchForCategory("lip", base),
    );
  });

  test("helpful은 가중을 올리고 exclude만 제외에 반영된다", () => {
    const base = profile({ preferredCategories: ["hair"] });
    const helpful = applyRecommendationFeedback(base, "hair", "helpful");
    expect(helpful.categoryFeedback?.hair).toBe(0.2);
    expect(helpful.excludedCategories).toEqual([]);
    const excluded = applyRecommendationFeedback(helpful, "hair", "exclude");
    expect(excluded.excludedCategories).toContain("hair");
    expect(excluded.preferredCategories).not.toContain("hair");
    expect(isCategoryRecommendable("hair", excluded)).toBe(false);
  });

  test("priority = benefit×confidence×preference×context×feasibility/(1+time+effort)", () => {
    const input = {
      expectedVisualBenefit: 0.8,
      evidenceConfidence: 0.9,
      contextCompatibility: 0.9,
      feasibility: 1,
      timeCost: 0.2,
      userEffort: 0.3,
    };
    const preferred = recommendationPriority({ ...input, preferenceMatch: 1 });
    const neutral = recommendationPriority({ ...input, preferenceMatch: 0.5 });
    expect(preferred).toBeCloseTo((0.8 * 0.9 * 0.9) / 1.5, 10);
    expect(preferred).toBeGreaterThan(neutral);
    expect(preferred).toBeLessThanOrEqual(1);
  });

  test("personalizeRecommendations는 제외·메이크업 비선호를 제거하고 재정렬한다", () => {
    const recs = personalizeRecommendations(
      [
        {
          category: "outfit",
          title: "착장 정리",
          targetRegion: "착장",
          reason: "r",
          instructions: ["i"],
          expectedVisualEffect: "e",
          estimatedTimeSeconds: 60,
          confidence: 0.8,
          priority: 0.5,
        },
        {
          category: "lip",
          title: "립",
          targetRegion: "입술",
          reason: "r",
          instructions: ["i"],
          expectedVisualEffect: "e",
          estimatedTimeSeconds: 60,
          confidence: 0.8,
          priority: 0.9,
        },
      ],
      profile({ makeupPreference: "none", preferredCategories: ["fashion"] }),
      { occasion: "면접", desiredVibe: "깔끔한" },
    );
    expect(recs.map((r) => r.category)).toEqual(["fashion"]);
    expect(recs[0]?.personalizationReason).toContain("취향에 맞춰");
  });
});

function ctxFor(userId: string, dataDir: string) {
  const { db } = openUserDb(dataDir, migrationsDir, userId);
  return {
    viewer: { isOwner: true, museId: userId },
    db: () => db,
    invalidateQueries: () => {},
    inference: {
      complete: async () => {
        throw new Error("VISION_FAILED: not used");
      },
    },
  };
}

describe("프로필 CRUD·삭제·격리·validation", () => {
  test("미설정 null → 저장 → 피드백 → 삭제, 알림 설정 보존, 사용자 격리", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-profile-"));
    const ctx = ctxFor("profile-user-a", dataDir) as never;
    const otherCtx = ctxFor("profile-user-b", dataDir) as never;

    expect(await Actions.getProfile.handler(ctx, {})).toEqual({ profile: null });

    await Actions.saveSettings.handler(ctx, {
      alarmEnabled: true,
      alarmSlot: "night",
    });
    const saved = await Actions.saveProfile.handler(ctx, {
      profile: {
        ...profile({ genderPreference: "male" }),
        genderPreference: "male" as const,
        preferredCategories: ["hair", "skin"],
        excludedCategories: ["skin"],
      },
    });
    // 선호와 제외가 겹치면 제외가 이긴다.
    expect(saved.profile.preferredCategories).toEqual(["hair"]);
    expect(saved.profile.excludedCategories).toEqual(["skin"]);

    const loaded = await Actions.getProfile.handler(ctx, {});
    expect(loaded.profile?.genderPreference).toBe("male");
    // 다른 사용자는 격리된 DB라 프로필이 없다.
    expect(await Actions.getProfile.handler(otherCtx, {})).toEqual({
      profile: null,
    });

    const feedback = await Actions.submitRecommendationFeedback.handler(ctx, {
      category: "hair",
      kind: "not_helpful",
    });
    expect(feedback.profile.excludedCategories).not.toContain("hair");
    expect(feedback.profile.categoryFeedback?.hair).toBe(-0.2);
    const excluded = await Actions.submitRecommendationFeedback.handler(ctx, {
      category: "hair",
      kind: "exclude",
    });
    expect(excluded.profile.excludedCategories).toContain("hair");

    expect(await Actions.deletePersonalization.handler(ctx, {})).toEqual({
      profile: null,
    });
    expect(await Actions.getProfile.handler(ctx, {})).toEqual({ profile: null });
    const listed = await Actions.listChecks.handler(ctx, { limit: 60 });
    expect(listed.settings).toEqual({ alarmEnabled: true, alarmSlot: "night" });
  });

  test("validation: 잘못된 카테고리·성별·피드백 키·추가 필드를 거부한다", () => {
    const bad = (p: unknown) =>
      Actions.saveProfile.request.safeParse({ profile: p }).success;
    // 성별 필수: 남성/여성만 저장 가능, 미설정·기타는 거부
    expect(bad({ ...profile(), genderPreference: "male" })).toBe(true);
    expect(bad({ ...profile(), genderPreference: "female" })).toBe(true);
    expect(bad(profile())).toBe(false);
    expect(bad({ ...profile(), genderPreference: "custom" })).toBe(false);
    expect(bad({ ...profile(), genderPreference: "other" })).toBe(false);
    expect(bad({ ...profile(), genderPreference: "male", preferredCategories: ["surgery"] })).toBe(false);
    expect(bad({ ...profile(), genderPreference: "male", categoryFeedback: { surgery: 0.5 } })).toBe(false);
    expect(bad({ ...profile(), genderPreference: "male", categoryFeedback: { hair: 2 } })).toBe(false);
    expect(bad({ ...profile(), genderPreference: "male", availableTimeSeconds: -1 })).toBe(false);
    expect(bad({ ...profile(), genderPreference: "male", name: "홍길동" })).toBe(false);
    expect(
      Actions.submitRecommendationFeedback.request.safeParse({
        category: "surgery",
        kind: "helpful",
      }).success,
    ).toBe(false);
  });

  test("non-owner는 프로필 액션에서 거부된다 (fail-closed)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-profile-owner-"));
    const { db } = openUserDb(dataDir, migrationsDir, "owner-user");
    const ctx = {
      viewer: { isOwner: false, museId: "someone-else" },
      db: () => db,
      invalidateQueries: () => {},
      inference: { complete: async () => ({}) },
    } as never;
    await expect(Actions.getProfile.handler(ctx, {})).rejects.toThrow(/FORBIDDEN/);
    await expect(
      Actions.saveProfile.handler(ctx, {
        profile: { ...profile(), genderPreference: "male" as const },
      }),
    ).rejects.toThrow(/FORBIDDEN/);
    await expect(Actions.deletePersonalization.handler(ctx, {})).rejects.toThrow(
      /FORBIDDEN/,
    );
  });

  test("migration 0006: 기존 settings 데이터 보존하며 컬럼 추가", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-mig0006-"));
    const usersDir = join(dataDir, "users");
    mkdirSync(usersDir, { recursive: true });
    const file = join(usersDir, userDbFileName("legacy-0006"));
    const sqlite = new Database(file, { create: true });
    for (const name of [
      "0001_initial.sql",
      "0002_checks_and_settings.sql",
      "0003_neujoh2_snapshot_anchor_revision.sql",
      "0004_hybrid_idempotency_preference_baseline_revision.sql",
      "0005_experiment_evaluation_tables.sql",
    ]) {
      sqlite.exec(
        readFileSync(join(migrationsDir, name), "utf8").replaceAll(
          "--> statement-breakpoint",
          ";",
        ),
      );
    }
    sqlite.exec(
      "INSERT INTO settings (id, alarm_enabled, alarm_slot) VALUES (1, 1, 'day')",
    );
    sqlite.close();

    const opened = openUserDb(dataDir, migrationsDir, "legacy-0006");
    const columns = (
      opened.sqlite.query("PRAGMA table_info(settings)").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    expect(columns).toContain("styling_profile");
    const ctx = {
      viewer: { isOwner: true, museId: "legacy-0006" },
      db: () => opened.db,
      invalidateQueries: () => {},
      inference: { complete: async () => ({}) },
    } as never;
    expect(await Actions.getProfile.handler(ctx, {})).toEqual({ profile: null });
    const listed = await Actions.listChecks.handler(ctx, { limit: 60 });
    expect(listed.settings.alarmSlot).toBe("day");
  });
});

describe("Luna", () => {
  test("standalone Vision: prompt 전달과 응답 schema validation 유지", async () => {
    const originalFetch = globalThis.fetch;
    let requestBody = "";
    let calls = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls++;
      requestBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          choices: [
            { message: { content: JSON.stringify({ ok: true }) } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const inference = createInference(
        {
          apiKey: "test-key",
          baseUrl: "https://vision.example/v1",
          model: "gpt-6-luna",
          perMinuteLimit: 100,
          dailyLimit: 100,
          globalDailyLimit: 1000,
          totalTimeoutMs: 30_000,
        monthlyCostLimitUsd: 0,
        },
        `standalone-ctx-${Math.random()}`,
      );
      const out = await inference.complete(buildContentPrompt("nerd", null), {
        schema: z.object({ ok: z.boolean() }),
        timeout_secs: 20,
      });
      expect(out).toEqual({ ok: true });
      expect(calls).toBe(1);
      expect(JSON.parse(requestBody).max_completion_tokens).toBe(2000);
      expect(requestBody).toContain("밈은 앱에서 따로 붙여");
      expect(requestBody).toContain("추구미:");
      expect(requestBody).toContain("nerd");

      // schema 위반 응답은 검증에서 걸러져 실패로 처리된다.
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              { message: { content: JSON.stringify({ ok: "yes" }) } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch;
      await expect(
        inference.complete("prompt", {
          schema: z.object({ ok: z.boolean() }),
          timeout_secs: 20,
        }),
      ).rejects.toThrow(/VISION_FAILED/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
