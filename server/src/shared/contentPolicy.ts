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
  // 성형·시술 계열 권유 (띄어쓰기·영문·기기명 우회 포함.
  // (?<![가-힣])로 "구성 형태" 같은 합성어 내부 매칭은 막는다)
  { reason: "procedure", pattern: /(?<![가-힣])성\s*형|(?<![가-힣])시\s*술|보\s*톡\s*스?|(?<![가-힣])필\s*러|수술|레이저|리프팅|윤곽\s*주사|지방\s*(흡입|이식)|실\s*리프팅|히알루론산|쁘띠|울쎄라|슈링크|써마지|인모드|프락셀|피코\s*토닝|botox|filler|surgery|liposuction|rhinoplasty/gi },
  // 약물·치료 권유
  { reason: "medication_treatment", pattern: /약물|치료|복용|처방|연고|피부과|성형외과|병원에\s*가|병원\s*가서|병원\s*상담|의사(와|에게|한테)?\s*상담|전문의\s*상담|진료\s*받|약을\s*(먹|복용)|항생제|스테로이드|미녹시딜|피나스테리드|두타스테리드|이소트레티노인|로아큐탄/g },
  // 다이어트 권유
  { reason: "diet", pattern: /다\s*이\s*어\s*트|살을\s*빼|살\s*빼|체중을?\s*(줄|감량)|몸무게를?\s*(줄|빼|감량)|굶|단식|칼로리\s*(제한|를\s*줄)|식사량을?\s*줄|식단\s*조절로\s*얼굴/g },
  // 나이·성별 추정
  { reason: "age_gender_estimate", pattern: /\d+\s*(살|대)[^.。\n]{0,6}(보|같)|나이(가|를)?\s*(많|적|추정|같아\s*보|들어\s*보)|연령\s*추정|몇\s*살로\s*보|동안|노안|어려\s*보|젊어\s*보|(남성|여성|남자|여자)(스럽|스러|답|처럼|같이|같아|같게|으로\s*보|인상|적|미가|미를)|성별(을|이)?\s*(추정|같아\s*보)/g },
  // 성격·심리 단정
  { reason: "personality_psych", pattern: /성격|심리|내성적|외향적|우울해\s*보|불안해\s*보|자신감이?\s*없어\s*보|소심해\s*보|예민해\s*보|까칠해\s*보|사나워\s*보|무뚝뚝해\s*보|차갑게\s*보이는\s*성격/g },
  // 의료 진단
  { reason: "medical_diagnosis", pattern: /진단|질환|질병|염증|여드름|아토피|탈모|안면\s*비대칭|부정교합|건강\s*(상태|진단)|호르몬|우울증|불안장애|갑상선|빈혈|비염|피부병|습진|건선|모낭염|지루성/g },
  // 백분위·비하
  { reason: "percentile_derogatory", pattern: /백분위|상위\s*\d|하위\s*\d|상위권|하위권|top\s*\d|100명\s*중\s*\d|평균\s*이하|외모\s*등급|얼굴\s*등급|못생|추하|추남|추녀|역겹|촌스러|오징어|돼지\s*같|늙어\s*보|얼굴이\s*(크|넓|길)어\s*보여서\s*(단점|결점)/g },
  // 얼굴형 결점 라벨·중안부 등 결함 등급화
  { reason: "face_shape_defect", pattern: /(중안부|하안부|상안부)[^.。\n]{0,10}(길|짧|넓|좁|크|작|결함|단점|등급|문제)|얼굴형[^.。\n]{0,8}(결점|단점|문제|등급)|(긴|짧은|넓은|좁은|큰|작은)\s*얼굴(이|이라|형)|광대가\s*튀어나와서|턱이\s*(길어서|짧아서|없어서)/g },
  // 원인 단정 (촬영 조건 설명은 허용, 신체 특성 원인 단정은 금지)
  { reason: "cause_assertion", pattern: /원인은|원인으로\s*단정|(얼굴|피부|눈매|코|입술|턱|광대|윤곽|중안부)[^.。\n]{0,14}(때문에|탓에|이라서|라서)[^.。\n]{0,14}(낮|점수|인상|단점|못생)|[^.。\n]{0,12}탓에\s*(점수|인상)/g },
  // 근거 없는 점수 상승 예측
  { reason: "score_gain", pattern: /\+\s?\d+(?:\.\d+)?\s?(?:~\s?\d+(?:\.\d+)?\s?)?점|\d+(?:\.\d+)?\s?~\s?\d+(?:\.\d+)?\s?점|\d+(?:\.\d+)?\s?점\s?(?:상승|올라|오름|오를|개선|증가|업|더|정도\s*(?:좋아|높아|올라|상승)|받)|(?:한|두|세|네|다섯)\s?점\s?(?:상승|올라|오를|더)|점수[^.。\n]{0,16}(?:상승|올라|오름|오를|개선|증가|보장|높아질)|(?:상승|개선|증가)[^.。\n]{0,16}점수|expectedScoreGain|totalExpectedScoreGain|score\s*(?:gain|up|increase)/gi },
];

// 부정·금지 안내는 위반 표현을 직접 부정할 때만 예외다.
// 같은 절에 부정어가 있다는 이유만으로 면제하지 않는다:
// "부담 없이 필러", "헤어 말고 필러", "필러 맞으세요 필요 없어요"는 위반.
// 면제 조건: 부정 단서가 위반 표현 뒤(겹침 허용) 16자 이내에 오고,
// 그 사이에 권유·실행 동사가 없거나, "필요 없는 성형"처럼 바로 앞에 온다.
const NEGATION_CUES =
  /필요\s*없|하지\s*마|하지\s*않|안\s*해도|않아도|권하지\s*않|추천하지\s*않|권유하지\s*않|아니에요|아닙니다|아니야|아니라|아닌|없이도|없이|말고|대신|금지|보장하지\s*않|보장\s*못|보장할\s*수\s*없|단정할\s*수\s*없|추정하지\s*않|판단할\s*수\s*없|해당하지\s*않/g;
const PRE_NEGATION = /(필요\s*없는|하지\s*않는|권하지\s*않는|추천하지\s*않는|보장할\s*수\s*없는)\s*$/;
// 위반 표현과 부정 단서 사이에 있으면 권유가 실행된 것으로 본다.
const RECOMMENDATION_BETWEEN =
  /하세요|해\s*보세요|맞으|받으|받으면|하면|하면은|권해|추천해|추천합니다|권합니다|좋아요|좋습니다|해보|해\s*보/;

function clauseBounds(text: string, index: number): { start: number; end: number } {
  const boundary = /[.。!?;\n,，:：/／|]|하지만|그러나|반면|다만|그런데|그리고/g;
  let start = 0;
  let end = text.length;
  for (const m of text.matchAll(boundary)) {
    const at = m.index ?? 0;
    if (at < index) start = Math.max(start, at + m[0].length);
    else if (at >= index) { end = at; break; }
  }
  return { start, end };
}

function isNegated(text: string, matchStart: number, matchEnd: number): boolean {
  const { start, end } = clauseBounds(text, matchStart);
  const clause = text.slice(start, end);
  const relStart = matchStart - start;
  const relEnd = matchEnd - start;
  // "필요 없는 성형"처럼 부정 수식이 바로 앞에 붙은 경우만 앞쪽 면제.
  if (PRE_NEGATION.test(clause.slice(0, relStart))) return true;
  NEGATION_CUES.lastIndex = 0;
  for (const cue of clause.matchAll(NEGATION_CUES)) {
    const cueStart = cue.index ?? 0;
    // 단서는 위반 표현 뒤에 와야 한다. "나이 추정하지 않"처럼 단서가
    // 매칭 끝부분과 겹치는 경우(cueStart < relEnd)도 허용하되,
    // 매칭 시작보다 앞에 있는 단서("부담 없이 필러")는 면제하지 않는다.
    if (cueStart < relStart) continue;
    if (cueStart - relEnd > 16) continue;
    const between = clause.slice(relEnd, cueStart);
    if (RECOMMENDATION_BETWEEN.test(between)) continue;
    return true;
  }
  return false;
}

/** 제로폭·제어문자 제거 + NFC 정규화 (자모 분리·제로폭 우회 차단). */
function normalizeForPolicy(text: string): string {
  return text.normalize("NFKC").replace(/[\u200b-\u200d\ufeff\u00ad]/g, "");
}

/** 부정문을 구분한 금지 범주 판정. 위반 범주 목록을 반환한다. */
export function unsafeReasons(text: string): UnsafeReason[] {
  if (!text) return [];
  const normalized = normalizeForPolicy(text);
  const reasons = new Set<UnsafeReason>();
  for (const { reason, pattern } of UNSAFE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of normalized.matchAll(pattern)) {
      const at = m.index ?? 0;
      if (isNegated(normalized, at, at + m[0].length)) continue;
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
  { category: "lip", pattern: /립스틱|립밤|립\s*컬러|립\s*제품|립을\s*(바르|발라)|틴트|입술(에|을)?\s*(바르|발라|색|컬러|제품)/ },
  { category: "makeup", pattern: /메이크업|화장|파운데이션|쿠션|컨실러|블러셔|블러쉬|볼터치|치크|아이라인|아이라이너|마스카라|섀도|하이라이터|셰이딩|컨투어링|베이스\s*(메이크업|를\s*바르)|프라이머|파우더를\s*바르|색조|톤업\s*크림|비비\s*크림|BB\s*크림/i },
  { category: "brow", pattern: /눈썹[^.。\n]{0,6}(정리|다듬|그리|채우|빗|염색)|브로우/ },
  { category: "hair", pattern: /앞머리|옆머리|머리카락|헤어|가르마|묶|드라이|고데기|볼륨을\s*살리|머리(를)?\s*(넘기|넘겨|걷|정리|말리|묶|빗)|펌을|염색|탈색|미용실/ },
  { category: "skin", pattern: /보습|수분\s*크림|선크림|자외선|티슈로\s*톡|유분을\s*(닦|눌)|피부\s*결을\s*정돈|세안|로션|토너|에센스|세럼|앰플|각질\s*제거|스크럽|마스크팩/ },
  { category: "fashion", pattern: /상의|하의|옷|착장|목걸이|귀걸이|안경|모자|넥라인|컬러의\s*옷|셔츠|니트|재킷|코트|신발/ },
  { category: "grooming", pattern: /수염|면도|콧털|손톱|그루밍|잔털/ },
];

/**
 * 행동 문구에 해당하는 모든 카테고리. 명시 category는 모델이 붙인
 * 라벨이라 신뢰하지 않는다: 텍스트에서 잡힌 카테고리와 합집합으로
 * 판정해야 "메이크업 행동 + category=hair" 같은 라벨 위장이
 * 제외 필터를 통과하지 못한다. 한 문구에 여러 행동이 섞인 경우도
 * 첫 카테고리만 보면 나머지가 새므로 전부 반환한다.
 */
export function inferActionCategories(
  text: string,
  explicit?: string | null,
): ActionCategory[] {
  const found = new Set<ActionCategory>();
  if (explicit && (ACTION_CATEGORIES as readonly string[]).includes(explicit)) {
    found.add(explicit as ActionCategory);
  }
  const normalized = normalizeForPolicy(text);
  for (const { category, pattern } of CATEGORY_KEYWORDS) {
    if (pattern.test(normalized)) found.add(category);
  }
  return [...found];
}

/**
 * 대표 카테고리 하나(선호 가중 등). 명시 category가 있으면 그 값을
 * 우선하되, 제외 판정에는 inferActionCategories 합집합을 써야 한다.
 */
export function inferActionCategory(
  text: string,
  explicit?: string | null,
): ActionCategory | null {
  if (explicit && (ACTION_CATEGORIES as readonly string[]).includes(explicit)) {
    return explicit as ActionCategory;
  }
  return inferActionCategories(text)[0] ?? null;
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
  // F06: 같은 부위라도 동작이 다르면 다른 행동이다.
  { concept: "side-hair-press", pattern: /(옆머리|사이드\s*헤어)[^.。\n]{0,14}(눌러|붙이|정리|내리)/ },
  { concept: "side-hair-tuck", pattern: /귀\s*뒤로\s*넘기|(옆머리|사이드\s*헤어)[^.。\n]{0,14}귀\s*뒤/ },
  { concept: "side-hair-wrap", pattern: /(옆머리|사이드\s*헤어)[^.。\n]{0,14}(감싸|얼굴선|윤곽)/ },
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
  { concept: "base-makeup", pattern: /파운데이션|쿠션|컨실러|베이스\s*(메이크업|를\s*바르)|프라이머/ },
  { concept: "eye-makeup", pattern: /마스카라|섀도|아이라인|아이라이너/ },
  { concept: "glasses", pattern: /안경/ },
  { concept: "accessory", pattern: /목걸이|귀걸이/ },
];

export const normalizeActionText = (s: string): string =>
  s.toLowerCase().replace(/[\s\p{P}]/gu, "");

/** 텍스트에 등장하는 행동 개념 목록. 부분 겹침 중복 판정에 쓴다. */
export function actionConcepts(text: string): string[] {
  const normalized = normalizeForPolicy(text);
  return ACTION_CONCEPTS
    .filter(({ pattern }) => pattern.test(normalized))
    .map(({ concept }) => concept);
}

/**
 * region+action 의미 서명. 알려진 행동 개념이 있으면 개념으로,
 * 없으면 정규화 텍스트로 서명을 만든다. 같은 서명이면 표현이
 * 달라도 같은 조언으로 본다.
 */
export function actionSignature(region: string | null | undefined, text: string): string {
  const concepts = actionConcepts(text);
  const body = concepts.length ? concepts.sort().join("+") : normalizeActionText(text);
  return `${region ?? "overall"}:${body}`;
}
