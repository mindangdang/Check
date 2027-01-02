// L0 PR-1 — Canonical missing-output 조립 골격 (W4) + 선언 무결성 검증.
//
// 전 feature 101개·등록 edge 29개를 항상 포함하는 MeasurementOutput을
// 만든다. 미구현·비활성·결측 값은 null, 결측 reliabilityIndex는 0이며
// 임의 추정·기본값 대입·정상값 위조를 하지 않는다.
// 근거: MEASUREMENT §1.2/§2.1.2/§3.3/§3.4, FINAL_CLOSURE_W3W4 §5,
// EDGE_REGISTRY §0.4/§1/§5.
//
// PR-2는 A군 component 관측을, PR-4는 (게이트 후) B군 label component
// 관측을 componentObservations 입력 형식으로 공급한다. 이 골격은 공급된
// 관측을 검증해 전수 출력으로 조립할 뿐 측정·Graph 연산을 하지 않는다
// (Graph 값 계산은 PR-3). 기존 서비스 경로에서는 import하지 않는다.

import {
  EDGE_REGISTRY_VERSION,
  FEATURE_REGISTRY_VERSION,
  MEASUREMENT_SCHEMA_VERSION,
  PRIMITIVE_REGISTRY_VERSION,
  observationId,
  reliabilityTierOf,
  type CaptureConditions,
  type CaptureGateResult,
  type ComponentDef,
  type ComponentObservation,
  type ComponentState,
  type EdgeDef,
  type FacialFeatureGraph,
  type FeatureDef,
  type FeatureObservation,
  type GraphEdge,
  type GraphNode,
  type MeasurementOutput,
  type NormalizationResult,
  type ObservationState,
  type QualityFlag,
  type RatioDeclaration,
  type RatioOperand,
  type ReasonCode,
} from "./measurementContract";
import { FEATURE_DEFS, componentDef, featureDef, isInternalOnly, mayProduceValue } from "./registry";
import { EDGE_DEFS, edgeIdInputIds, edgeInputIds } from "./edgeRegistry";

// ── 결측 component 생성 ─────────────────────────────────────────────────
function missingComponent(
  def: ComponentDef,
  state: Exclude<ComponentState, "measured" | "estimated">,
  reasons: ReasonCode[],
): ComponentObservation {
  return {
    key: def.key,
    state,
    actualPath: null,
    confClass: null,
    value: null,
    vector: null,
    label: null,
    unit: def.unit,
    valueIed: null,
    valueFaceW: null,
    vectorIed: null,
    vectorFaceW: null,
    numerator: null,
    denominator: null,
    ratioOperandsByElement: null,
    reliabilityIndex: 0,
    reliabilityTier: "unusable",
    uncertainty: null,
    qualityFlags: ["reliability_uncalibrated"],
    reasons,
  };
}

// 비활성 optional component (FEATURE_REGISTRY §0.3): ROI 미확정 결측.
// optional 결측은 partial을 만들지 않는다.
const INACTIVE_OPTIONAL = new Set([
  "HAIR-04.coverage_fraction",
  "GROOM-01.coverage_fraction",
  "GROOM-03.cheek_a_pattern",
  "ACC-03.frame_color_lab",
]);

// CONDITIONAL feature 결측 그룹 (FINAL_CLOSURE_W3W4 §5.3).
const TOPOLOGY_CONDITIONAL = new Set([
  "PROP-03", "PROP-04", "PROP-05", "BROW-01", "BROW-02", "BROW-03",
  "BROW-04", "BROW-05", "BROW-06", "EYE-03", "NOSE-01", "NOSE-05",
  "LIP-02", "LIP-03", "PHIL-01", "PHIL-03", "JAW-03",
]);
const ROI_CONDITIONAL = new Set([
  "BROW-07", "PERI-06", "NOSE-04", "NOSE-06", "SKIN-06", "OUTFIT-02",
]);
const LAB_CONDITIONAL = new Set(["LIP-05", "LIP-06", "HAIR-06", "OUTFIT-03"]);
const SEG_CONDITIONAL = new Set(["FORE-04", "HAIR-08"]);

interface MissingContext {
  hardGateReasons: string[] | null;
  normalization: NormalizationResult;
}

function missingFor(
  feature: FeatureDef,
  def: ComponentDef,
  ctx: MissingContext,
): ComponentObservation {
  const id = `${feature.featureId}.${def.key}`;
  // 선언 참조 전용·생성 금지 component는 게이트 상태와 무관하게 고정이다.
  if (def.externalRef) return missingComponent(def, "not_visible", ["external_ref_only"]);
  if (feature.featureId === "SHAPE-05") {
    return missingComponent(def, "not_applicable", ["capability_absent"]);
  }
  // 판정 순서 (MEASUREMENT §4.2): hard gate → IED 정규화(requiresQ) → 입력 부재.
  if (ctx.hardGateReasons && ctx.hardGateReasons.length > 0) {
    return missingComponent(
      def,
      "unreliable",
      ctx.hardGateReasons.map((code) => `hard_gate:${code}` as ReasonCode),
    );
  }
  if (ctx.normalization.status === "failed" && def.requiresQ) {
    // failureReason은 assemble 입력 검증이 non-null을 보장한다. 여기서
    // 임의 사유를 채우지 않는다 (사유 위조 금지).
    if (!ctx.normalization.failureReason) {
      throw new Error("normalization failed without failureReason");
    }
    return missingComponent(def, "unreliable", [
      `normalization_failed:${ctx.normalization.failureReason}`,
    ]);
  }
  if (INACTIVE_OPTIONAL.has(id)) {
    return missingComponent(def, "not_visible", ["roi_undefined", "scope_not_activated"]);
  }
  const { status, group } = feature.activation;
  if (status === "IMPLEMENTABLE" && group === "B") {
    // B군 label은 투입 게이트 전 결측이다. 비-label optional은 위에서 처리됐다.
    return def.valueKind === "label"
      ? missingComponent(def, "not_visible", ["vlm_enum_not_activated"])
      : missingComponent(def, "not_visible", ["scope_not_activated"]);
  }
  if (status === "IMPLEMENTABLE" && group === "C") {
    return missingComponent(def, "not_visible", ["declaration_not_frozen"]);
  }
  if (status === "BLOCKED") {
    return missingComponent(def, "not_visible", [
      "segmentation_unavailable",
      "capability_absent",
    ]);
  }
  if (status === "CONDITIONAL") {
    if (feature.featureId === "HAIR-02") {
      return def.valueKind === "label"
        ? missingComponent(def, "not_visible", ["vlm_enum_not_activated", "scope_not_activated"])
        : missingComponent(def, "not_visible", ["segmentation_unavailable", "scope_not_activated"]);
    }
    if (TOPOLOGY_CONDITIONAL.has(feature.featureId)) {
      return missingComponent(def, "unreliable", ["topology_unverified", "scope_not_activated"]);
    }
    if (ROI_CONDITIONAL.has(feature.featureId)) {
      return missingComponent(def, "not_visible", ["roi_undefined", "scope_not_activated"]);
    }
    if (LAB_CONDITIONAL.has(feature.featureId)) {
      return missingComponent(def, "not_visible", ["scope_not_activated"]);
    }
    if (SEG_CONDITIONAL.has(feature.featureId)) {
      return missingComponent(def, "not_visible", ["segmentation_unavailable", "scope_not_activated"]);
    }
    return missingComponent(def, "not_visible", ["scope_not_activated"]);
  }
  // A군: PR-1 골격에서는 아직 측정 경로가 연결되지 않았다. 값을 만들지 않고
  // 범위 제외임을 명시한다 (PR-2가 component 관측을 공급하면 대체된다).
  return missingComponent(def, "not_visible", ["scope_not_activated"]);
}

// ── feature state 유도 (MEASUREMENT §3.3.2) ─────────────────────────────
const MISSING_SEVERITY: Record<string, number> = {
  occluded: 4, not_visible: 3, unreliable: 2, not_applicable: 1,
};

export function deriveFeatureState(
  def: FeatureDef,
  components: ComponentObservation[],
): ObservationState {
  const byKey = new Map(components.map((c) => [c.key, c]));
  interface Slot { required: boolean; state: ComponentState }
  const slots: Slot[] = [];
  const grouped = new Set<string>();
  for (const componentDef of def.components) {
    const obs = byKey.get(componentDef.key);
    if (!obs) throw new Error(`missing component observation: ${def.featureId}.${componentDef.key}`);
    if (componentDef.alternativeGroup) {
      if (grouped.has(componentDef.alternativeGroup)) continue;
      grouped.add(componentDef.alternativeGroup);
      const members = def.components.filter(
        (c) => c.alternativeGroup === componentDef.alternativeGroup,
      );
      const memberObs = members.map((m) => byKey.get(m.key)!);
      const valued = memberObs.filter(
        (o) => o.state === "measured" || o.state === "estimated",
      );
      const state: ComponentState = valued.length > 0
        ? valued[0]!.state
        : memberObs.reduce<ComponentState>(
            (worst, o) =>
              (MISSING_SEVERITY[o.state] ?? 0) > (MISSING_SEVERITY[worst] ?? 0)
                ? o.state
                : worst,
            memberObs[0]!.state,
          );
      slots.push({ required: componentDef.required, state });
    } else {
      slots.push({ required: componentDef.required, state: obs.state });
    }
  }
  const valued = (s: Slot) => s.state === "measured" || s.state === "estimated";
  const required = slots.filter((s) => s.required);
  if (required.length > 0 && required.every(valued)) {
    return required.some((s) => s.state === "estimated") ? "estimated" : "measured";
  }
  if (slots.some(valued)) return "partial";
  const pool = required.length > 0 ? required : slots;
  return pool.reduce<ComponentState>(
    (worst, s) =>
      (MISSING_SEVERITY[s.state] ?? 0) > (MISSING_SEVERITY[worst] ?? 0) ? s.state : worst,
    pool[0]!.state,
  );
}

// ── 공급 관측 검증 (PR-2/PR-4 경계) ─────────────────────────────────────
// 게이트를 우회하는 값 공급을 거부한다. 검증 실패는 조립 전체를 중단한다
// (부분 salvage로 유효 결과를 만들지 않는다). MEASUREMENT §3.4 불변식을
// 공급 경계에서 강제한다 (PR #43 감사 P1-3).
const EPS = 1e-6;
function approxEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= EPS + EPS * Math.max(Math.abs(a), Math.abs(b));
}
const QUALITY_FLAGS = new Set<string>([
  "pose_yaw", "pose_pitch", "pose_roll", "high_face_occupancy",
  "perspective_unverifiable", "small_face", "blur", "side_lighting",
  "overexposed", "shadow", "occluded_by_hair", "occluded_by_glasses",
  "occluded_by_beard", "occluded_by_hat", "clipped", "expression_smile",
  "expression_mouth_open", "makeup_present", "topology_unverified",
  "proxy_only", "gaze_dependent", "reliability_uncalibrated",
]);
const REASON_CODES = new Set<string>([
  "topology_unverified", "path_not_used", "capability_absent",
  "segmentation_unavailable", "roi_undefined", "vlm_enum_not_activated",
  "declaration_not_frozen", "external_ref_only", "scope_not_activated",
  "label_not_full", "zero_area", "uncertainty_cross_covariance_unavailable",
  "registry_mismatch",
]);
function isValidReason(reason: unknown): boolean {
  return typeof reason === "string" && (REASON_CODES.has(reason)
    || /^hard_gate:.+/.test(reason)
    || /^normalization_failed:(insufficient_landmarks|eye_landmarks_missing|eye_landmarks_non_finite|ied_not_positive)$/.test(reason));
}
// §4.5 표의 코드별 state (P2 F02). scope_not_activated는 "선언 state 유지
// + 병기", uncertainty_cross_covariance_unavailable은 "값 state 유지"라
// valued 관측에 허용되는 유일한 두 코드다. registry_mismatch는 edge
// 전용이라 component 관측에 쓸 수 없다. occluded 전용 코드는 §4.5에
// 없어(문서 동기화 대상 BLOCKED) occluded 관측에는 state 일치를 강제하지
// 않되 valued 전용·edge 전용 코드는 여전히 거부한다.
const REASON_STATES: Record<string, ComponentState[]> = {
  topology_unverified: ["unreliable"],
  path_not_used: ["not_visible"],
  capability_absent: ["not_visible", "not_applicable"],
  segmentation_unavailable: ["not_visible"],
  roi_undefined: ["not_visible"],
  vlm_enum_not_activated: ["not_visible"],
  declaration_not_frozen: ["not_visible"],
  external_ref_only: ["not_visible"],
  label_not_full: ["not_applicable"],
  zero_area: ["not_applicable"],
};
function validateReasonSemantics(
  id: string, state: ComponentState, reasons: ReasonCode[],
): void {
  const valued = state === "measured" || state === "estimated";
  for (const reason of reasons) {
    if (reason === "registry_mismatch") {
      throw new Error(`registry_mismatch is edge-only: ${id}`);
    }
    if (valued) {
      if (reason !== "scope_not_activated"
        && reason !== "uncertainty_cross_covariance_unavailable") {
        throw new Error(`missing reason on valued observation: ${id} ${reason}`);
      }
      continue;
    }
    if (reason === "uncertainty_cross_covariance_unavailable") {
      throw new Error(`valued-only reason on missing observation: ${id}`);
    }
    if (reason === "scope_not_activated" || state === "occluded") continue;
    const allowed = reason.startsWith("hard_gate:")
      || reason.startsWith("normalization_failed:")
      ? ["unreliable"]
      : REASON_STATES[reason];
    if (!allowed || !allowed.includes(state)) {
      throw new Error(`reason/state mismatch: ${id} ${reason} ${state}`);
    }
  }
}
// 원소 단위 결측이 선언된 벡터: 비율/share 벡터(§3.4-4, operand와 함께
// null)와 SHAPE-01/SHAPE-04 프로파일(표 결측 열 "원소 단위 결측 허용").
function elementMissingAllowed(feature: FeatureDef, def: ComponentDef): boolean {
  return def.ratio !== undefined || def.ratioByElement !== undefined
    || (feature.featureId === "SHAPE-01" && def.key === "width_profile")
    || (feature.featureId === "SHAPE-04" && def.key === "curvature_profile");
}
function checkValueInRange(
  id: string, def: ComponentDef, value: number, elementIndex: number | null,
): void {
  if (!Number.isFinite(value)) throw new Error(`non-finite value: ${id}`);
  if (def.positiveOnly && !(value > 0)) {
    throw new Error(`positiveOnly (0,∞) violated: ${id}`);
  }
  if (def.validRange) {
    const [lo, hi] = def.validRange;
    // 개구간 경계는 끝값 자체가 범위 위반이다 (P2 F01: (0,180) ≠ [0,180]).
    const belowLo = def.validRangeOpen?.lower ? value <= lo : value < lo;
    const aboveHi = def.validRangeOpen?.upper ? value >= hi : value > hi;
    if (belowLo || aboveHi) throw new Error(`validRange violated: ${id}`);
  }
  // Lab 벡터의 L 원소만 [0,100]이다 (동결 표 "L [0,100], a·b 유한 실수").
  if (def.unit === "LAB" && def.valueKind === "vector" && elementIndex === 0
    && def.vectorLabels?.[0] === "L" && (value < 0 || value > 100)) {
    throw new Error(`Lab L range violated: ${id}`);
  }
  // partWhole FRACTION scalar는 0≤value≤1이다 (§3.4-4).
  if (def.valueKind === "scalar" && def.unit === "FRACTION"
    && def.ratio?.partWhole && (value < 0 || value > 1)) {
    throw new Error(`FRACTION partWhole range violated: ${id}`);
  }
}
function checkOperand(
  id: string, operand: RatioOperand | null,
  declaration: RatioDeclaration["numerator"], role: string,
): RatioOperand {
  if (!operand || typeof operand !== "object") {
    throw new Error(`ratio ${role} operand required: ${id}`);
  }
  if (!Number.isFinite(operand.value)
    || operand.quantityKind !== declaration.quantityKind
    || operand.unit !== declaration.unit
    || operand.label !== declaration.label) {
    throw new Error(`ratio ${role} operand declaration mismatch: ${id}`);
  }
  return operand;
}
function checkRatioPair(
  id: string, value: number,
  numerator: RatioOperand | null, denominator: RatioOperand | null,
  declaration: RatioDeclaration,
): void {
  const num = checkOperand(id, numerator, declaration.numerator, "numerator");
  const den = checkOperand(id, denominator, declaration.denominator, "denominator");
  if (!(den.value > 0)) throw new Error(`ratio denominator must be > 0: ${id}`);
  if (!approxEqual(value, num.value / den.value)) {
    throw new Error(`ratio value != numerator/denominator: ${id}`);
  }
}

function validateSupplied(
  feature: FeatureDef,
  def: ComponentDef,
  obs: ComponentObservation,
  ctx: MissingContext,
): void {
  const id = `${feature.featureId}.${def.key}`;
  if (obs.key !== def.key || obs.unit !== def.unit) {
    throw new Error(`observation identity mismatch: ${id}`);
  }
  if (!Array.isArray(obs.qualityFlags)
    || obs.qualityFlags.some((flag: QualityFlag) => !QUALITY_FLAGS.has(flag))) {
    throw new Error(`qualityFlags outside closed vocabulary: ${id}`);
  }
  if (!Array.isArray(obs.reasons) || obs.reasons.some((r) => !isValidReason(r))) {
    throw new Error(`reasons outside closed vocabulary: ${id}`);
  }
  const valued = obs.state === "measured" || obs.state === "estimated";
  if (!valued && !["occluded", "not_visible", "not_applicable", "unreliable"].includes(obs.state)) {
    throw new Error(`component state outside vocabulary: ${id}`);
  }
  // F02: reasons 상태 의미 (§4.5)와 reliability_uncalibrated 필수/금지
  // (§5.2.2, FEATURE_REGISTRY §0.1 전 component 필수). 그 외 qualityFlags는
  // valued/missing 모두 실제 품질 저하 정보로 보존한다 (일괄 삭제 금지).
  validateReasonSemantics(id, obs.state, obs.reasons);
  const uncalibratedFlag = obs.qualityFlags.includes("reliability_uncalibrated");
  if (def.reliabilityCalibration.status === "UNCALIBRATED" && !uncalibratedFlag) {
    throw new Error(`reliability_uncalibrated flag required: ${id}`);
  }
  if (def.reliabilityCalibration.status === "CALIBRATED" && uncalibratedFlag) {
    throw new Error(`reliability_uncalibrated flag on calibrated component: ${id}`);
  }
  if (valued) {
    if (!mayProduceValue(feature)) {
      throw new Error(`value supplied for gated/inactive feature: ${id}`);
    }
    if (ctx.hardGateReasons && ctx.hardGateReasons.length > 0) {
      throw new Error(`value supplied despite hard gate failure: ${id}`);
    }
    if (ctx.normalization.status === "failed" && def.requiresQ) {
      throw new Error(`value supplied despite normalization failure: ${id}`);
    }
    if (def.externalRef) throw new Error(`externalRef component cannot hold value: ${id}`);
    if (!obs.actualPath || !def.allowedPaths.includes(obs.actualPath)) {
      throw new Error(`actualPath not allowed: ${id}`);
    }
    if (obs.confClass !== def.confClassByPath[obs.actualPath]) {
      throw new Error(`confClass mismatch: ${id}`);
    }
    // derivation·aggregation 선언 없는 DERIVED component는 값을 만들 수
    // 없다 (SKIN-01.undertone_direction: 정규화 여부 미동결).
    if (obs.actualPath === "DERIVED" && !def.derivation && !def.aggregation) {
      throw new Error(`DERIVED value without derivation/aggregation declaration: ${id}`);
    }
    if (!Number.isFinite(obs.reliabilityIndex)
      || obs.reliabilityIndex < 0 || obs.reliabilityIndex > 1) {
      throw new Error(`reliabilityIndex outside [0,1]: ${id}`);
    }
    if (obs.reliabilityTier !== reliabilityTierOf(obs.state, obs.reliabilityIndex)) {
      throw new Error(`reliabilityTier mismatch: ${id}`);
    }
    // 보정 전 uncertainty는 null 강제다 (MEASUREMENT §5.3).
    if (def.reliabilityCalibration.status === "UNCALIBRATED" && obs.uncertainty !== null) {
      throw new Error(`uncertainty before calibration forbidden: ${id}`);
    }
    const held = [obs.value, obs.vector, obs.label].filter((v) => v !== null).length;
    if (held !== 1) throw new Error(`exactly one value field required: ${id}`);
    if (def.valueKind === "scalar") {
      if (obs.value === null) throw new Error(`scalar value required: ${id}`);
      checkValueInRange(id, def, obs.value, null);
    } else if (def.valueKind === "vector") {
      if (!Array.isArray(obs.vector)) throw new Error(`vector value required: ${id}`);
      const labels = def.vectorLabels;
      if (!labels || obs.vector.length !== labels.length) {
        throw new Error(`vector length != vectorLabels length: ${id}`);
      }
      let nonNull = 0;
      obs.vector.forEach((element, i) => {
        if (element === null) {
          if (!elementMissingAllowed(feature, def)) {
            throw new Error(`vector element null not declared: ${id}[${i}]`);
          }
        } else {
          nonNull += 1;
          checkValueInRange(id, def, element, i);
        }
      });
      if (nonNull === 0) throw new Error(`valued vector with all elements null: ${id}`);
    } else {
      if (obs.label === null || !(def.enumValues ?? []).includes(obs.label)) {
        throw new Error(`label outside enumValues: ${id}`);
      }
      if (def.thresholdStatus === "UNCALIBRATED") {
        throw new Error(`UNCALIBRATED label forbidden: ${id}`);
      }
    }
    validateDualNormalization(feature, def, obs, ctx);
    validateRatioOperands(feature, def, obs);
  } else {
    // §3.4-1 결측 불변식: 잔여 필드 전수 null.
    if (
      obs.value !== null || obs.vector !== null || obs.label !== null
      || obs.valueIed !== null || obs.valueFaceW !== null
      || obs.vectorIed !== null || obs.vectorFaceW !== null
      || obs.numerator !== null || obs.denominator !== null
      || obs.ratioOperandsByElement !== null
      || obs.actualPath !== null || obs.confClass !== null
      || obs.reliabilityIndex !== 0 || obs.reliabilityTier !== "unusable"
      || obs.uncertainty !== null
    ) {
      throw new Error(`missing observation invariant violated: ${id}`);
    }
    if (obs.reasons.length === 0) throw new Error(`missing reasons required: ${id}`);
    if (def.externalRef
      && (obs.state !== "not_visible" || !obs.reasons.includes("external_ref_only"))) {
      throw new Error(`externalRef must stay not_visible/external_ref_only: ${id}`);
    }
  }
}

// §3.4-3 이중 정규화. value는 canonical 단위(IED/IED_INV) 값이며
// valueIed/vectorIed는 그 복사, valueFaceW/vectorFaceW는 faceWInIed가
// 있을 때만 정합하게 기록한다 (역길이는 곱셈). SELF_REFERENCE는
// valueFaceW 기록 금지(항등식 1 저장 금지), NOT_APPLICABLE은 네 필드
// 전부 null이다.
function validateDualNormalization(
  feature: FeatureDef, def: ComponentDef,
  obs: ComponentObservation, ctx: MissingContext,
): void {
  const id = `${feature.featureId}.${def.key}`;
  const faceW = ctx.normalization.faceWInIed;
  const convert = (ied: number): number => def.dualNormalization === "IED_INV_AND_FACE_W_INV"
    ? ied * faceW!
    : ied / faceW!;
  if (def.dualNormalization === "NOT_APPLICABLE") {
    if (obs.valueIed !== null || obs.valueFaceW !== null
      || obs.vectorIed !== null || obs.vectorFaceW !== null) {
      throw new Error(`dual normalization fields must be null: ${id}`);
    }
    return;
  }
  if (def.valueKind === "scalar") {
    if (obs.vectorIed !== null || obs.vectorFaceW !== null) {
      throw new Error(`scalar dual normalization vector fields must be null: ${id}`);
    }
    if (obs.valueIed === null || !Number.isFinite(obs.valueIed)
      || !approxEqual(obs.valueIed, obs.value!)) {
      throw new Error(`valueIed required and must equal value: ${id}`);
    }
    if (def.dualNormalization === "SELF_REFERENCE") {
      if (obs.valueFaceW !== null) {
        throw new Error(`SELF_REFERENCE valueFaceW must be null: ${id}`);
      }
    } else if (faceW === null) {
      if (obs.valueFaceW !== null) {
        throw new Error(`valueFaceW without faceWInIed: ${id}`);
      }
    } else if (obs.valueFaceW === null || !Number.isFinite(obs.valueFaceW)
      || !approxEqual(obs.valueFaceW, convert(obs.valueIed))) {
      throw new Error(`valueFaceW inconsistent with valueIed/faceWInIed: ${id}`);
    }
    return;
  }
  if (def.valueKind === "vector") {
    if (obs.valueIed !== null || obs.valueFaceW !== null) {
      throw new Error(`vector dual normalization scalar fields must be null: ${id}`);
    }
    const labels = def.vectorLabels!;
    if (!Array.isArray(obs.vectorIed) || obs.vectorIed.length !== labels.length) {
      throw new Error(`vectorIed required with vectorLabels length: ${id}`);
    }
    obs.vector!.forEach((element, i) => {
      const ied = obs.vectorIed![i]!;
      if ((element === null) !== (ied === null)
        || (element !== null && (!Number.isFinite(ied!) || !approxEqual(ied!, element)))) {
        throw new Error(`vectorIed must mirror vector: ${id}[${i}]`);
      }
    });
    if (faceW === null) {
      if (obs.vectorFaceW !== null) {
        throw new Error(`vectorFaceW without faceWInIed: ${id}`);
      }
      return;
    }
    if (!Array.isArray(obs.vectorFaceW) || obs.vectorFaceW.length !== labels.length) {
      throw new Error(`vectorFaceW required with vectorLabels length: ${id}`);
    }
    obs.vector!.forEach((element, i) => {
      const face = obs.vectorFaceW![i]!;
      // SHAPE-01 광대 원소는 SELF_REFERENCE라 1 기록 금지, null이다.
      const selfReferenceElement = feature.featureId === "SHAPE-01"
        && def.key === "width_profile" && labels[i] === "cheek";
      if (element === null || selfReferenceElement) {
        if (face !== null) throw new Error(`vectorFaceW element must be null: ${id}[${i}]`);
      } else if (face === null || !Number.isFinite(face)
        || !approxEqual(face, convert(element))) {
        throw new Error(`vectorFaceW inconsistent: ${id}[${i}]`);
      }
    });
    return;
  }
  throw new Error(`dual normalization on label component: ${id}`);
}

// §3.4-4 비율 operand. ratio 선언 scalar는 numerator/denominator,
// ratio 선언 vector(share)와 ratioByElement vector는 원소별 operand가
// 필수이며 선언·값 정합을 강제한다. 선언 없는 component는 세 필드 전부
// null이다 (BROW-03.peak_position_mean은 평균 자체 operand 없음).
function validateRatioOperands(
  feature: FeatureDef, def: ComponentDef, obs: ComponentObservation,
): void {
  const id = `${feature.featureId}.${def.key}`;
  if (def.ratio && def.valueKind === "scalar") {
    if (obs.ratioOperandsByElement !== null) {
      throw new Error(`scalar ratio ratioOperandsByElement must be null: ${id}`);
    }
    checkRatioPair(id, obs.value!, obs.numerator, obs.denominator, def.ratio);
    return;
  }
  if ((def.ratio || def.ratioByElement) && def.valueKind === "vector") {
    if (obs.numerator !== null || obs.denominator !== null) {
      throw new Error(`vector ratio numerator/denominator must be null: ${id}`);
    }
    const labels = def.vectorLabels!;
    if (!Array.isArray(obs.ratioOperandsByElement)
      || obs.ratioOperandsByElement.length !== labels.length) {
      throw new Error(`ratioOperandsByElement required with vectorLabels length: ${id}`);
    }
    const denominators: number[] = [];
    let presentSum = 0;
    let allPresent = true;
    obs.vector!.forEach((element, i) => {
      const operands = obs.ratioOperandsByElement![i]!;
      const declaration = def.ratioByElement?.[i] ?? def.ratio!;
      if (element === null) {
        allPresent = false;
        if (operands !== null) {
          throw new Error(`missing element operand must be null: ${id}[${i}]`);
        }
        return;
      }
      if (!operands) throw new Error(`ratio operand required: ${id}[${i}]`);
      checkRatioPair(id, element, operands.numerator, operands.denominator, declaration);
      denominators.push(operands.denominator.value);
      presentSum += element;
    });
    if (def.ratio && !def.ratioByElement) {
      // share 벡터: 공통 분모, 전 원소 존재 시 합=1 (§3.4-4).
      if (denominators.some((d) => !approxEqual(d, denominators[0]!))) {
        throw new Error(`share vector denominators must agree: ${id}`);
      }
      if (allPresent && !approxEqual(presentSum, 1)) {
        throw new Error(`share vector must sum to 1: ${id}`);
      }
      if (!allPresent && presentSum > 1 + EPS) {
        throw new Error(`partial share vector sum exceeds 1: ${id}`);
      }
    }
    return;
  }
  if (obs.numerator !== null || obs.denominator !== null
    || obs.ratioOperandsByElement !== null) {
    throw new Error(`ratio operand fields must be null without ratio declaration: ${id}`);
  }
}

// ── edge 결측 생성 ──────────────────────────────────────────────────────
// 상태·사유는 FINAL_CLOSURE_W3W4 §5.4 그룹을 따른다. E01/E07/E08도
// PR-1에서는 Graph 연산을 하지 않으므로 명시적 결측이다 (PR-3 소유).
function missingEdge(
  def: EdgeDef,
  observations: Map<string, ComponentObservation>,
): GraphEdge {
  const inputIds = edgeInputIds(def);
  const inputStates: Record<string, ObservationState> = {};
  def.inputs.forEach((input, i) => {
    const id = inputIds[i]!;
    if (input.kind === "component") {
      inputStates[id] = observations.get(id)?.state ?? "not_visible";
    } else if (input.kind === "segment_target") {
      inputStates[id] = "not_applicable";
    } else {
      inputStates[id] = "not_visible";
    }
  });
  let state: Exclude<ComponentState, "measured" | "estimated">;
  let reasons: ReasonCode[];
  if (def.activation.status === "BLOCKED") {
    state = "not_visible";
    reasons = def.edgeId.startsWith("scalar_difference:FORE-04")
      ? ["capability_absent"]
      : ["capability_absent", "segmentation_unavailable"];
  } else if (def.activation.status === "CONDITIONAL") {
    const topology = def.inputs.some((input) => input.kind === "primitive")
      || def.edgeId.includes("BROW-06") || def.edgeId.includes("BROW-04");
    if (topology) {
      state = "unreliable";
      reasons = ["topology_unverified", "scope_not_activated"];
    } else {
      state = "not_visible";
      reasons = ["scope_not_activated"];
    }
  } else {
    state = "not_visible";
    reasons = ["scope_not_activated"];
  }
  const internalOnly = def.inputs.some(
    (input) => input.kind === "component" && isInternalOnly(input.ref),
  ) || def.derivedFromFeatureIds.some(
    (featureId) => featureDef(featureId)?.internalOnly === true,
  );
  return {
    edgeId: def.edgeId,
    relationKind: def.relationKind,
    inputIds,
    state,
    inputStates,
    reliabilityIndex: 0,
    reliabilityTier: "unusable",
    internalOnly,
    uncertainty: null,
    evidenceCeiling: def.evidenceCeiling,
    independentEvidence: def.independentEvidence,
    derivedFromFeatureIds: def.derivedFromFeatureIds,
    provenance: {
      formulaId: def.formulaId,
      coordinateSystem: def.coordinateSystem,
      inputIds,
      omittedOptionalInputIds: [],
      alignmentId: def.alignmentId ?? null,
    },
    reasons,
    payload: null,
  } as GraphEdge;
}

function graphNodes(): GraphNode[] {
  const nodes = new Map<string, GraphNode>();
  for (const def of EDGE_DEFS) {
    for (const input of def.inputs) {
      if (input.kind === "component") {
        const id = observationId(input.ref);
        if (!nodes.has(id)) {
          nodes.set(id, {
            nodeId: id,
            nodeKind: "component",
            segment: featureDef(input.ref.featureId)?.segment ?? null,
          });
        }
      } else if (input.kind === "primitive" || input.kind === "derived_scalar") {
        const id = input.kind === "primitive" ? input.primitiveId : input.derivedId;
        if (!nodes.has(id)) {
          nodes.set(id, { nodeId: id, nodeKind: input.kind, segment: null });
        }
      }
    }
  }
  return [...nodes.values()];
}

// ── 조립 ────────────────────────────────────────────────────────────────
export interface AssembleInput {
  conditions: CaptureConditions;
  gate: CaptureGateResult;
  normalization: NormalizationResult;
  covarianceGroupId: string;
  // PR-2/PR-4 공급 관측. 키는 observationId(`${featureId}.${componentKey}`).
  // 공급되지 않은 component는 선언 기준 명시적 결측으로 채운다.
  componentObservations?: ReadonlyMap<string, ComponentObservation>;
}

// gate/normalization 입력 동치 검사 (§3.4-12, PR #43 감사 P1-3⑥).
// 모순 입력은 사유를 위조해 메우지 않고 조립을 중단한다.
function validateAssembleInput(input: AssembleInput): void {
  const { gate, normalization } = input;
  if (!Array.isArray(gate.hardReasons)
    || gate.hardReasons.some((r) => !r || typeof r.code !== "string" || r.code.length === 0)) {
    throw new Error("gate hardReasons malformed");
  }
  if (gate.captureAllowed !== (gate.hardReasons.length === 0)) {
    throw new Error("gate captureAllowed/hardReasons inconsistent");
  }
  if (!Number.isFinite(gate.measurementReliability)
    || gate.measurementReliability < 0 || gate.measurementReliability > 1) {
    throw new Error("gate measurementReliability outside [0,1]");
  }
  if (normalization.status === "ok") {
    if (normalization.iedPx === null || !Number.isFinite(normalization.iedPx)
      || !(normalization.iedPx > 0)) {
      throw new Error("normalization ok requires positive finite iedPx");
    }
    if (normalization.failureReason !== null) {
      throw new Error("normalization ok requires failureReason null");
    }
    if (normalization.faceWInIed !== null
      && (!Number.isFinite(normalization.faceWInIed)
        || !(normalization.faceWInIed > 0))) {
      throw new Error("normalization faceWInIed must be positive finite or null");
    }
  } else if (normalization.status === "failed") {
    if (normalization.iedPx !== null || normalization.faceWInIed !== null) {
      throw new Error("normalization failed requires iedPx/faceWInIed null");
    }
    if (!normalization.failureReason
      || !["insufficient_landmarks", "eye_landmarks_missing",
        "eye_landmarks_non_finite", "ied_not_positive"]
        .includes(normalization.failureReason)) {
      throw new Error("normalization failed requires failureReason");
    }
  } else {
    throw new Error("normalization status outside vocabulary");
  }
}

// 조립 후 교차 검사: mean은 양측 valued일 때만, 값은 선언된 평균과
// 일치해야 한다 (§3.4-5). derivation component 입력이 선언된 경우 입력
// component가 결측이면 파생 값도 성립하지 않는다 (M-DER 전파).
function validateCrossComponent(
  observationById: Map<string, ComponentObservation>,
  supplied: ReadonlyMap<string, ComponentObservation>,
): void {
  const valued = (obs: ComponentObservation | undefined): boolean =>
    obs !== undefined && (obs.state === "measured" || obs.state === "estimated");
  for (const feature of FEATURE_DEFS) {
    for (const def of feature.components) {
      const id = `${feature.featureId}.${def.key}`;
      const obs = observationById.get(id)!;
      if (!valued(obs)) continue;
      if (def.aggregation) {
        const sources = def.aggregation.sourceKeys.map(
          (key) => observationById.get(`${feature.featureId}.${key}`),
        );
        if (!sources.every(valued)) {
          throw new Error(`mean supplied without both sides valued: ${id}`);
        }
        const [a, b] = sources as [ComponentObservation, ComponentObservation];
        if (def.valueKind === "scalar" && a.value !== null && b.value !== null) {
          const expected = def.aggregation.method === "circular_mean_of_sides"
            ? Math.atan2(
                Math.sin(a.value * Math.PI / 180) + Math.sin(b.value * Math.PI / 180),
                Math.cos(a.value * Math.PI / 180) + Math.cos(b.value * Math.PI / 180),
              ) * 180 / Math.PI
            : (a.value + b.value) / 2;
          const diff = def.aggregation.method === "circular_mean_of_sides"
            ? Math.abs(((obs.value! - expected + 540) % 360) - 180)
            : Math.abs(obs.value! - expected);
          if (diff > EPS + EPS * Math.abs(expected)) {
            throw new Error(`mean value inconsistent with sides: ${id}`);
          }
        } else if (def.valueKind === "scalar"
          && feature.featureId === "PERI-02" && def.key === "delta_e_mean") {
          // 양측 ΔLab에서 각각 ΔE76을 계산한 뒤 평균한다 (선언 고정).
          const norm = (v: (number | null)[]): number =>
            Math.hypot(...(v as number[]));
          const expected = (norm(a.vector!) + norm(b.vector!)) / 2;
          if (!approxEqual(obs.value!, expected)) {
            throw new Error(`mean value inconsistent with sides: ${id}`);
          }
        } else if (def.valueKind === "vector") {
          obs.vector!.forEach((element, i) => {
            const x = a.vector![i]!;
            const y = b.vector![i]!;
            if (x === null || y === null) {
              if (element !== null) {
                throw new Error(`mean element without both sides: ${id}[${i}]`);
              }
              return;
            }
            const mode = def.aggregation!.elementAggregation?.[i] ?? "mean";
            const expected = mode === "abs_mean"
              ? (Math.abs(x) + Math.abs(y)) / 2
              : (x + y) / 2;
            if (element === null || !approxEqual(element, expected)) {
              throw new Error(`mean element inconsistent with sides: ${id}[${i}]`);
            }
          });
        }
      }
      if (def.derivation) {
        for (const ref of def.derivation.inputs) {
          const inputId = observationId(ref);
          if (!valued(observationById.get(inputId))) {
            throw new Error(`derived value without valued input ${inputId}: ${id}`);
          }
        }
      }
      if (def.alternativeGroup) {
        // 값 보유 1개면 나머지 후보의 공급 결측은 path_not_used여야 한다.
        for (const member of feature.components) {
          if (member.key === def.key
            || member.alternativeGroup !== def.alternativeGroup) continue;
          const memberId = `${feature.featureId}.${member.key}`;
          const given = supplied.get(memberId);
          if (given && !valued(given)
            && (given.state !== "not_visible"
              || !given.reasons.includes("path_not_used"))) {
            throw new Error(`alternativeGroup non-selected must be path_not_used: ${memberId}`);
          }
        }
      }
    }
  }
}

export function assembleMeasurementOutput(input: AssembleInput): MeasurementOutput {
  validateAssembleInput(input);
  const supplied = input.componentObservations ?? new Map();
  for (const id of supplied.keys()) {
    const dot = id.indexOf(".");
    const ref = { featureId: id.slice(0, dot), componentKey: id.slice(dot + 1) };
    if (!componentDef(ref)) throw new Error(`unknown component observation: ${id}`);
  }
  const ctx: MissingContext = {
    hardGateReasons: input.gate.captureAllowed
      ? null
      : input.gate.hardReasons.map((reason) => reason.code),
    normalization: input.normalization,
  };
  const observationById = new Map<string, ComponentObservation>();
  const observations: FeatureObservation[] = FEATURE_DEFS.map((feature) => {
    const components = feature.components.map((def) => {
      const id = `${feature.featureId}.${def.key}`;
      const given = supplied.get(id);
      const obs = given ?? missingFor(feature, def, ctx);
      if (given) validateSupplied(feature, def, given, ctx);
      observationById.set(id, obs);
      return obs;
    });
    // alternativeGroup 값 보유 0..1 (MEASUREMENT §3.4-7).
    const groups = new Map<string, number>();
    feature.components.forEach((def, i) => {
      if (!def.alternativeGroup) return;
      const obs = components[i]!;
      if (obs.state === "measured" || obs.state === "estimated") {
        groups.set(def.alternativeGroup, (groups.get(def.alternativeGroup) ?? 0) + 1);
      }
    });
    for (const [group, count] of groups) {
      if (count > 1) {
        throw new Error(`alternativeGroup holds ${count} values: ${feature.featureId}.${group}`);
      }
    }
    const primary = components.find((c) => c.key === feature.primaryComponentKey);
    const primaryDef = feature.components.find((c) => c.key === feature.primaryComponentKey);
    let primaryReliability = primary?.reliabilityIndex ?? 0;
    if (primaryDef?.alternativeGroup) {
      const selected = feature.components
        .map((def, i) => ({ def, obs: components[i]! }))
        .find(({ def, obs }) =>
          def.alternativeGroup === primaryDef.alternativeGroup
          && (obs.state === "measured" || obs.state === "estimated"));
      primaryReliability = selected?.obs.reliabilityIndex ?? 0;
    }
    return {
      featureId: feature.featureId,
      segment: feature.segment,
      state: deriveFeatureState(feature, components),
      nature: feature.nature,
      mutable: feature.mutable,
      internalOnly: feature.internalOnly,
      primaryComponentKey: feature.primaryComponentKey,
      components,
      reliabilityIndex: primaryReliability,
      evidenceCeiling: feature.evidenceCeiling,
      limitations: feature.limitations,
    };
  });
  validateCrossComponent(observationById, supplied);
  const edges = [...EDGE_DEFS]
    .sort((a, b) => (a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0))
    .map((def) => missingEdge(def, observationById));
  const graph: FacialFeatureGraph = {
    edgeRegistryVersion: EDGE_REGISTRY_VERSION,
    primitiveRegistryVersion: PRIMITIVE_REGISTRY_VERSION,
    nodes: graphNodes(),
    edges,
  };
  return {
    schemaVersion: MEASUREMENT_SCHEMA_VERSION,
    registryVersion: FEATURE_REGISTRY_VERSION,
    edgeRegistryVersion: EDGE_REGISTRY_VERSION,
    primitiveRegistryVersion: PRIMITIVE_REGISTRY_VERSION,
    conditions: input.conditions,
    gate: input.gate,
    normalization: input.normalization,
    covarianceGroupId: input.covarianceGroupId,
    crossCovariances: [],
    observations,
    graph,
  };
}

// ── 선언 무결성 검증 (스키마 테스트가 사용) ─────────────────────────────
export function validateRegistryIntegrity(): string[] {
  const issues: string[] = [];
  const featureIds = new Set<string>();
  let componentCount = 0;
  for (const feature of FEATURE_DEFS) {
    if (featureIds.has(feature.featureId)) issues.push(`duplicate featureId ${feature.featureId}`);
    featureIds.add(feature.featureId);
    if (!/^[A-Z]+-[0-9]{2}$/.test(feature.featureId)) {
      issues.push(`featureId grammar ${feature.featureId}`);
    }
    const keys = new Set<string>();
    for (const def of feature.components) {
      componentCount += 1;
      const id = `${feature.featureId}.${def.key}`;
      if (keys.has(def.key)) issues.push(`duplicate component key ${id}`);
      keys.add(def.key);
      // W1 §1.6 문법 + 레지스트리 정본의 쪽 접미사 _imgL/_imgR 허용.
      if (!/^[a-z][a-z0-9_]*(_img[LR])?$/.test(def.key)) {
        issues.push(`componentKey grammar ${id}`);
      }
      if (def.allowedPaths.length === 0) issues.push(`allowedPaths empty ${id}`);
      for (const path of def.allowedPaths) {
        if (!def.confClassByPath[path]) issues.push(`confClassByPath missing ${id} ${path}`);
      }
      if (!def.capClass) issues.push(`capClass missing ${id}`);
      const hasCapture = def.factorSet.includes("capture");
      if (hasCapture !== (def.sensitivity !== null)) {
        issues.push(`sensitivity/capture factor mismatch ${id}`);
      }
      const factorVars = Object.values(def.factorInputs).flat();
      if (new Set(factorVars).size !== factorVars.length) {
        issues.push(`factorInputs duplicate variable ${id}`);
      }
      for (const occ of def.occludedBy) {
        if (!componentDef(occ)) issues.push(`occludedBy ref missing ${id} -> ${occ.featureId}.${occ.componentKey}`);
      }
      if (def.derivation) {
        for (const ref of def.derivation.inputs) {
          if (!componentDef(ref)) issues.push(`derivation input missing ${id} -> ${observationId(ref)}`);
        }
        // 입력이 landmark span인 파생은 landmarkInputs로 명시한다.
        // component 입력도 landmark 입력도 없는 derivation은 금지다.
        const landmarkInputs = def.derivation.landmarkInputs ?? [];
        if (def.derivation.inputs.length + landmarkInputs.length === 0) {
          issues.push(`derivation without any input ${id}`);
        }
        for (const input of landmarkInputs) {
          if (input.kind !== "landmark_span" || input.landmarkIndices.length === 0
            || input.landmarkIndices.some((i) => !Number.isInteger(i) || i < 0)
            || !input.declaration) {
            issues.push(`derivation landmarkInput malformed ${id}`);
          }
        }
        // W1 §2.1.3 formulaId별 출력 단위 정합 (입력 개수는 위 검사).
        const formulaUnit: Record<string, string[]> = {
          ratio_of_components: ["RATIO", "FRACTION"],
          share_vector: ["FRACTION"],
          complement_fraction: ["FRACTION"],
          delta_e76: ["LAB_DE"],
          delta_l: ["LAB"],
          delta_lab_vector: ["LAB_DELTA"],
          log_ratio: ["RATIO", "NONE"],
        };
        const allowedUnits = formulaUnit[def.derivation.formulaId];
        if (allowedUnits && !allowedUnits.includes(def.unit)) {
          issues.push(`derivation formula/unit mismatch ${id} ${def.derivation.formulaId} ${def.unit}`);
        }
        if (def.derivation.formulaId === "difference") {
          for (const ref of def.derivation.inputs) {
            const inputDef = componentDef(ref);
            if (inputDef && inputDef.unit !== def.unit) {
              issues.push(`derivation difference unit mismatch ${id}`);
            }
          }
        }
      }
      // validRange 인코딩 정합: positiveOnly는 null 구간과만, 무한 경계는
      // [0,Infinity]/[-Infinity,0] 부호 경계로만 쓴다. 개구간 표시
      // (validRangeOpen)는 유한 경계에만, 최소 한쪽 true로만 선언한다
      // (양쪽 폐구간은 표시 부재가 정본이라 중복 표현 금지, P2 F01).
      if (def.positiveOnly && def.validRange !== null) {
        issues.push(`positiveOnly with validRange ${id}`);
      }
      if (def.validRangeOpen && !def.validRange) {
        issues.push(`validRangeOpen without validRange ${id}`);
      }
      if (def.validRange) {
        const [lo, hi] = def.validRange;
        if (Number.isNaN(lo) || Number.isNaN(hi) || lo > hi
          || (lo === -Infinity && hi !== 0)
          || (hi === Infinity && lo !== 0)
          || lo === Infinity || hi === -Infinity) {
          issues.push(`validRange malformed ${id}`);
        }
        if (def.validRangeOpen) {
          const { lower, upper } = def.validRangeOpen;
          if ((!lower && !upper)
            || (lower && !Number.isFinite(lo))
            || (upper && !Number.isFinite(hi))
            || ((lower || upper) && lo >= hi)) {
            issues.push(`validRangeOpen malformed ${id}`);
          }
        }
      }
      if (def.externalRef && !componentDef(def.externalRef)) {
        issues.push(`externalRef missing ${id}`);
      }
      if (def.role === "mean" && !def.aggregation) issues.push(`mean without aggregation ${id}`);
      if (def.aggregation) {
        for (const sourceKey of def.aggregation.sourceKeys) {
          if (!keys.has(sourceKey) && !feature.components.some((c) => c.key === sourceKey)) {
            issues.push(`aggregation source missing ${id} ${sourceKey}`);
          }
        }
        if (def.unit === "DEG" && def.aggregation.method !== "circular_mean_of_sides") {
          issues.push(`angle mean not circular ${id}`);
        }
        if (def.aggregation.elementAggregation
          && (def.valueKind !== "vector"
            || def.aggregation.elementAggregation.length !== (def.vectorLabels?.length ?? -1))) {
          issues.push(`elementAggregation length mismatch ${id}`);
        }
      }
      if (def.unit === "DEG" && !def.angleClass) issues.push(`angleClass missing ${id}`);
      if (def.unit !== "DEG" && def.angleClass) issues.push(`angleClass on non-DEG ${id}`);
      if (def.valueKind === "label") {
        if (!def.enumValues || def.enumValues.length === 0) issues.push(`enumValues empty ${id}`);
        for (const label of def.enumValues ?? []) {
          if (def.stateLabelMap && label in def.stateLabelMap) {
            issues.push(`state label in enumValues ${id} ${label}`);
          }
        }
      }
      if (def.ratio) {
        const { numerator, denominator } = def.ratio;
        if (numerator.unit !== denominator.unit) {
          issues.push(`ratio operand unit mismatch ${id}`);
        }
        if (def.unit === "FRACTION" && !def.ratio.partWhole) {
          issues.push(`FRACTION without partWhole ${id}`);
        }
      }
      // 비율 평균 mean은 양측 operand 참조가 원칙이라 ratio 선언을 유지
      // 하지만, BROW-03.peak_position_mean처럼 동결 표가 "평균 자체는
      // operand 없음"으로 선언한 mean은 ratio 선언이 없다.
      if ((def.unit === "RATIO" || def.unit === "FRACTION") && !def.ratio && !def.ratioByElement
        && !(def.role === "mean" && def.aggregation)) {
        issues.push(`ratio declaration missing ${id}`);
      }
      if (def.dualNormalization === "IED_AND_FACE_W" && def.unit !== "IED") {
        issues.push(`dualNormalization unit mismatch ${id}`);
      }
      if (def.dualNormalization === "IED_INV_AND_FACE_W_INV" && def.unit !== "IED_INV") {
        issues.push(`dualNormalization inv unit mismatch ${id}`);
      }
    }
    const primary = feature.components.find((c) => c.key === feature.primaryComponentKey);
    if (!primary) issues.push(`primaryComponentKey missing ${feature.featureId}`);
    else if (!primary.required) issues.push(`primaryComponentKey not required ${feature.featureId}`);
    const groups = new Map<string, ComponentDef[]>();
    for (const def of feature.components) {
      if (!def.alternativeGroup) continue;
      const list = groups.get(def.alternativeGroup) ?? [];
      list.push(def);
      groups.set(def.alternativeGroup, list);
    }
    for (const [group, members] of groups) {
      if (new Set(members.map((m) => m.required)).size !== 1) {
        issues.push(`alternativeGroup required mismatch ${feature.featureId}.${group}`);
      }
      const priorities = members.map((m) => m.alternativePriority);
      if (new Set(priorities).size !== priorities.length || priorities.includes(undefined)) {
        issues.push(`alternativeGroup priority invalid ${feature.featureId}.${group}`);
      }
    }
    if (feature.evidenceCeiling.level === "E2" || feature.evidenceCeiling.level === "E3") {
      if (feature.evidenceCeiling.refs.length === 0) {
        issues.push(`E2+ without refs ${feature.featureId}`);
      }
    }
  }
  if (FEATURE_DEFS.length !== 101) issues.push(`feature count ${FEATURE_DEFS.length}`);
  if (componentCount !== 202) issues.push(`component count ${componentCount}`);

  const edgeIds = new Set<string>();
  for (const def of EDGE_DEFS) {
    if (edgeIds.has(def.edgeId)) issues.push(`duplicate edgeId ${def.edgeId}`);
    edgeIds.add(def.edgeId);
    // edgeId 문법: gating_enum 입력 제외 (EDGE_REGISTRY §3 표).
    const expected = `${def.relationKind}:${edgeIdInputIds(def).join("+")}`;
    if (def.edgeId !== expected) issues.push(`edgeId grammar ${def.edgeId}`);
    if (def.edgeFactor !== 1) issues.push(`edgeFactor not 1 ${def.edgeId}`);
    const hasMeasurableInput = def.inputs.some((input) => input.kind !== "segment_target");
    if (!hasMeasurableInput) issues.push(`edge without measurable input ${def.edgeId}`);
    for (const input of def.inputs) {
      if (input.kind === "component" && !componentDef(input.ref)) {
        issues.push(`edge input missing ${def.edgeId} -> ${observationId(input.ref)}`);
      }
      if (input.kind === "segment_target" && def.relationKind !== "categorical_overlap") {
        issues.push(`segment_target outside categorical_overlap ${def.edgeId}`);
      }
    }
    if (def.relationKind === "curve_comparison" && !def.alignmentId) {
      issues.push(`curve alignmentId missing ${def.edgeId}`);
    }
    if (def.relationKind !== "curve_comparison" && def.alignmentId) {
      issues.push(`alignmentId outside curve_comparison ${def.edgeId}`);
    }
    if (def.relationKind === "angle_alignment" && !def.angleClass) {
      issues.push(`angle edge angleClass missing ${def.edgeId}`);
    }
  }
  if (EDGE_DEFS.length !== 29) issues.push(`edge count ${EDGE_DEFS.length}`);
  return issues;
}
