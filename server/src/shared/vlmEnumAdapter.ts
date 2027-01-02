// L0 PR-4 — VLM enum adapter & validation boundary (S3).
//
// B군 34개 feature의 VLM enum 후보를 수용·매핑·검증하는 선언·검증
// 골격이다. B군 활성화나 실제 Luna 호출은 범위 밖이며, 이 모듈은 기존
// 운영 경로(actions/viral/vision)에서 import하지 않는다.
//
// 근거: FACIAL_MEASUREMENT_SPEC §6.3, IMPLEMENTATION_PLAN §7.5,
// FINAL_CLOSURE_W3W4_CONTRACT §2.2, L0_DOC_RECONCILIATION §4/§7.
// canonical 타입·선언은 PR-1 소유 파일을 import만 한다. 소비자별 중복
// canonical 타입을 만들지 않으며, adapter 내부 후보 타입은 canonical
// 관측(ComponentObservation)과 명확히 구분한다.
//
// 신뢰 경계:
// - 후보 검증 성공과 canonical 값 공급 승인은 별개 상태다. 활성화
//   게이트(OD-14 검수·OD-15 토큰/정확도 평가·후속 승인)가 닫힌 동안
//   검증된 후보도 MeasurementOutput에 유효값으로 공급하지 않는다.
//   B군 canonical 출력은 not_visible + vlm_enum_not_activated +
//   null/reliability 0을 유지한다 (measurementOutput 골격).
// - VLM은 정성 enum 후보 생산자다. deterministic 측정값·landmark·ROI·
//   operand·normalization을 만들 수 없고, 후보에 그런 필드가 있으면
//   후보 전체를 거부한다. actualPath/confClass/capClass/evidenceCeiling/
//   internalOnly는 모델 주장이 아니라 Registry 선언과 실행 경로가 정한다.
// - selfReportedConfidence는 provenance로만 보존한다. calibrated
//   reliability로 변환하지 않으며 reliabilityIndex를 배정하지 않는다
//   (활성화 후 배정 규칙은 MEASUREMENT §6.3, 이 PR에서 적용하지 않음).
// - uncertainty/cross-covariance는 미보정 상태에서 null이다.
// - 사진 속 지시·사용자 선호는 검증 규칙을 바꾸지 못한다. 이 모듈은
//   그런 입력을 받지 않는다.

import type {
  ComponentDef,
  ComponentObservation,
  ComponentRef,
  EvidenceLevel,
  FeatureDef,
  ObservationState,
} from "../../../client/src/face/measurementContract";
import { FEATURE_DEFS, componentDef, featureDef, isInternalOnly } from "../../../client/src/face/registry";
import { EDGE_DEFS } from "../../../client/src/face/edgeRegistry";

// ── 활성화 게이트 ────────────────────────────────────────────────────────
// 이 PR에서 게이트를 여는 경로는 없다. 조건 충족 선언도 하지 않는다.
export const VLM_ENUM_ACTIVATION_GATE = {
  status: "closed",
  blockers: [
    "OD-14 enum catalog 검수 미완료",
    "OD-15 토큰 예산·정확도 평가 미실행",
    "후속 활성화 승인 없음",
  ],
} as const;

// ── B군 coverage (Registry 선언에서 파생, 하드코딩 복제 금지) ───────────
export interface VlmEnumComponentCoverage {
  ref: ComponentRef;
  required: boolean;
  valueKind: ComponentDef["valueKind"];
  allowedPaths: ComponentDef["allowedPaths"];
  capClass: ComponentDef["capClass"];
  enumValues: readonly string[] | null;
  stateLabels: readonly string[];
  externalRef: ComponentRef | null;
  internalOnly: boolean;
  // 선언 존재는 활성화 승인이 아니다. OD-14 검수 전 catalog는 미확정이다.
  catalogStatus: "declared_unreviewed_od14" | "not_vlm_label";
  candidateEligible: boolean;
}

export interface VlmEnumFeatureCoverage {
  featureId: string;
  primaryComponentKey: string;
  evidenceCeiling: EvidenceLevel;
  internalOnly: boolean;
  components: VlmEnumComponentCoverage[];
}

function isVlmLabelComponent(def: ComponentDef): boolean {
  return def.valueKind === "label"
    && def.allowedPaths.includes("VLM")
    && def.enumValues !== null
    && !def.externalRef;
}

export const B_GROUP_FEATURES: readonly FeatureDef[] = FEATURE_DEFS.filter(
  (f) => f.activation.status === "IMPLEMENTABLE" && f.activation.group === "B",
);

export const B_GROUP_COVERAGE: readonly VlmEnumFeatureCoverage[] =
  B_GROUP_FEATURES.map((feature) => ({
    featureId: feature.featureId,
    primaryComponentKey: feature.primaryComponentKey,
    evidenceCeiling: feature.evidenceCeiling.level,
    internalOnly: feature.internalOnly,
    components: feature.components.map((def) => {
      const ref = { featureId: feature.featureId, componentKey: def.key };
      const eligible = isVlmLabelComponent(def);
      return {
        ref,
        required: def.required,
        valueKind: def.valueKind,
        allowedPaths: def.allowedPaths,
        capClass: def.capClass,
        enumValues: def.enumValues,
        stateLabels: def.stateLabelMap ? Object.keys(def.stateLabelMap) : [],
        externalRef: def.externalRef ?? null,
        internalOnly: isInternalOnly(ref),
        catalogStatus: eligible ? "declared_unreviewed_od14" : "not_vlm_label",
        candidateEligible: eligible,
      };
    }),
  }));

// ── 후보 타입 (canonical 관측이 아니다) ──────────────────────────────────
// 입력은 신뢰할 수 없는 unknown이다. 허용 키는 동결 VlmEnumObservation
// (§6.3)의 4개뿐이며, 그 외 키(value·reliability·evidence·actualPath·
// landmark 등)는 위조 시도로 보고 후보를 거부한다.
const CANDIDATE_KEYS = new Set([
  "featureId", "componentKey", "label", "selfReportedConfidence",
]);
const CONFIDENCES = new Set(["high", "medium", "low"]);

export type VlmCandidateRejectionCode =
  | "not_an_object"
  | "unexpected_field"
  | "missing_field"
  | "unknown_feature"
  | "not_b_group"
  | "unknown_component"
  | "external_ref_component"
  | "not_vlm_label_component"
  | "path_not_allowed"
  | "label_not_string"
  | "unregistered_enum"
  | "invalid_confidence"
  | "duplicate_candidate"
  | "conflicting_candidate"
  | "applicability_not_met";

export interface ValidatedVlmEnumCandidate {
  ref: ComponentRef;
  // 유효 label이면 문자열, stateLabelMap 변환 대상이면 null이다 (§6.3).
  label: string | null;
  // stateLabelMap으로 변환된 결측 state. 유효 label이면 null이다.
  mappedState: Exclude<ObservationState, "partial" | "measured" | "estimated"> | null;
  selfReportedConfidence: "high" | "medium" | "low";
  provenance: {
    source: "vlm_candidate";
    // 실행 경로가 결정한다. 모델이 주장할 수 없다.
    actualPath: "VLM";
    confClass: ComponentDef["confClassByPath"]["VLM"];
    capClass: ComponentDef["capClass"];
    evidenceCeiling: EvidenceLevel;
    internalOnly: boolean;
    catalogStatus: "declared_unreviewed_od14";
  };
  // 후보 검증 성공 ≠ 공급 승인. 게이트가 닫힌 동안 항상 false다.
  supplyEligible: false;
  activationGate: "closed";
  reliabilityIndex: null;
  uncertainty: null;
  applicability: "met" | "unverified";
}

export interface RejectedVlmEnumCandidate {
  index: number;
  ref: ComponentRef | null;
  codes: VlmCandidateRejectionCode[];
}

export interface VlmEnumValidationResult {
  accepted: ValidatedVlmEnumCandidate[];
  rejected: RejectedVlmEnumCandidate[];
  activationGate: "closed";
}

// ACC-02/03/04는 ACC-01=none(안경 없음)이면 not_applicable이다
// (W3W4 §2.2). 같은 배치에서 ACC-01=none이 검증되면 프레임 후보는
// applicability 미충족으로 거부한다. ACC-01 후보가 없으면 적용 가능성을
// 확정할 수 없어 unverified로 남긴다 (공급은 게이트가 어차피 차단).
const GLASSES_DEPENDENT = new Set(["ACC-02", "ACC-03", "ACC-04"]);

interface ParsedCandidate {
  index: number;
  ref: ComponentRef;
  feature: FeatureDef;
  def: ComponentDef;
  label: string;
  confidence: "high" | "medium" | "low";
}

function parseCandidate(
  raw: unknown,
  index: number,
): { parsed: ParsedCandidate } | { rejected: RejectedVlmEnumCandidate } {
  const reject = (codes: VlmCandidateRejectionCode[], ref: ComponentRef | null = null) =>
    ({ rejected: { index, ref, codes } });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return reject(["not_an_object"]);
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((k) => !CANDIDATE_KEYS.has(k))) return reject(["unexpected_field"]);
  if (keys.length !== CANDIDATE_KEYS.size) return reject(["missing_field"]);
  const { featureId, componentKey, label, selfReportedConfidence } = record;
  if (typeof featureId !== "string" || typeof componentKey !== "string") {
    return reject(["missing_field"]);
  }
  const ref = { featureId, componentKey };
  const feature = featureDef(featureId);
  if (!feature) return reject(["unknown_feature"], ref);
  if (feature.activation.status !== "IMPLEMENTABLE" || feature.activation.group !== "B") {
    return reject(["not_b_group"], ref);
  }
  const def = componentDef(ref);
  if (!def) return reject(["unknown_component"], ref);
  if (def.externalRef) return reject(["external_ref_component"], ref);
  if (!def.allowedPaths.includes("VLM")) return reject(["path_not_allowed"], ref);
  if (!isVlmLabelComponent(def)) return reject(["not_vlm_label_component"], ref);
  if (typeof label !== "string") return reject(["label_not_string"], ref);
  const inEnum = def.enumValues?.includes(label) ?? false;
  const inStateMap = def.stateLabelMap ? Object.hasOwn(def.stateLabelMap, label) : false;
  if (!inEnum && !inStateMap) return reject(["unregistered_enum"], ref);
  if (typeof selfReportedConfidence !== "string" || !CONFIDENCES.has(selfReportedConfidence)) {
    return reject(["invalid_confidence"], ref);
  }
  return {
    parsed: {
      index, ref, feature, def, label,
      confidence: selfReportedConfidence as ParsedCandidate["confidence"],
    },
  };
}

/**
 * 신뢰할 수 없는 VLM enum 후보 배치를 검증한다.
 *
 * 개별 후보의 실패는 독립적인 다른 후보의 검증을 무효화하지 않는다.
 * 단, 같은 component에 대한 중복·상충 후보는 미확정 정책(어느 쪽을
 * 택할지)을 임의 확정하지 않으므로 해당 component 후보 전부를
 * 값 공급 대상에서 제외한다. 검증 성공 후보도 게이트가 닫힌 동안
 * canonical 출력에 공급되지 않는다.
 */
export function validateVlmEnumCandidates(raw: unknown): VlmEnumValidationResult {
  const rejected: RejectedVlmEnumCandidate[] = [];
  if (!Array.isArray(raw)) {
    return {
      accepted: [],
      rejected: [{ index: -1, ref: null, codes: ["not_an_object"] }],
      activationGate: "closed",
    };
  }
  const parsed: ParsedCandidate[] = [];
  raw.forEach((item, index) => {
    const result = parseCandidate(item, index);
    if ("parsed" in result) parsed.push(result.parsed);
    else rejected.push(result.rejected);
  });

  // 중복·상충: 같은 ref 후보가 2개 이상이면 전부 제외한다.
  const byRef = new Map<string, ParsedCandidate[]>();
  for (const p of parsed) {
    const id = `${p.ref.featureId}.${p.ref.componentKey}`;
    byRef.set(id, [...(byRef.get(id) ?? []), p]);
  }
  const unique: ParsedCandidate[] = [];
  for (const group of byRef.values()) {
    if (group.length === 1) {
      unique.push(group[0]!);
      continue;
    }
    const identical = group.every((p) => p.label === group[0]!.label);
    for (const p of group) {
      rejected.push({
        index: p.index,
        ref: p.ref,
        codes: [identical ? "duplicate_candidate" : "conflicting_candidate"],
      });
    }
  }

  const glassesNone = unique.some(
    (p) => p.ref.featureId === "ACC-01" && p.label === "none",
  );
  const glassesPresent = unique.some(
    (p) => p.ref.featureId === "ACC-01" && p.label !== "none"
      && !(p.def.stateLabelMap && Object.hasOwn(p.def.stateLabelMap, p.label)),
  );

  const accepted: ValidatedVlmEnumCandidate[] = [];
  for (const p of unique) {
    if (glassesNone && GLASSES_DEPENDENT.has(p.ref.featureId)) {
      rejected.push({ index: p.index, ref: p.ref, codes: ["applicability_not_met"] });
      continue;
    }
    const mappedState = p.def.stateLabelMap?.[p.label] ?? null;
    accepted.push({
      ref: p.ref,
      label: mappedState ? null : p.label,
      mappedState,
      selfReportedConfidence: p.confidence,
      provenance: {
        source: "vlm_candidate",
        actualPath: "VLM",
        confClass: p.def.confClassByPath.VLM,
        capClass: p.def.capClass,
        evidenceCeiling: p.feature.evidenceCeiling.level,
        internalOnly: isInternalOnly(p.ref),
        catalogStatus: "declared_unreviewed_od14",
      },
      supplyEligible: false,
      activationGate: "closed",
      reliabilityIndex: null,
      uncertainty: null,
      applicability: GLASSES_DEPENDENT.has(p.ref.featureId) && !glassesPresent
        ? "unverified"
        : "met",
    });
  }
  rejected.sort((a, b) => a.index - b.index);
  return { accepted, rejected, activationGate: "closed" };
}

/**
 * canonical 공급 경계. 게이트가 닫힌 동안 검증된 후보도 공급하지
 * 않으므로 항상 빈 배열이다. assembleMeasurementOutput의 fail-closed
 * 불변식을 완화하지 않으며, B군 결측은 골격이 만든다.
 */
export function vlmEnumCanonicalSupply(
  _validated: readonly ValidatedVlmEnumCandidate[],
): ReadonlyMap<string, ComponentObservation> {
  return new Map();
}

// ── 향후 Graph(E25–E29) 입력 참조 ────────────────────────────────────────
// B군 label component를 입력으로 받는 등록 edge를 Registry에서 파생한다.
// Graph 연산·edge 값 생성은 범위 밖이며, 게이트 전에는 명시적 결측이다.
export interface VlmGraphInputRef {
  edgeId: string;
  relationKind: string;
  vlmInputs: ComponentRef[];
  evidenceCeiling: EvidenceLevel;
  independentEvidence: boolean;
  activationStatus: string;
  activationConditions: readonly string[];
  inputConditions: readonly string[];
}

export const VLM_GRAPH_INPUT_REFS: readonly VlmGraphInputRef[] = EDGE_DEFS
  .map((edge) => {
    const vlmInputs = edge.inputs.flatMap((input) => {
      // gating_enum 입력(coverage_fraction E18–E23 등)은 부재 판정 전용이라
      // E25–E29 enum 관계 입력과 구분한다.
      if (input.kind !== "component" || input.role !== "primary") return [];
      const feature = featureDef(input.ref.featureId);
      const def = componentDef(input.ref);
      return feature?.activation.group === "B" && def && isVlmLabelComponent(def)
        ? [input.ref]
        : [];
    });
    return { edge, vlmInputs };
  })
  .filter(({ vlmInputs }) => vlmInputs.length > 0)
  .map(({ edge, vlmInputs }) => ({
    edgeId: edge.edgeId,
    relationKind: edge.relationKind,
    vlmInputs,
    evidenceCeiling: edge.evidenceCeiling,
    independentEvidence: edge.independentEvidence,
    activationStatus: edge.activation.status,
    activationConditions: edge.activation.conditions,
    inputConditions: edge.inputConditions,
  }));
