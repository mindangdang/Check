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
  type ReasonCode,
} from "./measurementContract";
import { FEATURE_DEFS, componentDef, featureDef, isInternalOnly, mayProduceValue } from "./registry";
import { EDGE_DEFS, edgeInputIds } from "./edgeRegistry";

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
    return missingComponent(def, "unreliable", [
      `normalization_failed:${ctx.normalization.failureReason ?? "ied_not_positive"}`,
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
// (부분 salvage로 유효 결과를 만들지 않는다).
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
  const valued = obs.state === "measured" || obs.state === "estimated";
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
    const held = [obs.value, obs.vector, obs.label].filter((v) => v !== null).length;
    if (held !== 1) throw new Error(`exactly one value field required: ${id}`);
    if (def.valueKind === "scalar" && obs.value === null) throw new Error(`scalar value required: ${id}`);
    if (def.valueKind === "vector" && obs.vector === null) throw new Error(`vector value required: ${id}`);
    if (def.valueKind === "label") {
      if (obs.label === null || !(def.enumValues ?? []).includes(obs.label)) {
        throw new Error(`label outside enumValues: ${id}`);
      }
    }
    if (def.thresholdStatus === "UNCALIBRATED" && obs.label !== null) {
      throw new Error(`UNCALIBRATED label forbidden: ${id}`);
    }
    if (obs.reliabilityTier !== reliabilityTierOf(obs.state, obs.reliabilityIndex)) {
      throw new Error(`reliabilityTier mismatch: ${id}`);
    }
    // 보정 전 uncertainty는 null 강제다 (MEASUREMENT §5.3).
    if (def.reliabilityCalibration.status === "UNCALIBRATED" && obs.uncertainty !== null) {
      throw new Error(`uncertainty before calibration forbidden: ${id}`);
    }
  } else {
    if (
      obs.value !== null || obs.vector !== null || obs.label !== null
      || obs.actualPath !== null || obs.confClass !== null
      || obs.reliabilityIndex !== 0 || obs.uncertainty !== null
    ) {
      throw new Error(`missing observation invariant violated: ${id}`);
    }
    if (obs.reasons.length === 0) throw new Error(`missing reasons required: ${id}`);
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

export function assembleMeasurementOutput(input: AssembleInput): MeasurementOutput {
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
      if ((def.unit === "RATIO" || def.unit === "FRACTION") && !def.ratio && !def.ratioByElement) {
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
    const expected = `${def.relationKind}:${edgeInputIds(def).join("+")}`;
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
