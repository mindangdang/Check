// 팩폭 사진 분류 레지스트리와 선택 로직 (Owner 지시 2026-12-27).
// 점수대 저(0-49)/중(50-84)/고(85-100) × 대상 남자용/여자용/공통 9개 분류.
// 분류 기준: 사진에 잘생김·남자(미남·아저씨 포함) 언급이 있으면 남자용,
// 예쁨·여자(아줌마 포함) 언급이 있으면 여자용, 그 외 공통.
// 전체 분류표와 근거는 docs/VERDICT-PHOTOS.md.
// 사진 원본은 스냅샷 push가 바이너리를 지원하지 않아 data URI로 인라인하고,
// 요청 크기 제한 때문에 점수대별 모듈로 나눴다.
import { VERDICT_LOW_PHOTOS_A } from "./verdictPhotosLowA";
import { VERDICT_LOW_PHOTOS_B } from "./verdictPhotosLowB";
import { VERDICT_MID_PHOTOS } from "./verdictPhotosMid";
import { VERDICT_HIGH_PHOTOS } from "./verdictPhotosHigh";

export { VERDICT_HIGH_PHOTOS, VERDICT_MID_PHOTOS };
export const VERDICT_LOW_PHOTOS: string[] = [...VERDICT_LOW_PHOTOS_A, ...VERDICT_LOW_PHOTOS_B];

export type VerdictPhotoTier = "low" | "mid" | "high";
export type VerdictPhotoAudience = "male" | "female" | "common";

// general: 이미지별 점수 구간+촬영 품질만으로 되는 일반 반응.
// positive/negativeAppearance: 외모 방향을 전제하는 특징 전제형이다.
// 방향(긍정/부정)만으로는 열리지 않는다. premiseFactIds에 명시된 개별
// 관찰 ID가 검증됐을 때만 후보가 되며, 현재 어떤 관찰도 전체 외모
// 방향을 전제하지 않으므로 premiseFactIds는 비어 있다(fail-closed).
// Owner가 이미지별 관찰 매핑을 승인하면 그때 채운다. 문구 풀 존재나
// 무관한 high 관찰 하나로 열지 않는다.
export type VerdictPhotoPremise = "general" | "positiveAppearance" | "negativeAppearance";
export type VerdictPhotoExposure = "approved" | "excluded" | "pending_owner";

export interface VerdictPhotoEntry {
  id: string;
  tier: VerdictPhotoTier;
  /** 이미지별 허용 점수 구간. 특징 조건이 이 구간을 우회하지 못한다. */
  scoreBand: { min: number; max: number };
  audience: VerdictPhotoAudience;
  premise: VerdictPhotoPremise;
  /** 특징 전제형이 요구하는 개별 관찰 ID. 비어 있으면 후보가 되지 않는다. */
  premiseFactIds: readonly string[];
  exposure: VerdictPhotoExposure;
  provenance: "owner-2026-12-27";
  label: string;
  src: string;
}

const L = VERDICT_LOW_PHOTOS;
const M = VERDICT_MID_PHOTOS;
const H = VERDICT_HIGH_PHOTOS;

export const VERDICT_PHOTO_ENTRIES: VerdictPhotoEntry[] = [
  // 저득점 (0-49) 16장: 남자용 0 · 여자용 1 · 공통 15
  { id: "L1", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "줴줴이야 고양이", src: L[0] as string },
  { id: "L2", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "뭘 본 건진 모르겠지만 일단 눈부터 씻자", src: L[1] as string },
  { id: "L3", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "엉엉슨한 상황", src: L[2] as string },
  { id: "L4", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "왓더헬리!? 고양이들", src: L[3] as string },
  { id: "L5", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "슈렉 셀카", src: L[4] as string },
  { id: "L6", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "진정한 아름다움을 원하노?", src: L[5] as string },
  { id: "L7", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "낙서 얼굴", src: L[6] as string },
  { id: "L8", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "추구미: 거울 속 내 모습 / 사진 찍어본 내 모습", src: L[7] as string },
  { id: "L9", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "비주얼이 안 좋은데?", src: L[8] as string },
  { id: "L10", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "얼굴 왜 그래요?", src: L[9] as string },
  { id: "L11", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "본인은 난처하지만 제3자가 볼 땐 재미있는 거예요", src: L[10] as string },
  { id: "L12", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "얼토당토않은 요구를 하더라도 외모만 괜찮으면 넘어가줄 수 있어", src: L[11] as string },
  { id: "L13", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "why am I hated", src: L[12] as string },
  { id: "L14", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "female", premise: "negativeAppearance", premiseFactIds: [], exposure: "pending_owner", provenance: "owner-2026-12-27", label: "내가 예뻐야할 이유가 없음", src: L[13] as string },
  { id: "L15", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "ugly → unhappy", src: L[14] as string },
  { id: "L16", tier: "low", scoreBand: { min: 0, max: 49 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "정말 끝까지 못생긴 것 같아", src: L[15] as string },
  // 중간 (50-84) 4장: 남자용 1 · 여자용 0 · 공통 3
  { id: "M1", tier: "mid", scoreBand: { min: 50, max: 84 }, audience: "common", premise: "negativeAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "얼굴은 구경하는 맛이 있긴 하지만 85년쯤 보면 질릴 외모", src: M[0] as string },
  { id: "M2", tier: "mid", scoreBand: { min: 50, max: 84 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "따까리라고 불러 주십시오", src: M[1] as string },
  { id: "M3", tier: "mid", scoreBand: { min: 50, max: 84 }, audience: "male", premise: "positiveAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "저렇게 잘생긴 남자는 죄가 있을 수가 없죠", src: M[2] as string },
  { id: "M4", tier: "mid", scoreBand: { min: 50, max: 84 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "어디가 좋아요? 존재.", src: M[3] as string },
  // 고득점 (85-100) 11장: 남자용 3 · 여자용 3 · 공통 5
  { id: "H1", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "common", premise: "positiveAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "젠장 귀여워", src: H[0] as string },
  { id: "H2", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "male", premise: "positiveAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "왜 이렇게 여자들이 울면서 기뻐할 만한 상황이 계속 벌어지지?!", src: H[1] as string },
  { id: "H3", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "한순간도 놓치지 않을 거예요", src: H[2] as string },
  { id: "H4", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "male", premise: "positiveAppearance", premiseFactIds: [], exposure: "excluded", provenance: "owner-2026-12-27", label: "원래 미남 곁에는 미친 여자들만 붙는 거야", src: H[3] as string },
  { id: "H5", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "common", premise: "positiveAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "갑자기 뽀뽀하지 않게 조심하자!", src: H[4] as string },
  { id: "H6", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "common", premise: "positiveAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "음, 저 얼굴에 넘어갔구나", src: H[5] as string },
  { id: "H7", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "female", premise: "positiveAppearance", premiseFactIds: [], exposure: "pending_owner", provenance: "owner-2026-12-27", label: "아줌마 너 포기 안해", src: H[6] as string },
  { id: "H8", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "common", premise: "general", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "살짝 내 타입 같아", src: H[7] as string },
  { id: "H9", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "male", premise: "positiveAppearance", premiseFactIds: [], exposure: "approved", provenance: "owner-2026-12-27", label: "아저씨도 멋져요, 제 가슴은 두근거리는데요", src: H[8] as string },
  { id: "H10", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "female", premise: "positiveAppearance", premiseFactIds: [], exposure: "pending_owner", provenance: "owner-2026-12-27", label: "완전 예뻐", src: H[9] as string },
  { id: "H11", tier: "high", scoreBand: { min: 85, max: 100 }, audience: "female", premise: "positiveAppearance", premiseFactIds: [], exposure: "pending_owner", provenance: "owner-2026-12-27", label: "전세계에서 가장 이쁜 사람", src: H[10] as string },
];

export function verdictPhotoTier(score: number): VerdictPhotoTier {
  const s = Math.max(0, Math.min(100, Math.round(score)));
  return s <= 49 ? "low" : s <= 84 ? "mid" : "high";
}

/** 이미지별 점수 구간·노출 승인·대상·전제 관찰·촬영 품질을 모두
 * 독립적으로 검증하고 전부 충족할 때만 후보로 삼는다. 남 → 남자용+공통,
 * 여 → 여자용+공통(여성 전용은 pending_owner라 아직 열리지 않음),
 * 미설정 → 공통만. 특징 조건 충족이 점수 구간을 우회하지 않는다. */
export function verdictPhotoFor(
  score: number,
  measurementId?: string | null,
  gender?: "male" | "female" | null,
  context?: {
    reliableCapture: boolean;
    showLowMeme: boolean;
    eligibleFactIds?: readonly string[];
  },
): string | null {
  if (!Number.isFinite(score) || !context?.reliableCapture) return null;
  const rounded = Math.max(0, Math.min(100, Math.round(score)));
  const tier = verdictPhotoTier(rounded);
  if (tier === "low" && !context.showLowMeme) return null;
  const audiences: VerdictPhotoAudience[] = gender === "male" ? ["male", "common"]
    : gender === "female" ? ["female", "common"] : ["common"];
  const eligible = new Set(context.eligibleFactIds ?? []);
  const pool = VERDICT_PHOTO_ENTRIES.filter(
    (e) => e.exposure === "approved" &&
      rounded >= e.scoreBand.min && rounded <= e.scoreBand.max &&
      audiences.includes(e.audience) &&
      (e.premise === "general" ||
        (tier !== "low" && e.premiseFactIds.some(id => eligible.has(id)))),
  );
  if (pool.length === 0) return null;
  const seed = `${measurementId ?? "legacy"}|${tier}|${gender === "male" ? "male" : "common"}|verdict-photo`;
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (pool[(h >>> 0) % pool.length] as VerdictPhotoEntry).src;
}
