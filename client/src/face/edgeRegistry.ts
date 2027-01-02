// L0 PR-1 — Edge Registry 선언 실물 (S1).
//
// 전사 원본: FACIAL_EDGE_REGISTRY.md (FINAL DESIGN FREEZE 2027-01-02)
// §3 등록 후보 정의 29개, §3.1 입력 변환, §4 전파·해석, §5 상태별 사유·
// 활성화 조건, §6 비등록 X01–X32. 스키마는 RELATIONSHIP_REASONER_SPEC
// §1.2 + FINAL_CLOSURE_W1_SCHEMA §2.2 병합본이다.
//
// 이 모듈은 선언 전용이다. Graph 연산은 PR-3 소유이며 여기서 값을 만들지
// 않는다. E01/E07/E08은 후속 Graph 구현 대상, E25–E29는 연산 계약만
// 선언하고 B군 입력 활성화 전에는 유효한 값을 생성하지 않는다.
// 원시량(curve/region/profile)은 미선언이라 primitive 입력 edge는
// 활성화할 수 없다 (primitiveRegistryVersion=null).

import type { EdgeDef, EdgeInput } from "./measurementContract";
import { EDGE_REGISTRY_VERSION } from "./measurementContract";

export { EDGE_REGISTRY_VERSION };

const comp = (featureId: string, componentKey: string): EdgeInput => ({
  kind: "component",
  ref: { featureId, componentKey },
  role: "primary",
});
const gating = (featureId: string, componentKey: string): EdgeInput => ({
  kind: "component",
  ref: { featureId, componentKey },
  role: "gating_enum",
});
const prim = (primitiveId: string): EdgeInput => ({ kind: "primitive", primitiveId });

type EdgeSeed = Omit<EdgeDef, "edgeId" | "formulaId" | "edgeFactor" | "inputRequirements">
  & { inputRequirements: Partial<EdgeDef["inputRequirements"]> };

function inputIdOf(input: EdgeInput): string {
  switch (input.kind) {
    case "component": return `${input.ref.featureId}.${input.ref.componentKey}`;
    case "primitive": return input.primitiveId;
    case "derived_scalar": return input.derivedId;
    case "segment_target": return `segment:${input.segment}`;
  }
}

// edgeId는 gating_enum 입력을 제외하고 만든다 (EDGE_REGISTRY §3 표:
// E18–E23 edgeId에 gating ACC-06/ACC-01/GROOM-01이 들어가지 않는다).
// gating 입력 선언 자체와 GraphEdge.inputStates 기록은 유지한다.
export function edgeIdInputIds(def: Pick<EdgeDef, "inputs">): string[] {
  return def.inputs
    .filter((input) => !(input.kind === "component" && input.role === "gating_enum"))
    .map(inputIdOf);
}

function edge(seed: EdgeSeed): EdgeDef {
  return {
    ...seed,
    edgeId: `${seed.relationKind}:${edgeIdInputIds(seed).join("+")}`,
    formulaId: `${seed.relationKind}@1`,
    edgeFactor: 1,
    inputRequirements: {
      allowedStates: ["measured", "estimated"],
      requiresQ: true,
      ...seed.inputRequirements,
    },
  };
}

export const EDGE_DEFS: EdgeDef[] = [
  edge({
    relationKind: "scalar_log_ratio",
    inputs: [comp("LIP-01", "width"), comp("NOSE-02", "width")],
    directed: true, coordinateSystem: "q",
    inputRequirements: { denominatorPositive: true, sameOperandKindAndUnit: true },
    evidenceCeiling: "E0", principleLinks: [],
    independentEvidence: false, derivedFromFeatureIds: ["NOSE-03"],
    activation: { status: "IMPLEMENTABLE", conditions: [] },
    inputConditions: ["양쪽 measured/estimated, 분모>0. 길이≤0은 validRange 실패로 unreliable"],
  }),
  edge({
    relationKind: "scalar_log_ratio",
    inputs: [comp("HAIR-02", "crown_volume"), { kind: "derived_scalar", derivedId: "face_length_glabella" }],
    directed: true, coordinateSystem: "q",
    inputRequirements: { denominatorPositive: true, sameOperandKindAndUnit: true },
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-01", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: ["PROP-03"],
    activation: { status: "BLOCKED", conditions: ["SEG 도입·라이선스 OD-01 미결", "glabella 9[M] topology 미검증"] },
    inputConditions: ["HAIR-02 연속 component가 SEG로 측정되고 face_length_glabella>0일 때만. enum 선택 시 not_visible/path_not_used"],
  }),
  edge({
    relationKind: "scalar_difference",
    inputs: [comp("BROW-06", "brow_eye_distance_imgL"), comp("BROW-06", "brow_eye_distance_imgR")],
    directed: true, coordinateSystem: "q",
    inputRequirements: { sameOperandKindAndUnit: true },
    evidenceCeiling: "E0", principleLinks: [],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["눈썹 하단선·눈 상단 [M] topology 검증 (MEASUREMENT §9.2)"] },
    inputConditions: ["양쪽 BROW-06 measured/estimated. 한쪽 가림이면 그 상태 전파, 반대쪽 대체 금지"],
  }),
  edge({
    relationKind: "scalar_difference",
    inputs: [comp("FORE-04", "exposure_fraction"), comp("HAIR-04", "coverage_fraction")],
    directed: true, coordinateSystem: "q",
    inputRequirements: {},
    evidenceCeiling: "E0",
    principleLinks: [{ principleId: "REL-04", role: "applicability" }],
    independentEvidence: false, derivedFromFeatureIds: [],
    activation: { status: "BLOCKED", conditions: ["HAIR-04.coverage_fraction 독립 측정 정의 부재 (현행 서술은 FORE-04 역수 항등식)"] },
    inputConditions: ["현행 정의로는 성립하지 않음. 독립 덮임률 정의 개정 전 생성 금지"],
  }),
  ...(["imgL", "imgR"] as const).map((side) => edge({
    relationKind: "angle_alignment",
    inputs: [comp("BROW-04", `tail_angle_${side}`), comp("EYE-02", `canthal_tilt_${side}`)],
    directed: true, coordinateSystem: "q_mirrored", angleClass: "directed_ray",
    inputRequirements: {},
    evidenceCeiling: "E0", principleLinks: [],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["눈썹 상단선 [M] topology 검증 (BROW-04 정점·꼬리)"] },
    inputConditions: ["같은 쪽 BROW-04·EYE-02 measured/estimated, 거울 정규화 규약 일치"],
  })),
  ...(["imgL", "imgR"] as const).map((side) => edge({
    relationKind: "angle_alignment",
    inputs: [comp("LIP-04", `corner_angle_${side}`), comp("EYE-02", `canthal_tilt_${side}`)],
    directed: true, coordinateSystem: "q_mirrored", angleClass: "directed_ray",
    inputRequirements: {},
    evidenceCeiling: "E0", principleLinks: [],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "IMPLEMENTABLE", conditions: [] },
    inputConditions: ["같은 쪽 LIP-04·EYE-02 measured/estimated. 표정 state는 입력 감쇠로 반영"],
  })),
  ...(["imgL", "imgR"] as const).map((side) => edge({
    relationKind: "curve_comparison",
    inputs: [prim(`brow_upper_curve_${side}`), prim(`jaw_side_curve_${side}`)],
    directed: true, coordinateSystem: "shape_normalized",
    alignmentId: "shape_orientation_preserving",
    inputRequirements: {},
    evidenceCeiling: "E0",
    principleLinks: [{ principleId: "REL-02", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["눈썹 곡선 [M] topology 검증", "곡선 reliabilityIndex 산정 규칙 선언", "jaw 부분곡선 점 순서 확정"] },
    inputConditions: ["양쪽 곡선 measured/estimated, 끝점 존재, 가림 구간 없음. 부분 가림이면 전체 occluded"],
  })),
  ...(["imgL", "imgR"] as const).map((side) => edge({
    relationKind: "curve_comparison",
    inputs: [prim(`eye_upper_lid_curve_${side}`), prim(`lip_upper_half_curve_${side}`)],
    directed: true, coordinateSystem: "shape_normalized",
    alignmentId: "shape_orientation_preserving",
    inputRequirements: {},
    evidenceCeiling: "E0", principleLinks: [],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["눈 상단선·입술 외곽 [M] topology 검증", "곡선 reliabilityIndex 산정 규칙 선언"] },
    inputConditions: ["E09와 같은 곡선 조건. topology 검증 전 unreliable/topology_unverified"],
  })),
  edge({
    relationKind: "color_difference",
    inputs: [comp("LIP-05", "lab"), comp("OUTFIT-03", "lab")],
    directed: true, coordinateSystem: "lab",
    inputRequirements: {},
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-08", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["HSL→Lab 이관 + 검증"] },
    inputConditions: ["양쪽 Lab 벡터 measured/estimated, 조명 게이트 통과"],
  }),
  edge({
    relationKind: "color_difference",
    inputs: [comp("HAIR-06", "lab"), comp("OUTFIT-03", "lab")],
    directed: true, coordinateSystem: "lab",
    inputRequirements: {},
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-08", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["HSL→Lab 이관 + 검증"] },
    inputConditions: ["양쪽 Lab measured/estimated, 조명 게이트 통과"],
  }),
  edge({
    relationKind: "color_difference",
    inputs: [comp("LIP-05", "lab"), comp("HAIR-06", "lab")],
    directed: true, coordinateSystem: "lab",
    inputRequirements: {},
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-08", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["HSL→Lab 이관 + 검증"] },
    inputConditions: ["양쪽 Lab measured/estimated, 조명 게이트 통과"],
  }),
  edge({
    relationKind: "area_log_ratio",
    inputs: [prim("hair_region"), prim("face_oval_region")],
    directed: true, coordinateSystem: "image_frame",
    inputRequirements: { denominatorPositive: true, requiresQ: false },
    evidenceCeiling: "E1",
    principleLinks: [
      { principleId: "REL-01", role: "supporting" },
      { principleId: "REL-05", role: "supporting" },
    ],
    independentEvidence: false, derivedFromFeatureIds: ["HAIR-08"],
    activation: { status: "BLOCKED", conditions: ["영역 마스크·영역 정의 부재, SEG 미결 (OD-01)", "영역 reliabilityIndex 규칙 부재"] },
    inputConditions: ["양쪽 영역 면적비>0, 마스크 유효. 헤어 면적 0이면 not_applicable(zero_area)"],
  }),
  edge({
    relationKind: "coverage_fraction",
    inputs: [prim("hair_region"), prim("forehead_region")],
    directed: true, coordinateSystem: "image_frame",
    inputRequirements: { denominatorPositive: true, requiresQ: false },
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-04", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "BLOCKED", conditions: ["영역 마스크 부재 (SEG 미결, OD-01)", "대상 영역 경계 정의 부재", "영역 reliabilityIndex 규칙 부재"] },
    inputConditions: ["마스크 유효 시 겹침 0도 유효값. 헤어 부재 관찰 시 not_applicable"],
  }),
  ...([
    { target: "forehead_region", gate: gating("ACC-06", "hat_form"), principle: "REL-04", note: "ACC-06=none이면 not_applicable(모자 없음)" },
    { target: "hair_region", gate: gating("ACC-06", "hat_form"), principle: "REL-01", note: "ACC-06=none이면 not_applicable(모자 없음)" },
  ]).map(({ target, gate, principle, note }) => edge({
    relationKind: "coverage_fraction",
    inputs: [prim("hat_region"), prim(target), gate],
    directed: true, coordinateSystem: "image_frame",
    inputRequirements: { denominatorPositive: true, requiresQ: false },
    evidenceCeiling: "E0",
    principleLinks: [{ principleId: principle, role: "applicability" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "BLOCKED", conditions: ["영역 마스크 부재 (SEG 미결, OD-01)", "대상 영역 경계 정의 부재", "영역 reliabilityIndex 규칙 부재"] },
    inputConditions: [note, "모자 있으나 마스크 없으면 not_visible"],
  })),
  ...([
    { target: "eye_region", note: "ACC-01=none이면 not_applicable(안경 없음)" },
    { target: "brow_region", note: "ACC-01=none이면 not_applicable(안경 없음)" },
  ]).map(({ target, note }) => edge({
    relationKind: "coverage_fraction",
    inputs: [prim("glasses_region"), prim(target), gating("ACC-01", "glasses_presence_width")],
    directed: true, coordinateSystem: "image_frame",
    inputRequirements: { denominatorPositive: true, requiresQ: false },
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-03", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "BLOCKED", conditions: ["영역 마스크 부재 (SEG 미결, OD-01)", "대상 영역 경계 정의 부재", "영역 reliabilityIndex 규칙 부재"] },
    inputConditions: [note, "안경 있으나 마스크 없으면 not_visible"],
  })),
  ...([
    { target: "philtrum_region", principle: "REL-07" },
    { target: "jaw_region", principle: "REL-02" },
  ]).map(({ target, principle }) => edge({
    relationKind: "coverage_fraction",
    inputs: [prim("beard_region"), prim(target), gating("GROOM-01", "beard_form")],
    directed: true, coordinateSystem: "image_frame",
    inputRequirements: { denominatorPositive: true, requiresQ: false },
    evidenceCeiling: "E0",
    principleLinks: [{ principleId: principle, role: "applicability" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "BLOCKED", conditions: ["영역 마스크 부재 (SEG 미결, OD-01)", "대상 영역 경계 정의 부재", "영역 reliabilityIndex 규칙 부재"] },
    inputConditions: ["GROOM-01=none이면 not_applicable(수염 없음)", "수염 있으나 마스크 없으면 not_visible"],
  })),
  edge({
    relationKind: "width_profile_difference",
    inputs: [prim("hair_silhouette_profile"), comp("SHAPE-01", "width_profile")],
    directed: true, coordinateSystem: "q",
    inputRequirements: { sameOperandKindAndUnit: true },
    evidenceCeiling: "E0",
    principleLinks: [
      { principleId: "REL-01", role: "supporting" },
      { principleId: "REL-05", role: "supporting" },
    ],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "BLOCKED", conditions: ["헤어 실루엣 프로파일 원시량 부재", "레벨 세로 위치 앵커링 미선언", "프로파일 reliabilityIndex 규칙 부재"] },
    inputConditions: ["양쪽 프로파일 전 레벨 존재, levelIds 동일. 한 레벨이라도 결측이면 전체 결측"],
  }),
  edge({
    relationKind: "enum_cooccurrence",
    inputs: [comp("ACC-03", "frame_form"), comp("EYE-05", "corner_impression")],
    directed: false, coordinateSystem: "image_frame",
    inputRequirements: { requiresQ: false },
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-03", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["B군 입력 활성화 (OD-14 검수·토큰 실측·정확도 평가)"] },
    inputConditions: ["양쪽 라벨 유효. 안경 없음이면 not_applicable. B군 게이트 전 명시적 결측"],
  }),
  edge({
    relationKind: "enum_cooccurrence",
    inputs: [comp("OUTFIT-01", "neckline_form"), comp("OUTFIT-04", "shoulder_impression")],
    directed: false, coordinateSystem: "image_frame",
    inputRequirements: { requiresQ: false },
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-09", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["B군 입력 활성화 (OD-14 검수·토큰 실측·정확도 평가)"] },
    inputConditions: ["양쪽 라벨 유효. B군 게이트 전 명시적 결측"],
  }),
  edge({
    relationKind: "enum_cooccurrence",
    inputs: [comp("HAIR-04", "bangs_form"), comp("FORE-03", "hairline_shape")],
    directed: false, coordinateSystem: "image_frame",
    inputRequirements: { requiresQ: false },
    evidenceCeiling: "E0", principleLinks: [],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["B군 입력 활성화 (OD-14 검수·토큰 실측·정확도 평가)"] },
    inputConditions: ["양쪽 라벨 유효. covered는 occluded로 변환돼 payload null. B군 게이트 전 명시적 결측"],
  }),
  edge({
    relationKind: "categorical_overlap",
    inputs: [comp("ACC-02", "frame_brow_offset_impression"), { kind: "segment_target", segment: "brow" }],
    directed: true, coordinateSystem: "image_frame",
    inputRequirements: { requiresQ: false },
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-03", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["B군 입력 활성화 (OD-14 검수·토큰 실측·정확도 평가)"] },
    inputConditions: ["안경 없음이면 not_applicable. B군 게이트 전에는 not_applicable 단정 금지, 명시적 결측"],
  }),
  edge({
    relationKind: "categorical_overlap",
    inputs: [comp("HAIR-04", "bangs_form"), { kind: "segment_target", segment: "forehead" }],
    directed: true, coordinateSystem: "image_frame",
    inputRequirements: { requiresQ: false },
    evidenceCeiling: "E1",
    principleLinks: [{ principleId: "REL-04", role: "supporting" }],
    independentEvidence: true, derivedFromFeatureIds: [],
    activation: { status: "CONDITIONAL", conditions: ["B군 입력 활성화 (OD-14 검수·토큰 실측·정확도 평가)"] },
    inputConditions: ["bangs_form=full일 때만 성립, 다른 유효 라벨이면 not_applicable(label_not_full). B군 게이트 전 명시적 결측"],
  }),
];

// 비등록 고정 관계 X01–X32 (EDGE_REGISTRY §6): 생성 금지 목록.
// edgeId가 이 항목에 해당하면 스키마 테스트가 실패해야 한다.
export const EXCLUDED_RELATIONS: ReadonlyArray<{
  id: string;
  name: string;
  disposition: "폐기" | "대체" | "중복" | "비호환" | "입력 부재"
    | "비호환·대체" | "중복·입력 부재" | "비호환·입력 부재";
}> = [
  { id: "X01", name: "relative_size: NOSE-03(파생)", disposition: "중복" },
  { id: "X02", name: "relative_size: JAW-01(파생)", disposition: "중복" },
  { id: "X03", name: "relative_size: PROP-02 내부 쌍", disposition: "입력 부재" },
  { id: "X04", name: "relative_position: BROW-05", disposition: "중복" },
  { id: "X05", name: "relative_position: PROP-06 쌍", disposition: "입력 부재" },
  { id: "X06", name: "shape_similarity: BROW-02↔SHAPE-04(턱 구간)", disposition: "비호환·대체" },
  { id: "X07", name: "shape_similarity: EYE-02↔LIP-04 곡선", disposition: "비호환" },
  { id: "X08", name: "shape_contrast: BROW-02↔JAW-02", disposition: "비호환" },
  { id: "X09", name: "shape_contrast: SHAPE-04 상단↔하단 구간", disposition: "입력 부재" },
  { id: "X10", name: "color_contrast: BROW-07", disposition: "중복" },
  { id: "X11", name: "color_contrast: GROOM-03", disposition: "중복·입력 부재" },
  { id: "X12", name: "color_contrast: PERI-02", disposition: "중복" },
  { id: "X13", name: "visual_density: BROW-01 두께↔SKIN-05", disposition: "비호환" },
  { id: "X14", name: "visual_density: GROOM-01↔JAW-05 (REL-12 후보)", disposition: "비호환" },
  { id: "X15", name: "framing: HAIR-08→face_shape", disposition: "비호환·대체" },
  { id: "X16", name: "silhouette_interaction: HAIR-03↔SHAPE-01", disposition: "비호환·대체" },
  { id: "X17", name: "silhouette_interaction: OUTFIT-04(enum)↔JAW-01", disposition: "비호환" },
  { id: "X18", name: "silhouette_interaction: HAIR-02↔PROP-03", disposition: "비호환·대체" },
  { id: "X19", name: "REL-10 광택 총량 (FORE-05+NOSE-06+CHEEK-04+SKIN-06)", disposition: "입력 부재" },
  { id: "X20", name: "REL-11 눈밑×프레임 (PERI-01×ACC-02)", disposition: "비호환" },
  { id: "X21", name: "REL-13 블러셔×광대 (GROOM-03×CHEEK-01/04)", disposition: "비호환·입력 부재" },
  { id: "X22", name: "share_vector_difference: PHIL-03↔PROP-05", disposition: "비호환" },
  { id: "X23", name: "enum_ordinal_difference: ACC-03 두께", disposition: "입력 부재" },
  { id: "X24", name: "framing: HAIR-04→forehead", disposition: "대체" },
  { id: "X25", name: "framing: ACC-01→eye", disposition: "대체" },
  { id: "X26", name: "occlusion: HAIR-04→FORE-01", disposition: "대체" },
  { id: "X27", name: "occlusion: ACC-06→FORE-01", disposition: "대체" },
  { id: "X28", name: "occlusion: ACC-06→HAIR-02", disposition: "대체" },
  { id: "X29", name: "occlusion: ACC-01→EYE-04", disposition: "대체" },
  { id: "X30", name: "occlusion: ACC-01→BROW-01", disposition: "대체" },
  { id: "X31", name: "occlusion: GROOM-01→PHIL-01", disposition: "대체" },
  { id: "X32", name: "occlusion: GROOM-01→JAW-05", disposition: "대체" },
];

const edgeById = new Map(EDGE_DEFS.map((e) => [e.edgeId, e]));

export function edgeDef(edgeId: string): EdgeDef | undefined {
  return edgeById.get(edgeId);
}

// 전 입력(gating_enum 포함)의 ID. GraphEdge.inputIds/inputStates 기록용이며
// edgeId 생성에는 edgeIdInputIds(gating 제외)를 쓴다.
export function edgeInputIds(def: EdgeDef): string[] {
  return def.inputs.map(inputIdOf);
}
