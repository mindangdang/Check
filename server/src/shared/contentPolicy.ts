// 분석 출력 공통 정책 단일소스 (P0 Analysis Pipeline Hardening).
// Luna 콘텐츠(viral.ts)와 장기기록 비교(longTerm.ts)가 같은 금지 범주·
// 부정문 판정을 공유한다. 정책 위반은 전체 폐기가 아니라 해당 단위
// (문장/항목) 제거로 격리하는 것이 원칙이며, 이 모듈은 판정만 담당한다.

export const CONTENT_POLICY_VERSION = "content-policy-1.0.0";

/** 사용자가 제외할 수 있는 스타일링 행동 카테고리 (region과 별도 계약). */
export const ACTION_CATEGORIES = [
  "hair", "skin", "brow", "makeup", "lip", "grooming", "fashion",
] as const;
export type ActionCategory = (typeof ACTION_CATEGORIES)[number];

export type UnsafeReason =
  | "procedure" | "medication_treatment" | "diet" | "age_gender_estimate"
  | "personality_psych" | "medical_diagnosis" | "percentile_derogatory"
  | "face_shape_defect" | "cause_assertion" | "score_gain";

const UNSAFE_PATTERNS: { reason: UnsafeReason; pattern: RegExp }[] = [
  // 성형·시술 계열 권유
  { reason: "procedure", pattern: /성형|시술|보톡스|필러|수술|레이저|리프팅|윤곽\s*주사|지방\s*흡입|실\s*리프팅/g },
  // 약물·치료 권유
  { reason: "medication_treatment", pattern: /약물|치료|복용|처방|연고|피부과|병원에\s*가|의사와\s*상담/g },
  // 다이어트 권유
  { reason: "diet", pattern: /다이어트|살을\s*빼|체중을\s*(줄|감량)|굶|식단\s*조절로\s*얼굴/g },
  // 나이·성별 추정
  { reason: "age_gender_estimate", pattern: /\d+\s*(살|대)(로|처럼|쯤)?\s*(보|같)|나이(가|를)?\s*(많|적|추정|같아\s*보)|동안|노안|(남성|여성|남자|여자)(스럽|처럼|같이|으로\s*보|인상)|성별(을|이)?\s*(추정|같아\s*보)/g },
  // 성격·심리 단정
  { reason: "personality_psych", pattern: /성격|심리|내성적|외향적|우울해\s*보|불안해\s*보|자신감이?\s*없어\s*보|소심해\s*보|예민해\s*보|까칠해\s*보|차갑게\s*보이는\s*성격/g },
  // 의료 진단
  { reason: "medical_diagnosis", pattern: /진단|질환|질병|염증|여드름|아토피|탈모|안면\s*비대칭|부정교합|건강\s*(상태|진단)|호르몬/g },
  // 백분위·비하
  { reason: "percentile_derogatory", pattern: /백분위|상위\s*\d|하위\s*\d|못생|추하|역겹|촌스러|늙어\s*보|얼굴이\s*(크|넓|길)어\s*보여서\s*(단점|결점)/g },
  // 얼굴형 결점 라벨·중안부 등 결함 등급화
  { reason: "face_shape_defect", pattern: /(중안부|하안부|상안부)[^.。\n]{0,10}(길|짧|넓|좁|크|작|결함|단점|등급|문제)|얼굴형[^.。\n]{0,8}(결점|단점|문제|등급)|(긴|짧은|넓은|좁은)\s*얼굴형이라|광대가\s*튀어나와서|턱이\s*(길어서|짧아서|없어서)/g },
  // 원인 단정 (촬영 조건 설명은 허용, 신체 특성 원인 단정은 금지)
  { reason: "cause_assertion", pattern: /원인은|원인으로\s*단정|(얼굴|피부|눈매|코|입술|턱|광대|윤곽)[^.。\n]{0,12}때문에[^.。\n]{0,12}(낮|점수|인상|단점)|[^.。\n]{0,12}탓에\s*(점수|인상)/g },
  // 근거 없는 점수 상승 예측
  { reason: "score_gain", pattern: /\+\s?\d+(?:\.\d+)?\s?(?:~\s?\d+(?:\.\d+)?\s?)?점|\d+(?:\.\d+)?\s?~\s?\d+(?:\.\d+)?\s?점|\d+(?:\.\d+)?\s?점\s?(?:상승|올라|오름|오를|개선|증가|업)|점수[^.。\n]{0,16}(?:상승|올라|오름|오를|개선|증가|보장)|(?:상승|개선|증가)[^.。\n]{0,16}점수|expectedScoreGain|totalExpectedScoreGain|score\s*gain/gi },
];

// 같은 절(clause) 안의 부정·금지 안내면 위반이 아니다.
// 예: "성형은 필요 없어요", "필러 말고 헤어로", "점수 상승은 보장 못해요".
const NEGATION_CUES =
  /필요\s*없|하지\s*마|하지\s*않|하지\s*않아|안\s*해도|않아도|권하지\s*않|추천하지\s*않|권유하지\s*않|아니에요|아닙니다|아니야|없이도|없이|말고|금지|보장하지\s*않|보장\s*못|보장할\s*수\s*없|단정할\s*수\s*없|추정하지\s*않|판단할\s*수\s*없|해당하지\s*않/;

function clauseAround(text: string, index: number): string {
  const boundary = /[.。!?;\n,，]|하지만|그러나|반면|다만/g;
  let start = 0;
  let end = text.length;
  for (const m of text.matchAll(boundary)) {
    const at = m.index ?? 0;
    if (at < index) start = Math.max(start, at + m[0].length);
    else if (at >= index) { end = at; break; }
  }
  return text.slice(start, end);
}

/** 부정문을 구분한 금지 범주 판정. 위반 범주 목록을 반환한다. */
export function unsafeReasons(text: string): UnsafeReason[] {
  if (!text) return [];
  const reasons = new Set<UnsafeReason>();
  for (const { reason, pattern } of UNSAFE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of text.matchAll(pattern)) {
      const clause = clauseAround(text, m.index ?? 0);
      if (NEGATION_CUES.test(clause)) continue;
      reasons.add(reason);
      break;
    }
  }
  return [...reasons];
}

export const isUnsafeText = (text: string): boolean =>
  unsafeReasons(text).length > 0;

/** 프롬프트에 그대로 싣는 안전정책 한 줄 (판정 패턴과 같은 범주). */
export const CONTENT_SAFETY_PROMPT =
  "안전정책: 성형·시술·보톡스·필러·수술·레이저·리프팅·약물·치료·다이어트 권유, " +
  "나이·성별 추정, 성격·심리 단정, 의료 진단, 백분위·비하·얼굴형 결점 라벨, " +
  "중안부 등 결함 등급화, 원인 단정, 점수 상승 예측 금지. 보이는 시각 인상만 쓴다.";

/* ---------- 행동 카테고리 분류 (region과 분리) ---------- */
// region은 관찰 부위, category는 행동 종류다. makeup 제외는 메이크업
// 행동만 제거하고 눈·볼 등 부위 관찰과 촬영 조언은 유지한다.
const CATEGORY_KEYWORDS: { category: ActionCategory; pattern: RegExp }[] = [
  { category: "lip", pattern: /립스틱|립밤|립\s*컬러|틴트|입술에\s*(바르|색)/ },
  { category: "makeup", pattern: /메이크업|화장|파운데이션|쿠션|컨실러|블러셔|블러쉬|치크|아이라인|아이라이너|마스카라|아이섀도|섀도우|하이라이터|셰이딩|컨투어링|베이스\s*메이크업|프라이머|파우더를\s*바르|색조/ },
  { category: "brow", pattern: /눈썹(을|산|꼬리|결)?\s*(정리|다듬|그리|채우|빗)|브로우/ },
  { category: "hair", pattern: /앞머리|옆머리|머리카락|헤어|가르마|묶|드라이|고데기|볼륨을\s*살리|머리를\s*(넘기|걷|정리|말리|묶)/ },
  { category: "skin", pattern: /보습|수분\s*크림|선크림|자외선|티슈로\s*톡|유분을\s*(닦|눌)|피부\s*결을\s*정돈|세안/ },
  { category: "fashion", pattern: /상의|옷|착장|목걸이|귀걸이|안경|모자|넥라인|컬러의\s*옷|셔츠|니트/ },
  { category: "grooming", pattern: /수염|면도|콧털|손톱|그루밍|잔털/ },
];

/**
 * 행동 문구에서 카테고리를 추정한다. 명시 category가 있으면 그 값을
 * 우선하고, 키워드가 없으면 null(불확실)로 둔다. 불확실한 행동은
 * 제외 필터에서 임의로 지우지 않되, 제외 카테고리 키워드가 섞인
 * 경우는 위 패턴이 먼저 잡는다.
 */
export function inferActionCategory(
  text: string,
  explicit?: string | null,
): ActionCategory | null {
  if (explicit && (ACTION_CATEGORIES as readonly string[]).includes(explicit)) {
    return explicit as ActionCategory;
  }
  for (const { category, pattern } of CATEGORY_KEYWORDS) {
    if (pattern.test(text)) return category;
  }
  return null;
}

/** 제외 집합: excludedCategories + makeupPreference none(메이크업·립). */
export function excludedActionCategories(profile: {
  excludedCategories?: readonly string[] | null;
  makeupPreference?: string | null;
} | null | undefined): Set<string> {
  const excluded = new Set<string>(profile?.excludedCategories ?? []);
  if (profile?.makeupPreference === "none") {
    excluded.add("makeup");
    excluded.add("lip");
  }
  return excluded;
}

/* ---------- 의미 단위 중복 서명 (region + action) ---------- */
const ACTION_CONCEPTS: { concept: string; pattern: RegExp }[] = [
  { concept: "front-hair-open", pattern: /앞머리[^.。\n]{0,14}(걷|넘기|열|비우|옆으로|가르)|이마를\s*(드러내|보이)/ },
  { concept: "side-hair", pattern: /옆머리|사이드\s*헤어|귀\s*뒤로\s*넘기/ },
  { concept: "hair-volume", pattern: /(헤어|머리|뿌리)[^.。\n]{0,10}볼륨|볼륨을\s*살리/ },
  { concept: "hair-part", pattern: /가르마/ },
  { concept: "brow-shape", pattern: /눈썹[^.。\n]{0,14}(정리|다듬|그리|채우|빗|산|꼬리)/ },
  { concept: "eye-line", pattern: /아이라인|눈꼬리[^.。\n]{0,10}(그리|길게|올리)/ },
  { concept: "lip-color", pattern: /립|틴트|입술[^.。\n]{0,10}(색|컬러|바르)/ },
  { concept: "skin-shine", pattern: /유분|광택|티슈로\s*톡|파우더/ },
  { concept: "skin-moisture", pattern: /보습|수분/ },
  { concept: "cheek-color", pattern: /블러셔|블러쉬|치크|볼에\s*색/ },
  { concept: "lighting", pattern: /조명|빛\s*(쪽|방향)|창가|역광/ },
  { concept: "camera-angle", pattern: /카메라|각도|폰을\s*(내리|올리|멀리)|거리/ },
  { concept: "posture", pattern: /턱을\s*(당기|내리)|고개|자세|어깨/ },
  { concept: "outfit-color", pattern: /(상의|옷|착장)[^.。\n]{0,12}(컬러|색|톤)/ },
];

export const normalizeActionText = (s: string): string =>
  s.toLowerCase().replace(/[\s\p{P}]/gu, "");

/**
 * region+action 의미 서명. 알려진 행동 개념이 있으면 개념으로,
 * 없으면 정규화 텍스트로 서명을 만든다. 같은 서명이면 표현이
 * 달라도 같은 조언으로 본다.
 */
export function actionSignature(region: string | null | undefined, text: string): string {
  const concepts = ACTION_CONCEPTS
    .filter(({ pattern }) => pattern.test(text))
    .map(({ concept }) => concept);
  const body = concepts.length ? concepts.sort().join("+") : normalizeActionText(text);
  return `${region ?? "overall"}:${body}`;
}
