/* ---------- Vision 실패 분류 (사용자 문구·재시도 가능 여부) ----------
 * 서버 오류 코드(VISION_*)를 기술 용어 없는 문구로 바꾸고, 재시도해도
 * 결과가 달라질 수 있는 실패만 retryable로 표시한다. 미설정/인증 실패는
 * 재시도 버튼을 노출하지 않는다. */
export type VisionFailureKind =
  | "unavailable"
  | "auth"
  | "rate_limited"
  | "timeout"
  | "forbidden"
  | "cancelled"
  | "failed";

export interface VisionFailure {
  kind: VisionFailureKind;
  retryable: boolean;
  userMessage: string;
}

export function classifyVisionFailure(message: string): VisionFailure {
  if (message.includes("VISION_UNAVAILABLE")) {
    return {
      kind: "unavailable",
      retryable: false,
      userMessage:
        "지금은 AI 맞춤 분석을 준비 중이에요. 기본 분석 점수와 로컬 조언은 그대로예요.",
    };
  }
  if (message.includes("VISION_AUTH_FAILED")) {
    return {
      kind: "auth",
      retryable: false,
      userMessage:
        "AI 맞춤 분석 연결에 문제가 있어요. 기본 분석 점수와 로컬 조언은 그대로예요.",
    };
  }
  if (message.includes("VISION_RATE_LIMITED") || message.includes("RATE_LIMITED")) {
    return {
      kind: "rate_limited",
      retryable: true,
      userMessage:
        "AI 맞춤 분석 요청이 잠시 몰렸어요. 조금 뒤에 다시 시도할 수 있어요. 기본 분석은 그대로예요.",
    };
  }
  if (message.includes("VISION_TIMEOUT")) {
    return {
      kind: "timeout",
      retryable: true,
      userMessage:
        "AI 맞춤 분석이 오래 걸려 중단했어요. 기본 분석 점수는 그대로예요.",
    };
  }
  if (message.includes("FORBIDDEN")) {
    return {
      kind: "forbidden",
      retryable: false,
      userMessage:
        "이 계정에서는 AI 맞춤 분석을 쓸 수 없어요. 기본 분석 점수는 그대로예요.",
    };
  }
  if (message.includes("VISION_CANCELLED")) {
    return {
      kind: "cancelled",
      retryable: false,
      userMessage: "AI 맞춤 분석을 중단했어요. 기본 분석 점수는 그대로예요.",
    };
  }
  return {
    kind: "failed",
    retryable: true,
    userMessage:
      "AI 맞춤 분석을 완료하지 못했어요. 기본 분석 점수와 로컬 조언은 그대로예요.",
  };
}
