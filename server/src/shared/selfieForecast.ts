/* ================================================================
 * 셀카 예상 (selfie-forecast-1.0.0)
 *
 * "지금 사진 찍으면 얼마나 잘 나올지"를 현재 측정값만으로 예상한다.
 * - 입력: 느좋력 점수, 개인 컨디션(있으면), 조명 품질, 자세 품질,
 *   측정 신뢰도. 없는 값은 근거로 쓰지 않는다.
 * - 점수와 모순 금지: 높은 점수에서 "재정비" 등급을, 낮은 점수에서
 *   "프사 각" 등급을 내지 않는다. 조명/자세가 나쁘면 등급을 한 단계
 *   낮추거나 "조명 바꾸면 더 나음"으로 분리해 이유를 밝힌다.
 * - 확정 보장 표현 금지: 모든 문구는 "예상"임을 명시한다.
 * - 찍기 팁은 측정에서 가장 약한 항목(조명/자세/신뢰도) 하나만.
 * ================================================================ */

export type SelfieForecastGrade =
  | "profile" // 프사 각
  | "good" // 셀카 건지기 좋음
  | "decent" // 무난하게 나올 듯
  | "lighting" // 조명 바꾸면 더 나음
  | "touchup" // 한 끗 손보면 좋음
  | "reset"; // 오늘은 재정비 후

export interface SelfieForecastInput {
  score: number | null;
  /** 개인 컨디션 (평소=75). 없으면 null */
  conditionScore?: number | null;
  /** 0..1. 기록 재조회처럼 측정 당시 값이 없으면 null */
  lightingQuality?: number | null;
  poseQuality?: number | null;
  /** 측정 신뢰도 0..1 */
  confidence?: number | null;
}

export interface SelfieForecast {
  grade: SelfieForecastGrade;
  /** 예: "지금 찍으면 프사 각 예상" */
  headline: string;
  /** 측정 근거 한 줄 */
  evidence: string;
  /** 찍기 팁 1개 */
  tip: string;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const num = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export function selfieForecast(
  input: SelfieForecastInput,
): SelfieForecast | null {
  const score = num(input.score);
  if (score == null) return null;
  const s = Math.max(0, Math.min(100, Math.round(score)));
  const condition = num(input.conditionScore);
  const lighting = num(input.lightingQuality);
  const pose = num(input.poseQuality);
  const confidence = num(input.confidence);
  const light = lighting == null ? null : clamp01(lighting);
  const poseQ = pose == null ? null : clamp01(pose);
  const conf = confidence == null ? null : clamp01(confidence);

  const poorLighting = light != null && light < 0.45;
  const poorPose = poseQ != null && poseQ < 0.5;

  // 등급: 점수 구간이 기본, 조명/자세는 한 단계 조정만 한다.
  let grade: SelfieForecastGrade;
  if (s >= 93) grade = "profile";
  else if (s >= 85) grade = "good";
  else if (s >= 75) grade = "decent";
  else if (s >= 65) grade = "touchup";
  else grade = "reset";

  // 점수는 괜찮은데 조명이 발목이면 "조명 바꾸면 더 나음"으로 분리.
  // 93+는 프사 각을 유지하되 팁에서 조명을 짚는다 (점수와 모순 방지).
  if (poorLighting && s >= 65 && s < 93) grade = "lighting";
  else if (poorPose && grade === "good") grade = "decent";
  else if (poorPose && grade === "decent") grade = "touchup";

  const headlines: Record<SelfieForecastGrade, string> = {
    profile: "지금 찍으면 프사 각 예상",
    good: "지금 찍으면 셀카 건지기 좋을 예상",
    decent: "지금 찍으면 무난하게 나올 예상",
    lighting: "조명만 바꾸면 더 잘 나올 예상",
    touchup: "한 끗 손보고 찍으면 좋을 예상",
    reset: "오늘은 재정비하고 찍는 게 나을 예상",
  };

  // 근거: 실제 있는 측정값만 한 줄로.
  const parts: string[] = [`느좋력 ${s}점`];
  if (condition != null) {
    const delta = Math.round(condition - 75);
    parts.push(
      delta >= 5
        ? "컨디션이 평소보다 좋은 편"
        : delta <= -5
          ? "컨디션이 평소보다 가라앉은 편"
          : "컨디션은 평소 수준",
    );
  }
  if (light != null) {
    parts.push(
      light >= 0.7
        ? "조명이 고른 편"
        : light >= 0.45
          ? "조명은 무난한 편"
          : "조명이 고르지 않은 편",
    );
  }
  if (poseQ != null) {
    parts.push(poseQ >= 0.7 ? "자세가 안정적인 편" : poseQ >= 0.5 ? "자세는 무난한 편" : "자세가 기울어진 편");
  }
  const evidence = `${parts.join(" · ")}이라서예요. 어디까지나 예상이에요.`;

  // 팁: 가장 약한 측정 항목 하나만.
  let tip: string;
  if (poorLighting) {
    tip = "창가나 밝은 조명을 정면으로 보고 찍어보세요. 얼굴 그림자가 줄어요.";
  } else if (poorPose) {
    tip = "카메라를 눈높이에 맞추고 고개를 살짝만 세워 찍어보세요.";
  } else if (conf != null && conf < 0.55) {
    tip = "얼굴이 화면에 또렷하게 들어오게 조금 가까이서 찍어보세요.";
  } else if (grade === "reset" || grade === "touchup") {
    tip = "아래 스타일링 TOP 3 중 하나만 먼저 적용하고 찍어보세요.";
  } else {
    tip = "지금 조명과 각도 그대로, 연속으로 몇 장 찍어 골라보세요.";
  }

  return { grade, headline: headlines[grade], evidence, tip };
}
