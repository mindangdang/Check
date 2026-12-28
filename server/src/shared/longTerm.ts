import { CHECK_TONE } from "./tone";
import { unsafeReasons } from "./contentPolicy";
// 장기기록 비교 계약: 과거 사진 vs 현재 사진, 질문별 VLM 1회.
//
// 원칙:
// - 과거 사진은 일일 통계·baseline에 절대 반영하지 않는다. checks와
//   분리된 longterm_* 테이블만 쓴다.
// - 날짜는 정확일/연월/미상을 구분하고, 미상을 임의 날짜로 만들지 않는다.
// - VLM 결과는 strict schema + semantic validation을 통과해야만
//   저장·표시한다. 촬영 조건 차이(조명/각도/거리/화질/표정/헤어/메이크업)를
//   실제 변화와 분리해 보고하게 강제한다.
// - 동의는 목적별 분리: 저장(photoStorage) / VLM 전송(vlmComparison) /
//   기존 사진의 학습 동의 메타데이터(trainingUse).

export const LONGTERM_QUESTIONS = [
  {
    id: "older",
    text: "나 요즘 왜 이렇게 늙어 보이지?",
    focus:
      "나이 들어 보이는 인상의 변화 요인(피부 표현, 눈 밑·팔자 그림자, 헤어 볼륨·스타일, 표정·자세, 체형 인상, 촬영 조건)을 과거 사진과 비교해 설명하라. 실제 나이·건강 상태를 추정하지 마라.",
  },
  {
    id: "head-size",
    text: "나 요즘 왜 이렇게 머리가 커보이지?",
    focus:
      "머리가 커 보이는 인상의 요인(헤어 볼륨·실루엣, 어깨·상체 비율 인상, 카메라 거리·렌즈 왜곡, 각도, 옷 핏)을 과거 사진과 비교해 설명하라. 실제 머리 크기·신체 치수를 측정했다고 주장하지 마라.",
  },
  {
    id: "uglier",
    text: "나 요즘 왜 이렇게 못생겼지?",
    focus:
      "인상이 달라져 보이는 요인(헤어, 피부 표현, 표정, 자세, 착장 조화, 촬영 조건)을 과거 사진과 비교해 설명하라. 외모 등급을 매기거나 비하 표현을 쓰지 말고, 바꿀 수 있는 요소 중심으로 설명하라.",
  },
  {
    id: "style-gap",
    text: "내 추구미랑 도달가능미는 뭐지?",
    focus:
      "과거 사진과 현재 사진을 비교해 사용자가 지향하는 분위기(추구미)와 현재 사진에서 잘 어울릴 가능성이 높은 분위기(도달가능미)의 차이를 설명하고, 추구미에 가까워지는 스타일링 방법을 제안하라. 특정 스타일이 불가능하다고 단정하거나 검증되지 않은 적합도 퍼센트를 제시하지 마라.",
  },
  {
    id: "camera-unfair",
    text: "나 카메라 억까당하고 있는 거 아냐?",
    focus:
      "과거 사진과 현재 사진의 촬영 각도·거리·렌즈 왜곡 가능성·조명·그림자·노출·선명도·프레이밍을 비교해 카메라/촬영 조건이 인상에 준 영향을 설명하라. 낮은 점수만으로 카메라 문제를 단정하지 말고 관찰 근거가 부족하면 그 한계를 밝혀라.",
  },
] as const;
export type LongTermQuestionId = (typeof LONGTERM_QUESTIONS)[number]["id"];

export function longTermQuestion(id: string) {
  return LONGTERM_QUESTIONS.find((q) => q.id === id) ?? null;
}

export const LONGTERM_PROMPT_VERSION = "longterm-vlm-v2";
export const LONGTERM_RESULT_SCHEMA_VERSION = "longterm-result-v1";

export type DatePrecision = "exact" | "month" | "unknown";

export interface PhotoDate {
  precision: DatePrecision;
  /** exact: YYYY-MM-DD, month: YYYY-MM, unknown: null */
  dateKey: string | null;
}

export function validatePhotoDate(
  precision: string,
  dateKey: string | null,
  todayKey: string,
): { ok: true; date: PhotoDate } | { ok: false; message: string } {
  if (precision === "unknown") {
    if (dateKey != null) return { ok: false, message: "날짜 미상은 날짜를 함께 저장할 수 없어요." };
    return { ok: true, date: { precision, dateKey: null } };
  }
  if (precision === "month") {
    if (!dateKey || !/^\d{4}-(0[1-9]|1[0-2])$/.test(dateKey))
      return { ok: false, message: "연월은 YYYY-MM 형식이어야 해요." };
    if (dateKey > todayKey.slice(0, 7))
      return { ok: false, message: "미래 날짜는 등록할 수 없어요." };
    return { ok: true, date: { precision, dateKey } };
  }
  if (precision === "exact") {
    if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey))
      return { ok: false, message: "날짜는 YYYY-MM-DD 형식이어야 해요." };
    const d = new Date(`${dateKey}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== dateKey)
      return { ok: false, message: "유효하지 않은 날짜예요." };
    if (dateKey > todayKey)
      return { ok: false, message: "미래 날짜는 등록할 수 없어요." };
    return { ok: true, date: { precision, dateKey } };
  }
  return { ok: false, message: "날짜 정확도가 올바르지 않아요." };
}

export function photoDateLabel(date: PhotoDate): string {
  if (date.precision === "unknown" || !date.dateKey) return "날짜 미상";
  if (date.precision === "month") {
    const [y, m] = date.dateKey.split("-");
    return `${y}년 ${Number(m)}월쯤`;
  }
  const [y, m, d] = date.dateKey.split("-");
  return `${y}년 ${Number(m)}월 ${Number(d)}일`;
}

/** VLM 비교 결과 (strict). 핵심답변 → 변화 TOP3 → 개선 → 촬영조건 차이. */
export interface LongTermChange {
  factor: string;
  observation: string;
  /** 실제 변화 가능성 vs 촬영 조건 영향 구분 */
  attribution: "likely_real" | "likely_capture" | "uncertain";
  evidence: string;
}
export interface LongTermImprovement {
  action: string;
  reason: string;
  estimatedMinutes: number | null;
}
export const LONGTERM_COMPARISON_STATUSES = [
  "comparable",
  "partially_comparable",
  "no_significant_change",
  "not_comparable",
] as const;
export type LongTermComparisonStatus =
  (typeof LONGTERM_COMPARISON_STATUSES)[number];

export interface LongTermResult {
  schemaVersion: typeof LONGTERM_RESULT_SCHEMA_VERSION;
  questionId: LongTermQuestionId;
  /** 비교 가능성 판정. 구 결과에는 없을 수 있어 optional (하위호환). */
  status?: LongTermComparisonStatus;
  coreAnswer: string;
  changesTop3: LongTermChange[];
  improvements: LongTermImprovement[];
  captureDifferences: string[];
  limitations: string[];
  confidence: number;
}

// 금지 범주·부정문 판정은 contentPolicy 단일소스를 공유한다.
// 알려진 사용자 노출 필드만 수집한다. 임의 중첩 extra 필드를 재귀로
// 따라가면 깊은 구조로 스택을 터뜨릴 수 있고, extra 필드 자체는
// 아래에서 결과 객체를 새로 만들며 버려진다.
function collectText(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (v: unknown) => { if (typeof v === "string") out.push(v); };
  const pushAll = (v: unknown) => { if (Array.isArray(v)) v.forEach(push); };
  push(input.coreAnswer);
  if (Array.isArray(input.changesTop3)) {
    for (const c of input.changesTop3) {
      if (isRecord(c)) { push(c.factor); push(c.observation); push(c.evidence); }
    }
  }
  if (Array.isArray(input.improvements)) {
    for (const im of input.improvements) {
      if (isRecord(im)) { push(im.action); push(im.reason); }
    }
  }
  pushAll(input.captureDifferences);
  pushAll(input.limitations);
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown, min: number, max: number): v is string {
  return typeof v === "string" && v.trim().length >= min && v.length <= max;
}

/**
 * strict schema + semantic validation. zod 스키마를 통과해도 여기서
 * 다시 검사한다: 질문 일치, TOP3 0~3개·중복 factor 금지, 금지 표현
 * (시술/진단/비하/나이 추정). 변화가 없거나 비교가 어려우면
 * changesTop3/improvements/captureDifferences는 비어 있을 수 있다.
 */
export function validateLongTermResult(
  input: unknown,
  questionId: LongTermQuestionId,
): { ok: true; result: LongTermResult } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (!isRecord(input)) return { ok: false, issues: ["result not object"] };
  if (input.schemaVersion !== undefined && input.schemaVersion !== LONGTERM_RESULT_SCHEMA_VERSION) {
    issues.push("schemaVersion mismatch");
  }
  if (input.questionId !== questionId) issues.push("questionId mismatch");
  if (
    input.status !== undefined &&
    !(LONGTERM_COMPARISON_STATUSES as readonly string[]).includes(
      String(input.status),
    )
  ) {
    issues.push("status invalid");
  }
  if (!str(input.coreAnswer, 10, 600)) issues.push("coreAnswer invalid");
  const changes = input.changesTop3;
  if (!Array.isArray(changes) || changes.length > 3) {
    issues.push("changesTop3 must be 0..3");
  } else {
    const factors = new Set<string>();
    for (const c of changes) {
      if (!isRecord(c) || !str(c.factor, 1, 60) || !str(c.observation, 5, 400) ||
          !str(c.evidence, 3, 300) ||
          !["likely_real", "likely_capture", "uncertain"].includes(String(c.attribution))) {
        issues.push("change item invalid");
        break;
      }
      const factorKey = (c.factor as string).toLowerCase().replace(/[\s\p{P}]/gu, "");
      if (factors.has(factorKey)) issues.push("duplicate factor");
      factors.add(factorKey);
    }
  }
  const improvements = input.improvements;
  if (!Array.isArray(improvements) || improvements.length > 5) {
    issues.push("improvements must be 0..5");
  } else {
    for (const im of improvements) {
      if (!isRecord(im) || !str(im.action, 3, 200) || !str(im.reason, 3, 300) ||
          !(im.estimatedMinutes === null ||
            (typeof im.estimatedMinutes === "number" &&
              Number.isFinite(im.estimatedMinutes) &&
              im.estimatedMinutes >= 0.25 && im.estimatedMinutes <= 5))) {
        issues.push("improvement item invalid");
        break;
      }
    }
  }
  if (!Array.isArray(input.captureDifferences) ||
      input.captureDifferences.length > 6 ||
      !input.captureDifferences.every((s) => str(s, 3, 300))) {
    issues.push("captureDifferences must be 0..6");
  }
  if (!Array.isArray(input.limitations) || input.limitations.length > 6 ||
      !input.limitations.every((s) => str(s, 3, 300))) {
    issues.push("limitations invalid");
  }
  if (typeof input.confidence !== "number" ||
      !Number.isFinite(input.confidence) ||
      input.confidence < 0 || input.confidence > 1) {
    issues.push("confidence invalid");
  }
  // 비교 불가 판정인데 변화·개선 조언이 붙어 있으면 모순이다.
  if (input.status === "not_comparable" &&
      ((Array.isArray(changes) && changes.length > 0) ||
       (Array.isArray(improvements) && improvements.length > 0))) {
    issues.push("not_comparable with changes/improvements");
  }
  const texts = collectText(input);
  for (const text of texts) {
    for (const reason of unsafeReasons(text)) {
      issues.push(`forbidden content: ${reason}`);
    }
  }
  // 필드를 쪼개 이어 읽으면 위반이 되는 경우도 잡는다.
  for (const reason of unsafeReasons(texts.join(" "))) {
    if (!issues.includes(`forbidden content: ${reason}`)) {
      issues.push(`forbidden content: ${reason}`);
    }
  }
  if (issues.length) return { ok: false, issues };
  return {
    ok: true,
    result: {
      schemaVersion: LONGTERM_RESULT_SCHEMA_VERSION,
      questionId,
      ...(input.status !== undefined
        ? { status: input.status as LongTermComparisonStatus }
        : {}),
      coreAnswer: input.coreAnswer as string,
      changesTop3: (changes as Record<string, unknown>[]).map((c) => ({
        factor: c.factor as string,
        observation: c.observation as string,
        attribution: c.attribution as LongTermChange["attribution"],
        evidence: c.evidence as string,
      })),
      improvements: (improvements as Record<string, unknown>[]).map((im) => ({
        action: im.action as string,
        reason: im.reason as string,
        estimatedMinutes: im.estimatedMinutes as number | null,
      })),
      captureDifferences: [...(input.captureDifferences as string[])],
      limitations: [...(input.limitations as string[])],
      confidence: input.confidence as number,
    },
  };
}

export function buildLongTermPrompt(args: {
  questionId: LongTermQuestionId;
  pastDate: PhotoDate;
  currentDate: PhotoDate;
}): string {
  const q = longTermQuestion(args.questionId)!;
  return [
    `사용자 질문: "${q.text}"`,
    "",
    `첫 번째 이미지는 과거 사진(${photoDateLabel(args.pastDate)}), 두 번째 이미지는 현재 사진(${photoDateLabel(args.currentDate)})이다. 두 사진의 같은 사람을 비교하라.`,
    q.focus,
    CHECK_TONE,
    "",
    "규칙:",
    "- 핵심 답변(coreAnswer)을 먼저 2~3문장으로 답하라. 단정하지 말고 관찰 근거를 함께 말하라.",
    "- 비교 가능성(status)을 comparable/partially_comparable/no_significant_change/not_comparable 중 하나로 판정하라. 뚜렷한 변화가 없으면 no_significant_change로 두고 억지로 변화 요인을 만들지 마라.",
    "- 변화 요인(changesTop3)은 0~3개, 영향이 큰 순서로. 각 요인은 attribution으로 실제 변화 가능성(likely_real)/촬영 조건 영향(likely_capture)/판단 어려움(uncertain)을 구분하라.",
    "- 촬영 조건 차이(captureDifferences)는 0~6개로, 조명·각도·거리·렌즈·화질·표정·헤어·메이크업 차이를 실제 변화와 분리해 적어라.",
    "- 개선(improvements)은 0~5개, 지금 바꿀 수 있는 것만: 헤어, 그루밍, 피부 표현, 자세, 착장, 촬영 방법. estimatedMinutes는 0.25~5 사이거나 null로 둔다. 시술·성형·다이어트·건강 진단은 제안하지 마라.",
    "- 실제 나이, 건강 상태, 신체 치수를 추정하지 마라. 외모 등급·비하 표현을 쓰지 마라.",
    "- 날짜가 미상/연월이면 기간을 단정하지 마라.",
    "- confidence는 검증된 확률이 아니라 근거 충분성 heuristic(0..1)이다.",
    "- 모든 텍스트는 한국어로 쓴다.",
  ].join("\n");
}

/** cache key 재료. 사진 내용·날짜·질문·프롬프트·모델이 바뀌면 다른 결과다. */
export function longTermCacheKeyMaterial(args: {
  questionId: string;
  pastSha256: string;
  currentSha256: string;
  pastDate: PhotoDate;
  currentDate: PhotoDate;
  modelVersion: string;
}): Record<string, unknown> {
  return {
    schemaVersion: LONGTERM_RESULT_SCHEMA_VERSION,
    promptVersion: LONGTERM_PROMPT_VERSION,
    questionId: args.questionId,
    pastSha256: args.pastSha256,
    currentSha256: args.currentSha256,
    pastDate: args.pastDate,
    currentDate: args.currentDate,
    modelVersion: args.modelVersion,
  };
}

/** 목적별 동의 버전. 문구가 바뀌면 버전을 올리고 재동의를 받는다. */
export const CONSENT_VERSIONS = {
  photoStorage: "longterm-photo-storage-v1",
  vlmComparison: "longterm-vlm-comparison-v1",
  trainingUse: "training-use-v1",
} as const;
