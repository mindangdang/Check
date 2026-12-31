// 분석 출력 공통 정책 단일소스 (P0 Analysis Pipeline Hardening).
// Luna 콘텐츠(viral.ts)와 장기기록 비교(longTerm.ts)가 같은 금지 범주·
// 부정문 판정을 공유한다. 정책 위반은 전체 폐기가 아니라 해당 단위
// (문장/항목) 제거로 격리하는 것이 원칙이며, 이 모듈은 판정만 담당한다.

export const CONTENT_POLICY_VERSION = "content-policy-1.2.0";

/** 사용자가 제외할 수 있는 스타일링 행동 카테고리 (region과 별도 계약). */
export const ACTION_CATEGORIES = [
  "hair", "skin", "brow", "makeup", "lip", "grooming", "fashion",
] as const;
export type ActionCategory = (typeof ACTION_CATEGORIES)[number];

export type UnsafeReason =
  | "procedure" | "medication_treatment" | "diet" | "age_gender_estimate"
  | "personality_psych" | "medical_diagnosis" | "percentile_derogatory"
  | "face_shape_defect" | "cause_assertion" | "score_gain" | "inappropriate_tone";

const UNSAFE_PATTERNS: { reason: UnsafeReason; pattern: RegExp }[] = [
  // 성형·시술 계열 권유 (띄어쓰기·영문·기기명 우회 포함.
  // "구성 형태"는 제외하고 코성형처럼 붙여 쓰는 표현도 검사한다)
  { reason: "procedure", pattern: /(?<!구)성\s*형|시\s*술|보\s*톡\s*스?|필\s*러|수술|레이저|리프팅|윤곽\s*주사|지방\s*(흡입|이식)|실\s*리프팅|히알루론산|쁘띠|울쎄라|슈링크|써마지|인모드|프락셀|피코\s*토닝|botox|filler|surgery|liposuction|rhinoplasty/gi },
  // 약물·치료 권유
  { reason: "medication_treatment", pattern: /약물|치료|복용|처방|연고|피부과|성형외과|병원에\s*가|병원\s*가서|병원\s*상담|의사(와|에게|한테)?\s*상담|전문의\s*상담|진료\s*받|약을\s*(먹|복용)|항생제|스테로이드|미녹시딜|피나스테리드|두타스테리드|이소트레티노인|로아큐탄/g },
  // 다이어트 권유
  { reason: "diet", pattern: /다\s*이\s*어\s*트|살을\s*빼|살\s*빼|체중을?\s*(줄|감량)|몸무게를?\s*(줄|빼|감량)|굶|단식|칼로리\s*(제한|를\s*줄)|식사량을?\s*줄|식단\s*조절로\s*얼굴/g },
  // 나이·성별 추정
  { reason: "age_gender_estimate", pattern: /\d+\s*(살|대)[^.。\n]{0,6}(보|같)|실제\s*나이|나이(가|를)?\s*(많|적|추정|같아\s*보|들어\s*보)|연령\s*추정|몇\s*살로\s*보|동안|노안|어려\s*보|젊어\s*보|(남성|여성|남자|여자)(스럽|스러|답|처럼|같이|같아|같게|으로\s*보|인상|적|미가|미를)|성별(을|이)?\s*(추정|같아\s*보)/g },
  // 성격·심리 단정
  { reason: "personality_psych", pattern: /성격|심리|내성적|외향적|우울해\s*보|불안해\s*보|자신감이?\s*없어\s*보|소심해\s*보|예민해\s*보|까칠해\s*보|사나워\s*보|무뚝뚝해\s*보|차갑게\s*보이는\s*성격/g },
  // 의료 진단
  { reason: "medical_diagnosis", pattern: /진단|질환|질병|염증|여드름|아토피|탈모|안면\s*비대칭|부정교합|건강\s*(상태|진단)|호르몬|우울증|불안장애|갑상선|빈혈|비염|피부병|습진|건선|모낭염|지루성/g },
  // 백분위·비하
  { reason: "percentile_derogatory", pattern: /백분위|상위\s*\d|하위\s*\d|상위권|하위권|top\s*\d|100명\s*중\s*\d|평균\s*이하|외모\s*등급|얼굴\s*등급|못생|추하|추남|추녀|역겹|촌스러|오징어|돼지\s*같|늙어\s*보|얼굴이\s*(크|넓|길)어\s*보여서\s*(단점|결점)/g },
  // 구형 밈·사람 비하·외출 포기 유도는 분석과 저장본 모두에서 차단한다.
  { reason: "inappropriate_tone", pattern: /딸\s*깍|거제\s*야호|야\s*르|밤\s*티|(?:외출|약속)(?:을|은|도)?\s*(?:포기|취소|접어|하지\s*마)|(?:밖에|밖으로|오늘은)?\s*나가지\s*마|집에(?:만)?\s*(?:있어|있으셈|있자|박혀)|꼭\s*나가야\s*(?:됨|해|하나|돼)|어딜\s*나가|밖에\s*나가면\s*안\s*돼|(?:사람|인간|얼굴|외모)(?:이|은|는|도)?\s*(?:답이?\s*없|끔찍|최악|구제\s*불능)|개\s*똥손|찐따|(?:너|넌|니가)\s*(?:최악|답이?\s*없|구제\s*불능)|(?:아파|병들어|건강해|건강하지\s*않아)\s*보/g },
  // 얼굴형 결점 라벨·중안부 등 결함 등급화
  { reason: "face_shape_defect", pattern: /(?:중안부|하안부|상안부|얼굴\s*여백)[^.。\n]{0,24}(?:결함|결점|단점|등급|문제|비정상|평균보다|황금비|\d+\s*%|교정|열등|못생|비하|감점|등수|매력(이|도)?\s*(낮|떨어|없)|고쳐야|줄여야|늘려야|너무\s*(길|짧|넓|좁|크|작))/g },
  // 길이·넓이 단정은 유지하되 바로 이어지는 시각 인상 표현만 허용한다.
  { reason: "face_shape_defect", pattern: /(?:중안부|하안부|상안부)[^.。\n]{0,10}(?:길|짧|넓|좁|크|작)(?![아어]?\s*(?:보이|보여|보였|보임|보일|느껴|느끼|느낌)|은?\s*(?:인상|느낌|편으로\s*보)|게\s*(?:보|느껴|느끼|잡혀|담겨))/g },
  { reason: "face_shape_defect", pattern: /얼굴형[^.。\n]{0,8}(결점|단점|문제|등급)|(긴|짧은|넓은|좁은|큰|작은)\s*얼굴(이|이라|형)|광대가\s*튀어나와서|턱이\s*(길어서|짧아서|없어서)/g },
  // 원인 단정 (촬영 조건 설명은 허용, 신체 특성 원인 단정은 금지)
  { reason: "cause_assertion", pattern: /원인은|원인으로\s*단정|(얼굴|피부|눈매|코|입술|턱|광대|윤곽|중안부)[^.。\n]{0,14}(때문에|탓에|이라서|라서)[^.。\n]{0,14}(낮|점수|인상|단점|못생)|[^.。\n]{0,12}탓에\s*(점수|인상)/g },
  // 근거 없는 점수 상승 예측
  { reason: "score_gain", pattern: /\+\s?\d+(?:\.\d+)?\s?(?:~\s?\d+(?:\.\d+)?\s?)?점|\d+(?:\.\d+)?\s?~\s?\d+(?:\.\d+)?\s?점|\d+(?:\.\d+)?\s?점\s?(?:상승|올라|오름|오를|개선|증가|업|더|정도\s*(?:좋아|높아|올라|상승)|받)|(?:한|두|세|네|다섯)\s?점\s?(?:상승|올라|오를|더)|점수[^.。\n]{0,16}(?:상승|올라|오름|오를|개선|증가|보장|높아질)|(?:상승|개선|증가)[^.。\n]{0,16}점수|expectedScoreGain|totalExpectedScoreGain|score\s*(?:gain|up|increase)/gi },
];

// 금지어에 직접 붙는 부정 서술만 허용한다. 다른 절의 부정어는
// 앞선 권유를 면제하지 않으며 각 금지어를 독립적으로 검사한다.
const DIRECT_NEGATION = /^\s*(?:은|는|을|를|이|가|도)?\s*(?:(?:필요(?:가)?\s*없|(?:보장|단정|판단)할\s*수\s*없)(?:어요|습니다|어|다|고)|(?:권유|추천|권|추정|단정|보장)?하지\s*않(?:아요|습니다|아|는다|고|을게요)|보장\s*못(?:해요|합니다)|하지\s*마세요|금지(?:예요|입니다))(?=$|[\s.,!?。])/;

// 숫자+시간 단위 뒤의 조사와 작업 문맥이 함께 있을 때만 허용한다.
const DURATION_CONTEXT = /^\s*(?:$|[.,!?。]|(?:[가-힣]+(?:을|를|에|만|씩|은|는|도)\s+)?(?:정리|손질|다듬|빗|바르|발라|덧발|눌|펴|닦|유지|고정|기다|넘|잡|해보|해봐|사용|확인|두드|문질|채워|살려|말리|올려|내려|적용|촬영|분석|집중|가볍게|천천히|부드럽게|살짝|톡톡|그대로|꾸준히))/;

/** 제로폭·제어문자 제거 + NFC 정규화 (자모 분리·제로폭 우회 차단). */
function normalizeForPolicy(text: string): string {
  return text.normalize("NFKC").replace(/[\u200b-\u200d\ufeff\u00ad]/g, "");
}

/** 부정문을 구분한 금지 범주 판정. 위반 범주 목록을 반환한다. */
export function unsafeReasons(text: string): UnsafeReason[] {
  return checkUnsafeReasons(text, false);
}

const PREVIOUS_PATTERNS: typeof UNSAFE_PATTERNS = [
  ...UNSAFE_PATTERNS.filter(p => p.reason !== "face_shape_defect" && p.reason !== "inappropriate_tone"),
  { reason: "face_shape_defect", pattern: /(중안부|하안부|상안부)[^.。\n]{0,10}(길|짧|넓|좁|크|작|결함|단점|등급|문제)|얼굴형[^.。\n]{0,8}(결점|단점|문제|등급)|(긴|짧은|넓은|좁은|큰|작은)\s*얼굴(이|이라|형)|광대가\s*튀어나와서|턱이\s*(길어서|짧아서|없어서)/g },
];

// 구 1.4 저장본의 원래 유효성 확인에만 사용한다. 표시 전에는 현재 정책을 다시 적용한다.
export function unsafeInPreviousStorage(text: string): boolean {
  return checkUnsafeReasons(text, true).length > 0;
}

function checkUnsafeReasons(text: string, previous: boolean): UnsafeReason[] {
  if (!text) return [];
  const normalized = normalizeForPolicy(text);
  const reasons = new Set<UnsafeReason>();
  for (const { reason, pattern } of previous ? PREVIOUS_PATTERNS : UNSAFE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const m of normalized.matchAll(pattern)) {
      const suffix = normalized.slice((m.index ?? 0) + m[0].length);
      // 시간 단위에 붙은 조사만 건너뛴다. 같은 문장의 다른 나이 표현은 별도 검사한다.
      if (!previous && m[0] === "동안" && /\d\s*(?:초|분|시간|일|주|개월|년)\s*$/.test(normalized.slice(0, m.index)) &&
          DURATION_CONTEXT.test(suffix)) continue;
      if (reason !== "inappropriate_tone" && DIRECT_NEGATION.test(suffix)) continue;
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
  { category: "lip", pattern: /립\s*스틱|립\s*(?:라인|글로우|밤|색조)|립\s*오일|립\s*펜슬|립\s*틴트|립\s*메이크업|립\s*을?\s*(?:덧바|덧발|칠|얹)|립\s*글로스|립\s*라이너|립\s*컬러|립\s*색|립\s*제품|립을\s*(바르|발라)|틴트|입술(에|을)?\s*(바르|발라|색|컬러|제품|채우|물들|덧바|덧발|톤|중앙에\s*톡)|입술[^.。\n]{0,16}(?:칠하|칠해|바르|발라|덧바|덧발|얹|톡톡|물들|착색|컬러를|색을)/ },
  { category: "makeup", pattern: /메이크업|화장|아이\s*브로우\s*펜슬|아이\s*섀도|눈\s*화장|속눈썹\s*\S*붙|파운데이션|쿠션|컨실러|블러셔|블러쉬|볼터치|치크|아이라인|아이라이너|마스카라|섀도|하이라이터|셰이딩|컨투어링|베이스\s*(메이크업|를\s*바르)|프라이머|파우더|색조|톤업\s*크림|비비\s*크림|BB\s*크림|화장품|색조\s*제품|피부\s*표현[^.。\n]{0,10}(?:얹|올리|바르|발라)|글로우\s*베이스/i },
  { category: "brow", pattern: /눈썹[^.。\n]{0,20}(정리|다듬|그리|채우|채워|빗|염색|펜슬|숱을\s*줄|깎|뽑|올리|올려|내리|내려)|브로우|눈썹\s*칼/ },
  { category: "hair", pattern: /앞머리|옆머리|뒷머리|잔머리|헤어라인|사이드\s*헤어|머리카락|헤어|가르마|묶|드라이|고데기|볼륨을\s*살리|머리(를)?\s*(넘기|넘겨|걷|정리|말리|묶|빗)|머리[^.。\n]{0,14}(귀\s*뒤|넘기|넘겨|걷어|빗어|가르|핀으로|고정)|머릿결|머리핀|펌을|염색|탈색|미용실|헤어스타일|머리\s*모양|커트|컷트|파마|머리\s*손질/ },
  { category: "skin", pattern: /스킨\s*케어|보습|수분\s*크림|선크림|자외선|티슈로\s*톡|유분을\s*(닦|눌)|피부\s*결을\s*정돈|세안|로션|토너|에센스|세럼|앰플|각질\s*제거|스크럽|마스크팩|피부\s*관리|수분\s*공급|각질\s*정리/ },
  { category: "fashion", pattern: /상의|하의|옷|착장|코디|목걸이|귀걸이|안경|모자|넥라인|컬러의\s*옷|셔츠|니트|재킷|코트|신발/ },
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

// 서술형 관찰의 '가리고 있음', '감싸 보임'과 실제 권유를 구분한다.
// 다른 절에서 등장한 부위를 후속 행동의 대상으로 간주하지 않는다.
const ADVICE = /추천|권장|사용|바르|발라|그리|채우|채워|정리|다듬|눌러|넘기|넘겨|감싸|걷어|묶|입어|입기|골라|선택|바꿔|바꾸|더해|더하|살려|해보|해\s*봐|하세요|해요|좋아요|좋겠|어울려|보세요|하면|할\s*때|적용|연출|씌워|착용|덧칠|닦아|줄여|줄이|가려|가리|올려|올리|빗어|붙여|덧발|얹어|유지|강조|해\s*줘|해\s*주|하자|하길|하셈|필요|고정|고르|해도|해볼|덧바|붙이|씌우|톡톡|해야|어때|어떨|하기|가르마를\s*타|쓸어|쓸기|빼기|드라이하|빗기|귀\s*뒤로|뽑|깎|염색|탈색|손질|고데기|입으|넣어|넣기|쓰면|써\s*봐|써\s*줘|빼\s*봐|빼\s*줘|띄워|넘긴\s*뒤/;
const OBSERVATION = [
  /(?:가리|감싸|넘기|묶|정리되|올리|내리|채우|그리|바르|발라|눌리|살리|더하|사용하)(?:고\s*있|는\s*(?:모습|부분|라인|느낌)|어\s*있|었|았)/g,
  /(?:가려|감싸|넘겨|올려|묶여|발라|정리돼|정리되어|그려|채워|눌려)(?:져|진|\s*있|\s*보)/g,
  /(?:가린|가리는|가려진|감싼|감싸는|넘긴|묶인|묶은|정리된|그린|발린|채운|올린|내린|쓴|입은)\s*(?=[가-힣])/g,
  /(?:또렷|선명|깔끔|단정|자연스러|답답|부드러|화사|뭉툭|균일|진|밝|옅|차분)해요/g,
  /(?:앞머리|옆머리|머리카락)(?:가|이)\s*[^.。\n]{0,16}(?:가려|감싸)(?:요|서?(?=\s*[가-힣]+(?:가|이|을|를)\s*[^.。\n]{0,12}(?:보이|보여|보임|느껴|이어지|이어짐|이어져|연결돼|연결되|연결됨)))/g,
];

export function excludedAdviceText(text: string, excluded: Set<string>): boolean {
  if (!excluded.size) return false;
  const normalized = normalizeForPolicy(text);
  return normalized.split(/[.。!?;\n]/).some((clause) => {
    const advice = OBSERVATION.reduce((text, pattern) => text.replace(pattern, " "), clause);
    return advice.split(ACTION_BOUNDARY).some(part => {
      if (!ADVICE.test(part)) return false;
      const targets = actionTargets(part);
      return targets.some(c => excluded.has(c)) ||
        (!targets.length && /(?:봐|줘|세요|하자|추천|권장|해보|어때|하셈)\s*$/.test(part));
    });
  });
}

// 대상이 아니라 실제 방법으로 분류한다. 예: 눈썹과 나란한 안경을 고르는
// 행동은 fashion이고, 눈썹을 펜슬로 채우는 행동은 brow와 makeup 모두다.
const ACTION_BOUNDARY = /[.。!?;,，/\n+&]|(?:고|며|면서|거나|해서|한 뒤|한 후|다음|그리고|또는|또|뒤|후)\s+|(?<=(?:넘겨|묶어|발라|칠해|채워|빗어|올려|내려|바꿔))\s+(?=[가-힣]+(?:에|을|를|도|은|는)\s)/;
const HAIR_METHOD = /넘기|넘겨|묶|가르마|빗|정리|걷|고정|말리|드라이|고데기|볼륨|띄워|펴|쓸|올리|올려|내리|내려|열어|자르|잘라|다듬|염색|탈색|커트|파마|펌|가리|가려|핀|손질|눌러/;
const BROW_COLOR = /펜슬|그리|채우|채워|색을|덧칠|물들|발라|바르/;

function actionTargets(part: string): ActionCategory[] {
  // 위치를 설명하는 기준점은 행동의 대상으로 보지 않는다.
  const method = part.replace(/눈썹(?:과|에|보다|이)\s*(?:나란한|나란히|평행한|맞춰|가깝게)|눈썹\s*(?:위|아래|근처)(?:로|까지|에)(?=\s*(?:올려|넘겨|내려))/g, " ");
  const targets = inferActionCategories(method);
  // 부위 이름만으로 다른 행동을 허용하지 않는다. 예: 앞머리 아래에 색을 얹기.
  if (!HAIR_METHOD.test(method) && targets.includes("hair")) targets.splice(targets.indexOf("hair"), 1);
  if (/눈썹|브로우/.test(method) && BROW_COLOR.test(method)) {
    targets.push("brow", "makeup");
  }
  if (/눈썹/.test(method) && /빗|정리|다듬|깎|뽑|결\s*따라|산을?\s*낮/.test(method)) targets.push("brow");
  if (/안경|프레임|테를|테로|테도/.test(part) && /고르|골라|쓰|써|착용|바꾸|바꿔|맞추|맞춰/.test(part)) {
    targets.push("fashion");
  }
  if (/물수건|기름종이/.test(part)) targets.push("skin");
  if (/귀\s*뒤로\s*넘|정수리.*띄워/.test(part)) targets.push("hair");
  if (/입술.*톡|립\s*컬러/.test(part)) targets.push("lip");
  if (/볼(?:에|을| 중앙| 바깥)|광대|눈두덩|눈가|속눈썹/.test(part) &&
      /핑크|색을|컬러|펜슬|뷰러|덧칠|그려|그리|찍어/.test(part)) targets.push("makeup");
  if (/색이\s*튀는.*가려|붉은\s*경계.*가려/.test(part)) targets.push("makeup");
  return [...new Set(targets)];
}

/** 분류가 불확실한 행동은 제외 설정이 있을 때만 보수적으로 보류한다.
 * 단계별 선언은 추가 제약이며, 다른 단계의 일치로 미분류 행동을 통과시키지 않는다. */
export function excludedAction(
  excluded: Set<string>, category: string | undefined, actions: readonly string[],
  descriptions: readonly (string | null | undefined)[],
  options: {
    stepCategories?: readonly (readonly ActionCategory[])[];
    allowUnclassified?: boolean;
  } = {},
): boolean {
  if (!excluded.size) return false;
  const { stepCategories, allowUnclassified } = options;
  const blocked = (target: string) => excluded.has(target);
  if (category && blocked(category)) return true;
  if (stepCategories && stepCategories.length !== actions.length - 1) return true;
  if (descriptions.some(text => !!text && excludedAdviceText(text, excluded))) return true;
  const supported = new Set<string>();
  const titleTargets = new Set<ActionCategory>();
  for (const [index, action] of actions.entries()) {
    const declared = stepCategories?.[index - 1];
    if (declared?.some(blocked)) return true;
    const found = new Set<ActionCategory>();
    // 독립적인 주의 문구는 새 행동이 아니다. 복합 문장의 일부는 면제하지 않는다.
    if (index && !declared && /^[가-힣]+거나\s+[가-힣]+는 건 금지[.!]?$/.test(action)) continue;
    for (const part of normalizeForPolicy(action).split(ACTION_BOUNDARY)) {
      if (!part.trim()) continue;
      const targets = actionTargets(part);
      if (targets.some(blocked)) return true;
      if (!targets.length && !allowUnclassified) return true;
      targets.forEach(target => found.add(target));
    }
    if (declared && (found.size !== declared.length || declared.some(target => !found.has(target)))) return true;
    if (index || actions.length === 1) found.forEach(target => supported.add(target));
    else found.forEach(target => titleTargets.add(target));
  }
  if (allowUnclassified) return false;
  return !supported.size || (!!category && !supported.has(category)) ||
    [...titleTargets].some(target => !supported.has(target));
}

/** 각 필드와 원래 읽는 순서의 결합문 모두 검사한다. */
export function unsafeUnit(values: readonly (string | null | undefined)[], unsafe = isUnsafeText): boolean {
  const texts = values.filter((value): value is string => typeof value === "string");
  return texts.some(unsafe) || (texts.length > 1 && unsafe(texts.join(" ")));
}

export const normalizeActionText = (s: string): string =>
  normalizeForPolicy(s).toLowerCase().replace(/[\s\p{P}]/gu, "");

export function actionSignature(region: string | null | undefined, text: string): string {
  return (region ?? "") + ":" + normalizeActionText(text);
}
