/* ================================================================
 * 스타일링 어드바이저 (advisor-2.0.0)
 *
 * 두 계층으로 구성된다.
 * 1. 로컬 어드바이저 (이 파일): 기기 안에서 측정한 정량 feature
 *    (개인 기준선 대비 z-score, reliability)와 색상 샘플(입술·피부·
 *    상의의 HSL)만으로 부위별 관찰과 지금 실행 가능한 수정안을
 *    만든다. 사진은 서버로 나가지 않는다.
 * 2. Vision 어드바이저 (서버 액션 analyzeStyleVision): 사용자가
 *    명시적으로 동의한 경우에만 Style ROI 이미지를 플랫폼 멀티모달
 *    모델(ctx.inference)에 보내 메이크업·헤어·착장 맥락을 해석한다.
 *    출력은 아래 AppearanceAdvice 스키마로 검증된다.
 *
 * 원칙:
 * - 점수 계산은 기존 Hybrid Scoring Engine이 담당한다. 어드바이저는
 *   점수를 바꾸지 않고, 측정값에 근거한 해석과 행동만 제공한다.
 * - confidence는 검증된 확률이 아니라 근거 충분성 heuristic이다.
 * - 측정되지 않은 사실(착장 색상, 메이크업 여부 등)은 추정하지 않고
 *   null/unavailable로 둔다. 시술·성형·다이어트·장기 관리는 제안하지
 *   않는다. 화장을 하지 않은 사용자에게 화장을 강요하지 않는다.
 * - 추천 우선순위는 priority = benefit * confidence * compatibility
 *   * feasibility / (1 + timeCost + effort) heuristic이며, 검증된
 *   기대 효과가 아니다.
 * ================================================================ */

export const ADVISOR_VERSION = "advisor-2.0.0";

export type AdviceCategory = "lip" | "hair" | "makeup" | "outfit" | "grooming";

export interface ColorSwatch {
  name: string;
  hex: string;
}

export interface AdviceObservation {
  region: string;
  observation: string;
  baselineDifference: string | null;
  visualEffect: string;
  evidence: string[];
  /** 근거 충분성 heuristic 0..1 (검증된 확률 아님) */
  confidence: number;
}

export interface AdviceRecommendation {
  category: AdviceCategory;
  title: string;
  targetRegion: string;
  reason: string;
  instructions: string[];
  expectedVisualEffect: string;
  estimatedTimeSeconds: number | null;
  confidence: number;
  priority: number;
  colorSwatches?: ColorSwatch[];
}

export interface AppearanceAdvice {
  summary: string;
  context: {
    makeupDetected: boolean | null;
    hairVisible: boolean;
    outfitVisible: boolean;
    referenceAvailable: boolean;
  };
  observations: AdviceObservation[];
  recommendations: AdviceRecommendation[];
  limitations: string[];
}

/** 기기 내 색상 샘플 (HSL). 샘플링 실패 시 null. */
export interface HslSample {
  h: number; // 0..360
  s: number; // 0..1
  l: number; // 0..1
  hex: string;
}

export interface StyleColorContext {
  lip: HslSample | null;
  skin: HslSample | null;
  /** 상의 영역 샘플. 착장이 프레임에 없으면 null (추정 금지) */
  outfit: HslSample | null;
  outfitVisible: boolean;
  /** 얼굴 양옆에 머리카락으로 보이는 어두운 영역 비율 0..1 */
  hairSideCoverage: number | null;
  hairVisible: boolean;
}

export interface AdvisorFeatureInput {
  /** feature key -> 기준선 대비 z (양수 = 평소보다 좋음 방향) */
  zByFeature: Record<string, number | null>;
  reliabilityByFeature: Record<string, number>;
  categories: { puffiness: number | null; skin: number | null; fatigue: number | null };
  baselineDays: number;
  /** 촬영 조건: 조명·자세 영향 구분용 */
  lightingQuality: number; // 0..1
  shadowDiff: number | null;
  /** 현재 사진의 국소 피부 표현 (기준선 없이도 관찰 가능). 없으면 null */
  skinLocal?: {
    rednessAreaRatio: number | null;
    blemishAreaRatio: number | null;
    rednessScore: number | null;
    blemishScore: number | null;
  } | null;
}

export interface AdvisorUserContext {
  occasion: string | null;
  /** 사용자가 직접 알려준 메이크업 여부. 모르면 null */
  makeup: boolean | null;
  desiredStyle: string | null;
  referenceAvailable: boolean;
}

const clamp01 = (v: number) =>
  Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
const isFiniteNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
/** 색상 샘플이 유효한 HSL 범위일 때만 사용한다 (NaN 추정 금지) */
function validHsl(c: HslSample | null | undefined): HslSample | null {
  if (!c) return null;
  return isFiniteNum(c.h) && c.h >= 0 && c.h <= 360 &&
    isFiniteNum(c.s) && c.s >= 0 && c.s <= 1 &&
    isFiniteNum(c.l) && c.l >= 0 && c.l <= 1 &&
    typeof c.hex === "string" && /^#[0-9a-fA-F]{6}$/.test(c.hex)
    ? c
    : null;
}

/** 추천 우선순위 heuristic. 모든 입력 0..1 정규화. */
export function recommendationPriority(input: {
  expectedVisualBenefit: number;
  evidenceConfidence: number;
  contextCompatibility: number;
  feasibility: number;
  timeCost: number;
  userEffort: number;
}): number {
  const num =
    clamp01(input.expectedVisualBenefit) *
    clamp01(input.evidenceConfidence) *
    clamp01(input.contextCompatibility) *
    clamp01(input.feasibility);
  return num / (1 + clamp01(input.timeCost) + clamp01(input.userEffort));
}

interface Candidate extends AdviceRecommendation {
  benefit: number;
  compatibility: number;
  feasibility: number;
  effort: number;
}

function finalize(candidates: Candidate[]): AdviceRecommendation[] {
  return candidates
    .map((c) => ({
      category: c.category,
      title: c.title,
      targetRegion: c.targetRegion,
      reason: c.reason,
      instructions: c.instructions,
      expectedVisualEffect: c.expectedVisualEffect,
      estimatedTimeSeconds: c.estimatedTimeSeconds,
      confidence: clamp01(c.confidence),
      priority: recommendationPriority({
        expectedVisualBenefit: c.benefit,
        evidenceConfidence: c.confidence,
        contextCompatibility: c.compatibility,
        feasibility: c.feasibility,
        timeCost: clamp01((c.estimatedTimeSeconds ?? 180) / 300),
        userEffort: c.effort,
      }),
      ...(c.colorSwatches ? { colorSwatches: c.colorSwatches } : {}),
    }))
    .sort((a, b) => b.priority - a.priority);
}

/** 립 팔레트: 피부·상의 색상 맥락으로 고르는 참고용 후보.
 * 단일 사진으로 퍼스널 컬러를 확정하지 않으며, 조명·디스플레이에
 * 따라 실제 발색이 달라진다. */
export function lipPaletteFor(
  colors: StyleColorContext,
): { family: string; swatches: ColorSwatch[]; reason: string } {
  const outfit = colors.outfitVisible ? validHsl(colors.outfit) : null;
  const skin = validHsl(colors.skin);
  // 피부 샘플의 hue가 노란 쪽(>38°)이면 웜, 붉은 쪽이면 쿨 경향 (heuristic)
  const warmSkin = skin ? skin.h >= 34 : null;
  const coolDarkOutfit =
    outfit != null && outfit.l < 0.32 && outfit.h >= 190 && outfit.h <= 280;
  const warmOutfit =
    outfit != null && (outfit.h < 60 || outfit.h > 320) && outfit.s > 0.25;
  if (coolDarkOutfit) {
    return {
      family: "채도를 낮춘 로즈",
      swatches: [
        { name: "뮤트 로즈", hex: "#B4656F" },
        { name: "로즈 베이지", hex: "#C08A7E" },
        { name: "딥 로즈", hex: "#9E4A56" },
      ],
      reason:
        "어두운 쿨톤 상의에는 밝은 오렌지보다 채도를 낮춘 로즈 계열이 얼굴과 상의 사이의 색 대비를 부드럽게 이어줘요.",
    };
  }
  if (warmOutfit || warmSkin) {
    return {
      family: "코랄·테라코타",
      swatches: [
        { name: "소프트 코랄", hex: "#D97762" },
        { name: "테라코타", hex: "#B85C48" },
        { name: "코랄 베이지", hex: "#CE8B6D" },
      ],
      reason:
        "사진상 피부·상의가 따뜻한 색 방향이라 코랄·테라코타 계열이 얼굴 중앙의 생기를 자연스럽게 살려줘요.",
    };
  }
  return {
    family: "로즈 핑크",
    swatches: [
      { name: "로즈 핑크", hex: "#C26D7C" },
      { name: "말린 장미", hex: "#A85D68" },
      { name: "핑크 베이지", hex: "#C48B84" },
    ],
    reason:
      "과하지 않은 로즈 핑크 계열은 대부분의 착장과 무난하게 어울리고 얼굴 중앙에 생기를 더해줘요.",
  };
}

const REGION_LABEL: Record<string, string> = {
  underEye: "눈가·눈 밑",
  eye: "눈매",
  cheek: "볼·광대",
  jaw: "턱·하관",
  contour: "얼굴 윤곽",
  skin: "피부 표현",
  lip: "입술",
  hair: "헤어스타일",
  outfit: "착장 조화",
};

/**
 * 로컬 어드바이저: 정량 feature z-score와 색상 샘플만으로 구조화된
 * 조언을 만든다. 기준선이 없으면(z 없음) 절대값 기반 관찰은 하지
 * 않고 색상·촬영 조건에서 확인 가능한 것만 말한다.
 */
export function buildLocalAdvice(
  features: AdvisorFeatureInput,
  colors: StyleColorContext,
  user: AdvisorUserContext,
): AppearanceAdvice {
  // 기준선이 충분할 때만 평소 대비 변화(z)를 말한다. 기준선 없이
  // z가 들어와도 변화량을 생성하지 않는다.
  const baselineDays = isFiniteNum(features.baselineDays)
    ? Math.max(0, Math.floor(features.baselineDays))
    : 0;
  const hasBaseline = baselineDays >= 5;
  const z = (k: string) => {
    if (!hasBaseline) return null;
    const v = features.zByFeature[k];
    return isFiniteNum(v) ? Math.max(-3, Math.min(3, v)) : null;
  };
  const rel = (k: string) => {
    const v = features.reliabilityByFeature[k];
    return isFiniteNum(v) ? clamp01(v) : 0;
  };
  const lightingQuality = isFiniteNum(features.lightingQuality)
    ? clamp01(features.lightingQuality)
    : 0;
  const lipSample = validHsl(colors.lip);
  const skinSample = validHsl(colors.skin);
  const outfitSample = colors.outfitVisible ? validHsl(colors.outfit) : null;
  const outfitVisible = outfitSample != null;
  const hairSideCoverage =
    isFiniteNum(colors.hairSideCoverage) &&
    colors.hairSideCoverage >= 0 && colors.hairSideCoverage <= 1
      ? colors.hairSideCoverage
      : null;
  const observations: AdviceObservation[] = [];
  const candidates: Candidate[] = [];
  const limitations: string[] = [
    "로컬 분석은 정량 측정값과 색상 샘플만 사용해요. 메이크업·헤어스타일의 세부 맥락은 사진만으로 확정하지 않아요.",
    "confidence는 검증된 확률이 아니라 근거 충분성에 대한 heuristic이에요.",
  ];
  if (!hasBaseline) {
    limitations.push(
      `개인 기준선이 ${baselineDays}일분이라 평소 대비 차이는 아직 제한적으로만 설명할 수 있어요.`,
    );
  }
  if (lightingQuality < 0.55) {
    limitations.push(
      "촬영 조명이 고르지 않아 명암·색상 차이가 실제 얼굴 변화가 아니라 조명 영향일 수 있어요.",
    );
  }
  if (!outfitVisible) {
    limitations.push("착장이 프레임에 충분히 보이지 않아 옷 색상은 분석하지 않았어요.");
  }

  const makeupKnown = user.makeup;
  const makeupAllowed = makeupKnown !== false; // 모르면 강요하지 않는 선에서 제안

  // --- 눈 밑 명암 (underEyeDiff: z 음수 = 평소보다 어두움) ---
  const underEyeZ = z("underEyeDiff");
  if (underEyeZ != null && underEyeZ < -0.6) {
    observations.push({
      region: REGION_LABEL.underEye ?? "눈 밑",
      observation: "눈 밑 명암 대비가 평소보다 강하게 나타나요.",
      baselineDifference: `눈밑 명도 차이 지표가 기준선 대비 ${Math.abs(underEyeZ).toFixed(1)}σ 나쁜 방향이에요.`,
      visualEffect: "얼굴 중앙의 생기가 약해 보이고 피곤한 인상이 먼저 읽혀요.",
      evidence: ["underEyeDiff z-score", "볼-눈밑 CIELAB L* 차이"],
      confidence: clamp01(0.45 + 0.4 * rel("underEyeDiff")),
    });
    if (makeupAllowed) {
      candidates.push({
        category: "makeup",
        title: "눈 밑 삼각존만 얇게 정리하기",
        targetRegion: "눈 밑",
        reason: "눈 밑 명암이 오늘 인상 하락의 핵심 요인 중 하나예요.",
        instructions: [
          "컨실러를 눈 밑 전체가 아닌 어두운 경계선에만 소량 찍어요.",
          "손가락 열로 경계만 풀어 두껍게 쌓이지 않게 해요.",
          "파우더는 아주 얇게, 주름에 끼지 않게 눌러요.",
        ],
        expectedVisualEffect: "눈가 명암 대비가 줄고 얼굴 중앙이 밝아 보여요.",
        estimatedTimeSeconds: 60,
        confidence: clamp01(0.45 + 0.4 * rel("underEyeDiff")),
        priority: 0,
        benefit: clamp01(0.5 + Math.abs(underEyeZ) * 0.25),
        compatibility: makeupKnown ? 1 : 0.7,
        feasibility: 0.9,
        effort: 0.3,
      });
    }
  }

  // --- 볼 붉은기 (redness z 음수 = 평소보다 붉음) ---
  const rednessZ = z("redness");
  if (rednessZ != null && rednessZ < -0.6) {
    observations.push({
      region: REGION_LABEL.cheek ?? "볼",
      observation: "볼 붉은기가 평소보다 강하게 측정돼요.",
      baselineDifference: `붉은기 지표가 기준선 대비 ${Math.abs(rednessZ).toFixed(1)}σ 나쁜 방향이에요.`,
      visualEffect: "피부 표현이 얼룩져 보이고 블러셔를 더하면 과해 보일 수 있어요.",
      evidence: ["redness z-score", "볼-이마 CIELAB a* 차이"],
      confidence: clamp01(0.4 + 0.4 * rel("redness")),
    });
    if (makeupAllowed) {
      candidates.push({
        category: "makeup",
        title: "블러셔는 줄이고 붉은기만 눌러주기",
        targetRegion: "볼",
        reason: "오늘은 볼 붉은기가 이미 강해서 색을 더하면 인상이 무거워져요.",
        instructions: [
          "블러셔는 평소의 절반 이하로, 광대 바깥쪽에만 옅게 올려요.",
          "붉은 경계가 도드라지는 부분만 베이스를 얇게 덧발라 균일하게 맞춰요.",
        ],
        expectedVisualEffect: "피부 표현이 균일해지고 얼굴이 차분해 보여요.",
        estimatedTimeSeconds: 60,
        confidence: clamp01(0.4 + 0.4 * rel("redness")),
        priority: 0,
        benefit: 0.6,
        compatibility: makeupKnown ? 1 : 0.65,
        feasibility: 0.9,
        effort: 0.3,
      });
    }
  }

  // --- 국소 붉은 영역·잡티 (현재 사진 절대 지표, 기준선 불필요) ---
  const skinLocalRaw = features.skinLocal;
  const ratioOrNull = (v: number | null | undefined) =>
    isFiniteNum(v) && v >= 0 && v <= 1 ? v : null;
  const skinLocal = skinLocalRaw
    ? {
        rednessAreaRatio: ratioOrNull(skinLocalRaw.rednessAreaRatio),
        blemishAreaRatio: ratioOrNull(skinLocalRaw.blemishAreaRatio),
      }
    : null;
  if (
    skinLocal &&
    ((skinLocal.rednessAreaRatio ?? 0) >= 0.045 ||
      (skinLocal.blemishAreaRatio ?? 0) >= 0.035)
  ) {
    const redPct = Math.round((skinLocal.rednessAreaRatio ?? 0) * 100);
    const blemishPct = Math.round((skinLocal.blemishAreaRatio ?? 0) * 100);
    observations.push({
      region: REGION_LABEL.skin ?? "피부",
      observation:
        `피부 영역 중 붉은 영역이 약 ${redPct}%, 잡티처럼 보이는 국소 색상 차이가 약 ${blemishPct}%로 측정돼요. ` +
        "전역 톤이 균일해도 국소 영역은 따로 눈에 띌 수 있어요.",
      baselineDifference: null,
      visualEffect: "피부 표현이 부분적으로 얼룩져 보여 전체 인상이 덜 정돈돼 보일 수 있어요.",
      evidence: ["국소 a* 잔차 면적 비율", "국소 색상 잔차 면적 비율"],
      confidence: clamp01(
        0.35 + 0.4 * Math.max(rel("rednessAreaRatio"), rel("blemishAreaRatio")),
      ),
    });
    if (makeupAllowed) {
      candidates.push({
        category: "makeup",
        title: "붉은 부분만 얇게 눌러 균일하게 맞추기",
        targetRegion: "볼·코 주변",
        reason: "전체 베이스를 두껍게 올리는 것보다 붉은 경계만 정리하는 편이 자연스러워요.",
        instructions: [
          "붉은 영역 경계에만 베이스나 컨실러를 소량 찍어 얇게 펴요.",
          "블러셔는 붉은기와 겹치지 않게 광대 바깥쪽에 옅게만 올려요.",
          "잡티처럼 보이는 부분은 점 단위로만 커버하고 주변은 건드리지 않아요.",
        ],
        expectedVisualEffect: "피부 표현이 균일해지고 얼굴이 차분하게 정돈돼 보여요.",
        estimatedTimeSeconds: 60,
        confidence: clamp01(
          0.35 + 0.4 * Math.max(rel("rednessAreaRatio"), rel("blemishAreaRatio")),
        ),
        priority: 0,
        benefit: 0.62,
        compatibility: makeupKnown ? 1 : 0.6,
        feasibility: 0.9,
        effort: 0.3,
      });
    }
    limitations.push(
      "붉은 영역 측정은 블러셔·자연스러운 혈색·조명 색상과 완전히 구분되지 않아요.",
    );
  }

  // --- 광택 편차 (glossDeviation 절대 지표) ---
  const glossZ = z("glossDeviation");
  if (glossZ != null && glossZ < -0.8 && makeupAllowed) {
    observations.push({
      region: REGION_LABEL.skin ?? "피부",
      observation: "특정 부위의 광택이 적정 구간을 벗어나 강하게 반사돼요.",
      baselineDifference: `광택 편차 지표가 기준선 대비 ${Math.abs(glossZ).toFixed(1)}σ 나쁜 방향이에요.`,
      visualEffect: "사진에서 번들거림이 먼저 보여 피부 표현이 무너져 보일 수 있어요.",
      evidence: ["glossDeviation z-score"],
      confidence: clamp01(0.35 + 0.4 * rel("glossDeviation")),
    });
    candidates.push({
      category: "makeup",
      title: "T존·코 옆 광택만 눌러주기",
      targetRegion: "이마·코",
      reason: "광택이 강한 부위만 정리하면 베이스를 다시 하지 않아도 돼요.",
      instructions: [
        "기름종이 또는 티슈로 이마·코 옆을 가볍게 눌러요.",
        "파우더는 광택 부위에만 얇게, 볼 광택은 남겨둬요.",
      ],
      expectedVisualEffect: "피부 표현이 정돈되고 윤곽이 또렷해 보여요.",
      estimatedTimeSeconds: 30,
      confidence: clamp01(0.35 + 0.4 * rel("glossDeviation")),
      priority: 0,
      benefit: 0.55,
      compatibility: makeupKnown ? 1 : 0.6,
      feasibility: 1,
      effort: 0.15,
    });
  }

  // --- 눈 뜨임 (eyeOpenness z 음수 = 평소보다 눈이 덜 떠짐/부음) ---
  const eyeZ = z("eyeOpenness");
  if (eyeZ != null && eyeZ < -0.7) {
    observations.push({
      region: REGION_LABEL.eye ?? "눈매",
      observation: "눈 뜨임 비율이 평소보다 작게 측정돼요.",
      baselineDifference: `눈 뜨임 지표가 기준선 대비 ${Math.abs(eyeZ).toFixed(1)}σ 나쁜 방향이에요.`,
      visualEffect: "눈매가 처져 보여 졸려 보이거나 부어 보이는 인상이 강해져요.",
      evidence: ["eyeOpenness (EAR) z-score"],
      confidence: clamp01(0.4 + 0.4 * rel("eyeOpenness")),
    });
    candidates.push({
      category: makeupKnown ? "makeup" : "grooming",
      title: makeupKnown ? "속눈썹 뿌리만 올려 눈매 열기" : "눈가 붓기 가라앉히고 눈매 열기",
      targetRegion: "눈매",
      reason: "눈 뜨임이 줄어든 날은 눈매를 여는 작은 수정이 인상에 크게 작용해요.",
      instructions: makeupKnown
        ? [
            "뷰러로 속눈썹 뿌리만 가볍게 집어 올려요.",
            "아이라인은 점막 빈틈만 채우고 꼬리는 짧게 유지해요.",
          ]
        : [
            "차가운 물수건이나 손가락 지압으로 눈가를 30초 눌러줘요.",
            "고개를 살짝 들고 시선을 위로 두면 눈매가 열려 보여요.",
          ],
      expectedVisualEffect: "눈이 또렷해 보이고 피곤한 인상이 줄어요.",
      estimatedTimeSeconds: 45,
      confidence: clamp01(0.4 + 0.4 * rel("eyeOpenness")),
      priority: 0,
      benefit: 0.65,
      compatibility: 0.9,
      feasibility: 0.85,
      effort: 0.3,
    });
  }

  // --- 볼 너비/턱선 (붓기 방향) ---
  const cheekZ = z("cheekWidthRatio");
  const jawZ = z("jawSharpness");
  if ((cheekZ != null && cheekZ < -0.7) || (jawZ != null && jawZ < -0.7)) {
    observations.push({
      region: REGION_LABEL.jaw ?? "턱·하관",
      observation: "볼 너비·턱선 지표가 평소보다 부어 보이는 방향으로 측정돼요.",
      baselineDifference:
        cheekZ != null
          ? `볼 너비 비율이 기준선 대비 ${Math.abs(cheekZ).toFixed(1)}σ 나쁜 방향이에요.`
          : `턱선 선명도가 기준선 대비 ${Math.abs(jawZ ?? 0).toFixed(1)}σ 나쁜 방향이에요.`,
      visualEffect: "하관이 무겁게 읽혀 얼굴이 커 보이거나 둔해 보일 수 있어요.",
      evidence: ["cheekWidthRatio / jawSharpness z-score"],
      confidence: clamp01(0.4 + 0.35 * Math.max(rel("cheekWidthRatio"), rel("jawSharpness"))),
    });
    if (colors.hairVisible) {
      candidates.push({
        category: "hair",
        title: "한쪽 옆머리만 귀 뒤로 넘겨 턱선 드러내기",
        targetRegion: "옆머리·턱선",
        reason: "양쪽 옆머리가 볼 옆에 붙으면 하관이 더 넓어 보여요.",
        instructions: [
          "한쪽 옆머리만 귀 뒤로 넘겨 턱선 한쪽을 드러내요.",
          "반대쪽은 자연스럽게 두어 비대칭으로 시선을 분산해요.",
          "정수리 볼륨을 손가락으로 살짝 띄우면 얼굴 비율이 길어 보여요.",
        ],
        expectedVisualEffect: "턱선이 드러나 하관이 가볍고 정돈돼 보여요.",
        estimatedTimeSeconds: 30,
        confidence: 0.55,
        priority: 0,
        benefit: 0.6,
        compatibility: 0.85,
        feasibility: 0.95,
        effort: 0.15,
      });
    }
  }

  // --- 립 색상 (색상 샘플 기반) ---
  if (lipSample) {
    const palette = lipPaletteFor({ ...colors, lip: lipSample, skin: skinSample, outfit: outfitSample, outfitVisible });
    const pale = lipSample.s < 0.22 || lipSample.l > 0.62;
    const strong = lipSample.s > 0.55;
    observations.push({
      region: REGION_LABEL.lip ?? "입술",
      observation: pale
        ? "입술 색이 옅게 표현돼 얼굴 중앙의 색 대비가 약해요."
        : strong
          ? "입술 색 채도가 강해 시선이 입술에 먼저 모여요."
          : "입술 색 채도는 중간 정도로 표현돼 있어요.",
      baselineDifference: null,
      visualEffect: pale
        ? "생기가 약해 보이고 눈 밑 명암이 상대적으로 더 도드라져 보여요."
        : strong
          ? "아이 메이크업·상의와 균형이 맞으면 포인트가 되지만, 과하면 인상이 무거워져요."
          : "얼굴 전체 색 균형을 크게 해치지 않는 수준이에요.",
      evidence: [
        `입술 샘플 HSL h${Math.round(lipSample.h)} s${lipSample.s.toFixed(2)} l${lipSample.l.toFixed(2)}`,
        ...(outfitSample
          ? [`상의 샘플 HSL h${Math.round(outfitSample.h)} s${outfitSample.s.toFixed(2)} l${outfitSample.l.toFixed(2)}`]
          : []),
      ],
      confidence: 0.6,
    });
    if (makeupAllowed && (pale || strong)) {
      candidates.push({
        category: "lip",
        title: pale
          ? `${palette.family} 계열로 입술 중앙에 색 더하기`
          : "립 채도를 한 단계 낮춰 균형 맞추기",
        targetRegion: "입술",
        reason: palette.reason,
        instructions: pale
          ? [
              "입술 전체를 진하게 채우지 말고 중앙에 색을 찍어 바깥쪽으로 펴 발라요.",
              "한 번 바르고 티슈로 눌러 경계를 부드럽게 해요.",
            ]
          : [
              "티슈로 한 번 눌러 채도를 낮추고, 베이지 계열을 중앙에 얹어 톤을 눌러요.",
              "입술 경계는 또렷하게 유지해 인상이 흐려지지 않게 해요.",
            ],
        expectedVisualEffect: pale
          ? "얼굴 중앙에 생기가 돌아 눈 밑 명암이 상대적으로 덜 도드라져 보여요."
          : "시선이 얼굴 전체로 분산돼 인상이 차분해져요.",
        estimatedTimeSeconds: 45,
        confidence: 0.6,
        priority: 0,
        benefit: pale ? 0.7 : 0.5,
        compatibility: makeupKnown ? 1 : 0.55,
        feasibility: 0.9,
        effort: 0.25,
        colorSwatches: palette.swatches,
      });
    }
  }

  // --- 헤어 옆 볼륨 ---
  if (
    colors.hairVisible &&
    hairSideCoverage != null &&
    hairSideCoverage > 0.55 &&
    !candidates.some((c) => c.category === "hair")
  ) {
    observations.push({
      region: REGION_LABEL.hair ?? "헤어스타일",
      observation: "양쪽 옆머리가 얼굴 옆에 붙어 볼륨이 얼굴 주변에 집중돼 있어요.",
      baselineDifference: null,
      visualEffect: "얼굴 폭이 넓어 보이고 목선이 가려져 답답해 보일 수 있어요.",
      evidence: [`얼굴 양옆 머리카락 추정 비율 ${Math.round(hairSideCoverage * 100)}%`],
      confidence: 0.5,
    });
    candidates.push({
      category: "hair",
      title: "옆머리 한쪽만 귀 뒤로 넘기기",
      targetRegion: "옆머리",
      reason: "한쪽만 넘겨도 목선과 턱선이 드러나 인상이 정돈돼요.",
      instructions: [
        "더 무겁게 보이는 쪽 옆머리를 귀 뒤로 넘겨요.",
        "잔머리는 손가락에 물을 묻혀 가볍게 정리해요.",
      ],
      expectedVisualEffect: "얼굴 주변 볼륨이 줄고 목선이 드러나 가벼워 보여요.",
      estimatedTimeSeconds: 20,
      confidence: 0.5,
      priority: 0,
      benefit: 0.5,
      compatibility: 0.85,
      feasibility: 0.95,
      effort: 0.1,
    });
  }

  // --- 착장 조화 (보이는 경우만) ---
  if (outfitVisible && outfitSample && skinSample) {
    const contrast = Math.abs(outfitSample.l - skinSample.l);
    observations.push({
      region: REGION_LABEL.outfit ?? "착장",
      observation:
        contrast > 0.45
          ? "상의와 얼굴 사이의 명도 대비가 강한 편이에요."
          : "상의와 얼굴 사이의 명도 대비는 부드러운 편이에요.",
      baselineDifference: null,
      visualEffect:
        contrast > 0.45
          ? "얼굴이 또렷해 보이는 대신 메이크업이 옅으면 얼굴이 비어 보일 수 있어요."
          : "전체 인상이 부드럽지만 립·눈매 포인트가 없으면 흐릿해 보일 수 있어요.",
      evidence: [`상의-피부 명도 차이 ${contrast.toFixed(2)}`],
      confidence: 0.55,
    });
  }

  const recommendations = finalize(candidates);
  const top = recommendations[0];
  const summary = top
    ? `오늘은 ${top.targetRegion} 쪽 수정이 가장 효과가 커 보여요. ${top.title}부터 해보세요.`
    : observations.length > 0
      ? "측정값상 크게 손볼 부분은 없어요. 지금 스타일을 유지해도 좋아요."
      : "기준선과 색상 정보가 아직 부족해 구체적인 수정안은 제한적이에요. 기록이 쌓이면 평소 대비 분석이 정밀해져요.";

  return {
    summary,
    context: {
      makeupDetected: makeupKnown,
      hairVisible: colors.hairVisible,
      outfitVisible,
      referenceAvailable: user.referenceAvailable,
    },
    observations,
    recommendations,
    limitations,
  };
}

/** Vision/외부 입력으로 들어온 조언의 구조 검증 (스키마 위반 시 null).
 * 서버 액션은 zod 스키마로 1차 검증하고, 이 함수는 클라이언트 표시 전
 * 방어 검증과 테스트에 쓴다. */
export function validateAppearanceAdvice(v: unknown): AppearanceAdvice | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const a = v as Record<string, unknown>;
  const nonEmptyString = (x: unknown): x is string =>
    typeof x === "string" && x.trim().length > 0 && x.length <= 2000;
  const stringArray = (x: unknown): x is string[] =>
    Array.isArray(x) && x.length <= 50 && x.every(nonEmptyString);
  const unitInterval = (x: unknown): x is number =>
    isFiniteNum(x) && x >= 0 && x <= 1;
  if (!nonEmptyString(a.summary)) return null;
  const ctx = a.context as Record<string, unknown> | undefined;
  if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) return null;
  if (!(ctx.makeupDetected === null || typeof ctx.makeupDetected === "boolean")) return null;
  if (typeof ctx.hairVisible !== "boolean" || typeof ctx.outfitVisible !== "boolean") return null;
  if (typeof ctx.referenceAvailable !== "boolean") return null;
  if (!Array.isArray(a.observations) || a.observations.length > 50) return null;
  if (!Array.isArray(a.recommendations) || a.recommendations.length > 50) return null;
  if (!stringArray(a.limitations)) return null;
  const cats = ["lip", "hair", "makeup", "outfit", "grooming"];
  for (const o of a.observations as unknown[]) {
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    const obs = o as Record<string, unknown>;
    if (!nonEmptyString(obs.region) || !nonEmptyString(obs.observation)) return null;
    if (!(obs.baselineDifference === null || nonEmptyString(obs.baselineDifference))) return null;
    if (!nonEmptyString(obs.visualEffect) || !stringArray(obs.evidence)) return null;
    if (!unitInterval(obs.confidence)) return null;
  }
  for (const r of a.recommendations as unknown[]) {
    if (!r || typeof r !== "object" || Array.isArray(r)) return null;
    const rec = r as Record<string, unknown>;
    if (typeof rec.category !== "string" || !cats.includes(rec.category)) return null;
    if (!nonEmptyString(rec.title) || !nonEmptyString(rec.targetRegion)) return null;
    if (!nonEmptyString(rec.reason) || !stringArray(rec.instructions)) return null;
    if (rec.instructions.length === 0) return null;
    if (!nonEmptyString(rec.expectedVisualEffect)) return null;
    if (
      !(rec.estimatedTimeSeconds === null ||
        (isFiniteNum(rec.estimatedTimeSeconds) &&
          rec.estimatedTimeSeconds >= 0 && rec.estimatedTimeSeconds <= 3600))
    ) return null;
    if (!unitInterval(rec.confidence)) return null;
    if (!unitInterval(rec.priority)) return null;
    if (rec.colorSwatches !== undefined) {
      if (!Array.isArray(rec.colorSwatches) || rec.colorSwatches.length > 12) return null;
      for (const sw of rec.colorSwatches as unknown[]) {
        if (!sw || typeof sw !== "object" || Array.isArray(sw)) return null;
        const swatch = sw as Record<string, unknown>;
        if (!nonEmptyString(swatch.name) || typeof swatch.hex !== "string") return null;
        if (!/^#[0-9a-fA-F]{6}$/.test(swatch.hex)) return null;
      }
    }
  }
  return v as AppearanceAdvice;
}

/** 추천을 시간대별 티어로 나눈다: 지금 바로(≤60초) / 시간이 조금 있다면. */
export function tierRecommendations(recs: AdviceRecommendation[]): {
  now: AdviceRecommendation[];
  later: AdviceRecommendation[];
} {
  const sorted = recs
    .filter((r) => isFiniteNum(r.priority))
    .sort((a, b) => b.priority - a.priority);
  const now = sorted
    .filter((r) => (r.estimatedTimeSeconds ?? 999) <= 60)
    .slice(0, 3);
  const nowSet = new Set(now);
  const later = sorted.filter((r) => !nowSet.has(r)).slice(0, 4);
  return { now, later };
}
