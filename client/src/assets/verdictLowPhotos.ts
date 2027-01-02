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

// general: 점수 구간+촬영 품질만으로 되는 일반 반응.
// positive/negativeAppearance: 외모 방향을 전제하므로 verdict.ts가 검증한
// 해당 방향의 직접 관찰이 있을 때만 후보가 된다 (문구 풀 존재로 열지 않는다).
export type VerdictPhotoPremise = "general" | "positiveAppearance" | "negativeAppearance";

export interface VerdictPhotoEntry {
  id: string;
  tier: VerdictPhotoTier;
  audience: VerdictPhotoAudience;
  premise: VerdictPhotoPremise;
  label: string;
  src: string;
}

const L = VERDICT_LOW_PHOTOS;
const M = VERDICT_MID_PHOTOS;
const H = VERDICT_HIGH_PHOTOS;

export const VERDICT_PHOTO_ENTRIES: VerdictPhotoEntry[] = [
  // 저득점 (0-49) 16장: 남자용 0 · 여자용 1 · 공통 15
  { id: "L1", tier: "low", audience: "common", premise: "general", label: "줴줴이야 고양이", src: L[0] as string },
  { id: "L2", tier: "low", audience: "common", premise: "negativeAppearance", label: "뭘 본 건진 모르겠지만 일단 눈부터 씻자", src: L[1] as string },
  { id: "L3", tier: "low", audience: "common", premise: "general", label: "엉엉슨한 상황", src: L[2] as string },
  { id: "L4", tier: "low", audience: "common", premise: "general", label: "왓더헬리!? 고양이들", src: L[3] as string },
  { id: "L5", tier: "low", audience: "common", premise: "negativeAppearance", label: "슈렉 셀카", src: L[4] as string },
  { id: "L6", tier: "low", audience: "common", premise: "general", label: "진정한 아름다움을 원하노?", src: L[5] as string },
  { id: "L7", tier: "low", audience: "common", premise: "negativeAppearance", label: "낙서 얼굴", src: L[6] as string },
  { id: "L8", tier: "low", audience: "common", premise: "general", label: "추구미: 거울 속 내 모습 / 사진 찍어본 내 모습", src: L[7] as string },
  { id: "L9", tier: "low", audience: "common", premise: "negativeAppearance", label: "비주얼이 안 좋은데?", src: L[8] as string },
  { id: "L10", tier: "low", audience: "common", premise: "negativeAppearance", label: "얼굴 왜 그래요?", src: L[9] as string },
  { id: "L11", tier: "low", audience: "common", premise: "negativeAppearance", label: "본인은 난처하지만 제3자가 볼 땐 재미있는 거예요", src: L[10] as string },
  { id: "L12", tier: "low", audience: "common", premise: "negativeAppearance", label: "얼토당토않은 요구를 하더라도 외모만 괜찮으면 넘어가줄 수 있어", src: L[11] as string },
  { id: "L13", tier: "low", audience: "common", premise: "negativeAppearance", label: "why am I hated", src: L[12] as string },
  { id: "L14", tier: "low", audience: "female", premise: "negativeAppearance", label: "내가 예뻐야할 이유가 없음", src: L[13] as string },
  { id: "L15", tier: "low", audience: "common", premise: "negativeAppearance", label: "ugly → unhappy", src: L[14] as string },
  { id: "L16", tier: "low", audience: "common", premise: "negativeAppearance", label: "정말 끝까지 못생긴 것 같아", src: L[15] as string },
  // 중간 (50-84) 4장: 남자용 1 · 여자용 0 · 공통 3
  { id: "M1", tier: "mid", audience: "common", premise: "negativeAppearance", label: "얼굴은 구경하는 맛이 있긴 하지만 85년쯤 보면 질릴 외모", src: M[0] as string },
  { id: "M2", tier: "mid", audience: "common", premise: "general", label: "따까리라고 불러 주십시오", src: M[1] as string },
  { id: "M3", tier: "mid", audience: "male", premise: "positiveAppearance", label: "저렇게 잘생긴 남자는 죄가 있을 수가 없죠", src: M[2] as string },
  { id: "M4", tier: "mid", audience: "common", premise: "general", label: "어디가 좋아요? 존재.", src: M[3] as string },
  // 고득점 (85-100) 11장: 남자용 3 · 여자용 3 · 공통 5
  { id: "H1", tier: "high", audience: "common", premise: "positiveAppearance", label: "젠장 귀여워", src: H[0] as string },
  { id: "H2", tier: "high", audience: "male", premise: "positiveAppearance", label: "왜 이렇게 여자들이 울면서 기뻐할 만한 상황이 계속 벌어지지?!", src: H[1] as string },
  { id: "H3", tier: "high", audience: "common", premise: "general", label: "한순간도 놓치지 않을 거예요", src: H[2] as string },
  { id: "H4", tier: "high", audience: "male", premise: "positiveAppearance", label: "원래 미남 곁에는 미친 여자들만 붙는 거야", src: H[3] as string },
  { id: "H5", tier: "high", audience: "common", premise: "positiveAppearance", label: "갑자기 뽀뽀하지 않게 조심하자!", src: H[4] as string },
  { id: "H6", tier: "high", audience: "common", premise: "positiveAppearance", label: "음, 저 얼굴에 넘어갔구나", src: H[5] as string },
  { id: "H7", tier: "high", audience: "female", premise: "positiveAppearance", label: "아줌마 너 포기 안해", src: H[6] as string },
  { id: "H8", tier: "high", audience: "common", premise: "general", label: "살짝 내 타입 같아", src: H[7] as string },
  { id: "H9", tier: "high", audience: "male", premise: "positiveAppearance", label: "아저씨도 멋져요, 제 가슴은 두근거리는데요", src: H[8] as string },
  { id: "H10", tier: "high", audience: "female", premise: "positiveAppearance", label: "완전 예뻐", src: H[9] as string },
  { id: "H11", tier: "high", audience: "female", premise: "positiveAppearance", label: "전세계에서 가장 이쁜 사람", src: H[10] as string },
];

export function verdictPhotoTier(score: number): VerdictPhotoTier {
  const s = Math.max(0, Math.min(100, Math.round(score)));
  return s <= 49 ? "low" : s <= 84 ? "mid" : "high";
}

/** 점수대 + 사용자 성별 풀에서 measurementId 해시로 결정론적으로 한 장 고른다.
 * 남 → 남자용+공통, 여·미설정 → 공통만 (여성 전용 문구 PENDING_OWNER).
 * 일반 반응(general)은 촬영 품질과 점수 구간으로 후보가 되고, 외모 방향을
 * 전제한 사진은 premises에 해당 방향이 검증돼 있을 때만 후보가 된다.
 * premises는 문구 조건과 별도로 verdictPhotoPremisesFor가 검증한다. */
export function verdictPhotoFor(
  score: number,
  measurementId?: string | null,
  gender?: "male" | "female" | null,
  context?: {
    reliableCapture: boolean;
    showLowMeme: boolean;
    premises?: readonly ("positiveAppearance" | "negativeAppearance")[];
  },
): string | null {
  const tier = verdictPhotoTier(score);
  if (!Number.isFinite(score) || !context?.reliableCapture || (tier === "low" && !context.showLowMeme)) return null;
  // 원본 분류는 유지하고 저점은 일반 반응만 허용한다. H4는 성별 비하로 제외한다.
  const audience = gender === "male" ? "male" : "common";
  const pool = VERDICT_PHOTO_ENTRIES.filter(
    (e) => e.id !== "H4" && e.tier === tier && (e.audience === "common" || e.audience === audience) &&
      (e.premise === "general" ||
        (tier !== "low" && (context.premises?.includes(e.premise) ?? false))),
  );
  if (pool.length === 0) return null;
  const seed = `${measurementId ?? "legacy"}|${tier}|${audience}|verdict-photo`;
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (pool[(h >>> 0) % pool.length] as VerdictPhotoEntry).src;
}
