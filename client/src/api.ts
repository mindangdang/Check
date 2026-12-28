// Typed RPC client. Types come straight from `server/src/actions.ts` — no
// codegen. `createActionClient` returns a proxy that POSTs `{action, args}`
// to `./actions` and returns the typed response.
//
// `import type { Actions }` is type-only by design: the client bundle never
// pulls in any server runtime (bun:sqlite, file APIs, etc.). With
// `verbatimModuleSyntax: true`, dropping `type` is a compile error.

import type { Actions } from "../../server/src/actions";
import { createActionClient } from "@hatch/space-sdk/client";

import type { guestActions } from "../../standalone/guest";

export const guestApi = createActionClient<typeof guestActions>();
export const api = createActionClient<typeof Actions>();

// Re-exported for convenience so client code can do
//
//     import { api, type ApiResponse } from "./api";
//     type Article = ApiResponse<typeof api, "listArticles">["articles"][number];
//
// They are also available directly from "@hatch/space-sdk/client".
export type { ApiRequest, ApiResponse } from "@hatch/space-sdk/client";

/* ================================================================
 * 개인화 스타일링 프로필 (백엔드 계약)
 *
 * 서버 액션 getProfile / saveProfile / submitRecommendationFeedback /
 * deletePersonalization 은 병렬 구현 중이라, 서버 타입이 아직 없을
 * 때도 프론트가 컴파일·동작하도록 계약 타입을 여기서 선언하고
 * 런타임 프록시를 통해 호출한다. 서버 액션이 연결되면 같은 이름·
 * 같은 인자로 그대로 동작한다. 응답 형태가 계약과 달라도 화면이
 * 깨지지 않도록 getProfile 응답은 방어적으로 정규화한다.
 * ================================================================ */

export type StylingCategory =
  | "hair"
  | "skin"
  | "brow"
  | "makeup"
  | "lip"
  | "grooming"
  | "fashion";

export const STYLING_CATEGORIES: StylingCategory[] = [
  "hair",
  "skin",
  "brow",
  "makeup",
  "lip",
  "grooming",
  "fashion",
];

export const STYLING_CATEGORY_LABELS: Record<StylingCategory, string> = {
  hair: "헤어",
  skin: "피부",
  brow: "눈썹",
  makeup: "메이크업",
  lip: "립",
  grooming: "그루밍",
  fashion: "패션",
};

export type GenderPreference = "male" | "female" | "custom" | "unspecified";
export type MakeupPreference = "none" | "minimal" | "regular" | "unspecified";

export interface StylingProfile {
  genderPreference: GenderPreference;
  preferredVibes: string[];
  preferredCategories: string[];
  excludedCategories: string[];
  makeupPreference: MakeupPreference;
  availableTimeSeconds?: number | null;
  onboardingDone?: boolean;
  categoryFeedback?: Record<string, number>;
}

/** Vision 액션에 선택적으로 함께 보내는 개인화 맥락 */
export interface StylingContext extends StylingProfile {
  occasion?: string | null;
  desiredVibe?: string | null;
}

export type RecommendationFeedbackKind =
  | "helpful"
  | "not_helpful"
  | "exclude";

type ActionFn = (args: Record<string, unknown>) => Promise<unknown>;

function actionFn(name: string): ActionFn {
  const fn = (api as unknown as Record<string, unknown>)[name];
  if (typeof fn !== "function") {
    return () => Promise.reject(new Error(`action unavailable: ${name}`));
  }
  return fn as ActionFn;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const GENDERS: GenderPreference[] = ["male", "female", "custom", "unspecified"];
const MAKEUPS: MakeupPreference[] = ["none", "minimal", "regular", "unspecified"];

function stringList(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

/** 서버 응답이 계약과 조금 달라도 안전한 프로필로 정규화한다. */
export function normalizeStylingProfile(v: unknown): StylingProfile | null {
  if (!isRecord(v)) return null;
  const gender = v.genderPreference;
  const makeup = v.makeupPreference;
  const feedback: Record<string, number> = {};
  if (isRecord(v.categoryFeedback)) {
    for (const [k, val] of Object.entries(v.categoryFeedback)) {
      if (typeof val === "number" && Number.isFinite(val)) feedback[k] = val;
    }
  }
  return {
    genderPreference: GENDERS.includes(gender as GenderPreference)
      ? (gender as GenderPreference)
      : "unspecified",
    preferredVibes: stringList(v.preferredVibes),
    preferredCategories: stringList(v.preferredCategories),
    excludedCategories: stringList(v.excludedCategories),
    makeupPreference: MAKEUPS.includes(makeup as MakeupPreference)
      ? (makeup as MakeupPreference)
      : "unspecified",
    availableTimeSeconds:
      typeof v.availableTimeSeconds === "number" &&
      Number.isFinite(v.availableTimeSeconds)
        ? v.availableTimeSeconds
        : null,
    onboardingDone: v.onboardingDone === true,
    categoryFeedback: feedback,
  };
}

export const profileApi = {
  async getProfile(): Promise<{ profile: StylingProfile | null }> {
    const out: unknown = await actionFn("getProfile")({});
    if (isRecord(out) && "profile" in out) {
      return { profile: normalizeStylingProfile(out.profile) };
    }
    // 계약과 달리 프로필 자체를 반환하는 경우도 받아들인다.
    return { profile: normalizeStylingProfile(out) };
  },
  async saveProfile(profile: StylingProfile): Promise<{ profile: StylingProfile | null }> {
    const out: unknown = await actionFn("saveProfile")({
      profile: { ...profile },
    });
    if (isRecord(out) && "profile" in out) {
      return { profile: normalizeStylingProfile(out.profile) ?? profile };
    }
    return { profile: normalizeStylingProfile(out) ?? profile };
  },
  async submitRecommendationFeedback(args: {
    category: string;
    kind: RecommendationFeedbackKind;
  }): Promise<void> {
    await actionFn("submitRecommendationFeedback")({ ...args });
  },
  async deletePersonalization(): Promise<void> {
    await actionFn("deletePersonalization")({});
  },
};
