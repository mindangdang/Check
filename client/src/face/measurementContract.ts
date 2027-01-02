// L0 PR-1 — Canonical Contract (S0).
//
// 동결 설계의 타입 단일 출처다. 소비자별 중복 타입을 만들지 않는다.
// 근거 문서 (~/workspace/your_files/check-face-engine, FINAL DESIGN FREEZE
// 2027-01-02, OD-08 A):
// - 관측 층: FACIAL_MEASUREMENT_SPEC §1.2/§3.1/§4.4/§4.5/§5.3/§5.6/§6.3/§8.1
// - 관계 층: RELATIONSHIP_REASONER_SPEC §1.2 + FINAL_CLOSURE_W1_SCHEMA §2.2
// - 식별자 문법: FINAL_CLOSURE_W1_SCHEMA §1.6
// - EvidenceLevel 소유자는 AESTHETIC_KNOWLEDGE_SPEC §4.1이며 여기서는 코드
//   단일 출처로만 선언한다 (값 집합 E0–E3은 동결본 그대로).
//
// 이 모듈은 선언·타입만 소유한다. 측정 계산, Luna 호출, 저장, 표면, 점수
// 산식 연결은 이 PR 범위가 아니며 기존 서비스 경로에서 import하지 않는다.

import type {
  CaptureConditions,
  CaptureGateResult,
} from "../../../server/src/shared/capture";

export type { CaptureConditions, CaptureGateResult };

// ── 버전 상수 (FINAL_CLOSURE_W1_SCHEMA §6.1, MEASUREMENT §1.2) ──────────
export const MEASUREMENT_SCHEMA_VERSION = "facial-measurement-2.2.0" as const;
// 1.2.0: 비율 평균 mean의 ratio 선언 제거 (operand는 양측 참조).
// 1.1.0: P2 closure — (0,180) 개구간 인코딩(validRangeOpen) 추가.
// 선언값 자체는 동결 표 그대로이며 표현만 정확해졌다.
export const FEATURE_REGISTRY_VERSION = "facial-feature-registry-1.2.0";
export const EDGE_REGISTRY_VERSION = "facial-edge-registry-1.0.0";
// 원시량 레지스트리는 미선언이다. 선언 전까지 null로 기록한다 (예약 필드).
export const PRIMITIVE_REGISTRY_VERSION: string | null = null;

// ── 관측 층 enum (MEASUREMENT §3.1/§4.4/§8.1) ──────────────────────────
export type SegmentId =
  | "face_proportion" | "face_shape" | "forehead" | "brow" | "eye"
  | "periocular" | "nose" | "cheek" | "lip" | "philtrum" | "jaw" | "skin"
  | "hair" | "grooming_makeup" | "accessory" | "outfit";

// partial은 feature 수준 전용이다. component state에 쓰지 않는다 (§3.3).
export type ObservationState =
  | "measured" | "estimated" | "partial" | "occluded"
  | "not_visible" | "not_applicable" | "unreliable";

export type ComponentState = Exclude<ObservationState, "partial">;

export type Nature = "trait" | "condition_today" | "styling" | "context";
export type PathKind = "GEO" | "COL" | "TEX" | "CV" | "SEG" | "VLM" | "DERIVED";
export type ConfClass =
  | "GEO-H" | "GEO-M" | "COL" | "TEX" | "CV" | "SEG" | "VLM" | "DERIVED";
export type PoseClass = "P-W" | "P-H" | "P-B" | "P-C" | "P-S";
export type EvidenceLevel = "E0" | "E1" | "E2" | "E3";

// IPD는 단위가 아니다. ipd_proxy component의 값도 IED/FACE_W 단위다 (F01).
export type Unit =
  | "IED" | "FACE_W"
  | "IED_INV" | "FACE_W_INV"
  | "RATIO" | "FRACTION" | "PROBABILITY"
  | "DEG" | "LAB" | "LAB_DELTA" | "LAB_DE"
  | "NONE";

export type ComponentRole =
  | "primary" | "side_imgL" | "side_imgR" | "mean"
  | "submeasure" | "label" | "alternative";

export type FactorKind = "capture" | "occlusion" | "expression" | "lighting";

export type QualityFlag =
  | "pose_yaw" | "pose_pitch" | "pose_roll"
  | "high_face_occupancy" | "perspective_unverifiable" | "small_face"
  | "blur" | "side_lighting" | "overexposed" | "shadow"
  | "occluded_by_hair" | "occluded_by_glasses" | "occluded_by_beard"
  | "occluded_by_hat" | "clipped" | "expression_smile"
  | "expression_mouth_open" | "makeup_present" | "topology_unverified"
  | "proxy_only" | "gaze_dependent" | "reliability_uncalibrated";

// 결측 사유 닫힌 어휘 (MEASUREMENT §4.5). 생산자는 측정 조립·graph 생성
// 층이며 Luna/Reasoner가 새 코드를 만들지 않는다.
export type ReasonCode =
  | `hard_gate:${string}`
  | `normalization_failed:${string}`
  | "topology_unverified"
  | "path_not_used"
  | "capability_absent"
  | "segmentation_unavailable"
  | "roi_undefined"
  | "vlm_enum_not_activated"
  | "declaration_not_frozen"
  | "external_ref_only"
  | "scope_not_activated"
  | "label_not_full"
  | "zero_area"
  | "uncertainty_cross_covariance_unavailable"
  | "registry_mismatch";

// ── 식별자 (W1 §1.6) ────────────────────────────────────────────────────
export interface ComponentRef {
  featureId: string;
  componentKey: string;
}

export function observationId(ref: ComponentRef): string {
  return `${ref.featureId}.${ref.componentKey}`;
}

// ── 비율 operand (F16) ──────────────────────────────────────────────────
export type OperandQuantityKind =
  | "length" | "horizontal_span" | "vertical_span" | "area"
  | "count" | "pixel_count" | "fraction" | "dimensionless";
export type OperandUnit =
  | "IED" | "FACE_W" | "PX" | "IED2" | "FACE_W2" | "PX2" | "COUNT" | "NONE";

export interface RatioOperand {
  value: number;
  quantityKind: OperandQuantityKind;
  unit: OperandUnit;
  label: string;
}
export interface RatioOperands {
  numerator: RatioOperand;
  denominator: RatioOperand;
}

export interface RatioDeclaration {
  numerator: { quantityKind: OperandQuantityKind; unit: OperandUnit; label: string };
  denominator: { quantityKind: OperandQuantityKind; unit: OperandUnit; label: string };
  // FRACTION은 부분/전체에만 쓴다. EYE-06 gaze_offset은 동결 레지스트리가
  // FRACTION으로 선언한 방향 비율이라 partWhole=false인 유일한 예외다.
  partWhole: boolean;
}

// ── 신뢰도 등급 파생 (MEASUREMENT §5.6, UNCALIBRATED 운영값) ────────────
export type ReliabilityTier = "high" | "medium" | "low" | "unusable";

export function reliabilityTierOf(
  state: ComponentState,
  reliabilityIndex: number,
): ReliabilityTier {
  if (state !== "measured" && state !== "estimated") return "unusable";
  if (reliabilityIndex >= 0.7) return "high";
  if (reliabilityIndex >= 0.5) return "medium";
  return "low";
}

// ── 불확실성 (MEASUREMENT §5.3, F15) ────────────────────────────────────
// 보정 전 전 component uncertainty=null, crossCovariances=[]가 정상 상태다.
export type UncertaintyMethod =
  | "analytic_covariance" | "bootstrap_calibrated" | "repeat_measurement";

export interface ScalarUncertainty {
  kind: "scalar";
  sigma: number;
  unit: Unit;
  interval95: [number, number] | null;
  method: UncertaintyMethod;
  calibrationId: string;
  covarianceGroupId: string;
}

export interface VectorUncertainty {
  kind: "vector";
  sigmaByElement: (number | null)[];
  // null은 "공분산 0"이 아니라 "모름"이다. 원소 결합 파생 uncertainty 금지.
  covariance: number[][] | null;
  interval95ByElement: ([number, number] | null)[] | null;
  unit: Unit;
  method: UncertaintyMethod;
  calibrationId: string;
  covarianceGroupId: string;
}

export interface CrossCovarianceBlock {
  calibrationId: string;
  covarianceGroupId: string;
  inputs: { featureId: string; componentKey: string; elementIndex: number | null }[];
  covariance: number[][];
}

// ── 정규화 (MEASUREMENT §2.1.2, F12) ────────────────────────────────────
export interface NormalizationResult {
  status: "ok" | "failed";
  iedPx: number | null;
  faceWInIed: number | null;
  failureReason:
    | "insufficient_landmarks" | "eye_landmarks_missing"
    | "eye_landmarks_non_finite" | "ied_not_positive" | null;
}

// ── VLM enum 입력 (MEASUREMENT §6.3) ────────────────────────────────────
// B군 투입 게이트(OD-14 검수·토큰 실측·정확도 평가) 전에는 채우지 않는다.
export interface VlmEnumObservation {
  featureId: string;
  componentKey: string;
  label: string;
  selfReportedConfidence: "high" | "medium" | "low";
}

// ── 선언 (MEASUREMENT §8.1 + W1 §2.1 델타) ──────────────────────────────
// 닫힌 목록이다. 목록에 없는 파생은 문서 개정 + registryVersion 인상으로만
// 추가한다. mean은 aggregation 전용이라 제외한다.
export type DerivationFormulaId =
  | "ratio_of_components" | "share_vector" | "complement_fraction"
  | "delta_lab_vector" | "delta_e76" | "delta_l" | "difference"
  | "log_ratio" | "profile_summary";

export type ActivationStatus = "IMPLEMENTABLE" | "CONDITIONAL" | "BLOCKED";

export interface ComponentDef {
  key: string;
  role: ComponentRole;
  valueKind: "scalar" | "vector" | "label";
  unit: Unit;
  vectorLabels?: string[];
  dualNormalization:
    | "IED_AND_FACE_W" | "IED_INV_AND_FACE_W_INV"
    | "SELF_REFERENCE" | "NOT_APPLICABLE";
  // validRange 인코딩 (FEATURE_REGISTRY §0.2 + PR #43 감사 P1-2 + P2 F01):
  // - (0,∞) 유한·양수는 null + positiveOnly=true로 표현한다 (상한 임의
  //   설정 금지). 벡터는 원소마다 적용한다 (SHAPE-01.width_profile).
  // - [0,∞) 유한은 [0, Number.POSITIVE_INFINITY], (-∞,0] 유한은
  //   [Number.NEGATIVE_INFINITY, 0], 0 고정은 [0, 0]이다. 무한 경계는
  //   부호 경계 표시일 뿐이며 값 자체는 항상 유한해야 한다. 벡터는
  //   원소마다 적용한다 (SHAPE-04.curvature_profile 각 원소 [0,∞)).
  // - 유한 경계의 개구간은 validRangeOpen으로 구분한다. 동결 표의
  //   (0,180)은 validRange [0, 180] + validRangeOpen {lower, upper 모두
  //   true}이며 끝값 0·180은 범위 위반이다. validRangeOpen이 없으면
  //   양쪽 폐구간이다. 개구간 표시는 유한 경계에만 붙인다 (무한 경계와
  //   positiveOnly는 이미 개구간 의미가 인코딩돼 있다).
  // - 그 외 유한 구간은 [lo, hi] 그대로다.
  validRange: [number, number] | null;
  validRangeOpen?: { lower: boolean; upper: boolean };
  positiveOnly?: boolean;
  enumValues: string[] | null;
  thresholdStatus: "CALIBRATED" | "UNCALIBRATED" | "NOT_APPLICABLE";
  required: boolean;
  allowedPaths: PathKind[];
  confClassByPath: Partial<Record<PathKind, ConfClass>>;
  // 전 component 필수 명시. 기본값 상속 금지 (INC-19).
  capClass: "standard" | "local_patch" | "vlm_auxiliary";
  pathFallback?: { path: PathKind; on: ("input_absent" | "segmentation_unavailable")[] }[];
  requiresQ: boolean;
  poseClass: PoseClass;
  poseLimitOverride?: { yawDeg?: number; pitchDeg?: number; reason: string };
  // (roll, yaw, pitch, smallFace, largeFace, blur). capture factor가 있을
  // 때만 non-null. largeFace는 점유율 기반 원근 위험 휴리스틱이며 거리
  // 변수가 아니다. 신규 튜플·수치 변경은 OD-23 경계다.
  sensitivity: [number, number, number, number, number, number] | null;
  // q 좌표로 확정 선언된 ROI만 담는다. 텍스트로만 선언된 ROI는
  // roiDeclaration 원문을 보존하고 좌표를 발명하지 않는다 (PR-2 실현 대상).
  rois: {
    role: "target" | "reference";
    side?: "imgL" | "imgR" | "center";
    center: [number, number];
    radius: number;
  }[];
  occludedBy: { featureId: string; componentKey: string; labels: string[] }[];
  factorSet: FactorKind[];
  factorInputs: Partial<Record<FactorKind, string[]>>;
  reliabilityCalibration: {
    status: "UNCALIBRATED" | "CALIBRATED";
    calibrationId: string | null;
  };
  alternativeGroup?: string;
  alternativePriority?: number;
  ratio?: RatioDeclaration;
  // 원소마다 operand 종류가 다른 vector 비율(EYE-06) 전용 가산 필드.
  ratioByElement?: RatioDeclaration[];
  aggregation?: {
    method: "mean_of_sides" | "circular_mean_of_sides";
    sourceKeys: [string, string];
    signNormalization: "mirror_q_canonical" | "none";
    // 벡터 mean의 원소별 집계 방식 (vectorLabels와 같은 순서·길이).
    // BROW-05.head_offset_mean은 |dx| 평균 + dy 산술평균이라
    // ["abs_mean", "mean"]으로 명시한다. 생략 시 전 원소 산술평균이다.
    elementAggregation?: ("mean" | "abs_mean")[];
  };
  derivation?: {
    formulaId: DerivationFormulaId;
    inputs: ComponentRef[];
    // 입력이 component가 아니라 landmark span인 파생 (비율/share 22개).
    // inputs=[]만으로는 "입력 없음"으로 읽히므로 landmark 입력임을
    // 명시한다. landmarkIndices는 동결 표 계산식에 등장하는 인덱스이며
    // declaration은 그 계산식 원문이다 (trichion처럼 index UNKNOWN인
    // 입력은 declaration에 UNKNOWN으로 남고 인덱스를 발명하지 않는다).
    landmarkInputs?: {
      kind: "landmark_span";
      landmarkIndices: number[];
      declaration: string;
    }[];
  };
  internalOnly?: boolean;
  stateLabelMap?: Record<
    string,
    Exclude<ObservationState, "partial" | "measured" | "estimated">
  >;
  angleClass?: "directed_ray" | "undirected_axis";
  angleReference?: { from: string; to: string };
  sideScope?: "single" | "both_impression";
  direction?: { from: string; to: string; frame: "q"; mirrorBehavior: string };
  reference?: string;
  // externalRef 전용 component는 선언 참조이며 관측값 슬롯이 아니다.
  // 관측에서는 항상 not_visible + external_ref_only, 값 복사 금지.
  externalRef?: ComponentRef;
  landmarkIndices?: number[];
  // 동결 레지스트리 표 셀 원문 보존 (선언 출처 추적용, 런타임 판정 입력 아님).
  formulaDeclaration: string;
  roiDeclaration: string;
  occlusionDeclaration: string;
  missingDeclaration: string;
}

export interface FeatureDef {
  featureId: string;
  segment: SegmentId;
  primaryComponentKey: string;
  components: ComponentDef[];
  nature: Nature;
  mutable: boolean;
  internalOnly: boolean;
  activation: {
    status: ActivationStatus;
    // IMPLEMENTABLE 내부 구분: A33 즉시 활성 / B34 VLM 게이트 / C1 경계 게이트.
    group?: "A" | "B" | "C";
    conditions: string[];
  };
  evidenceCeiling: { level: EvidenceLevel; refs: string[] };
  limitations: string[];
  reuseDeclaration: string;
}

// ── 관측 (MEASUREMENT §3.1) ─────────────────────────────────────────────
export interface ComponentObservationBase {
  key: string;
  state: ComponentState;
  actualPath: PathKind | null;
  confClass: ConfClass | null;
  value: number | null;
  vector: (number | null)[] | null;
  label: string | null;
  unit: Unit;
  valueIed: number | null;
  valueFaceW: number | null;
  vectorIed: (number | null)[] | null;
  vectorFaceW: (number | null)[] | null;
  numerator: RatioOperand | null;
  denominator: RatioOperand | null;
  ratioOperandsByElement: (RatioOperands | null)[] | null;
  reliabilityIndex: number;
  reliabilityTier: ReliabilityTier;
  uncertainty: ScalarUncertainty | VectorUncertainty | null;
  // 품질 경고 (§4.4). valued/missing 모두 실제 품질 저하 정보를 보존한다.
  // reliabilityCalibration=UNCALIBRATED인 동안 reliability_uncalibrated
  // 필수, CALIBRATED면 금지다 (§5.2.2, FEATURE_REGISTRY §0.1).
  qualityFlags: QualityFlag[];
  // 결측 사유 (§4.5). 결측이면 비어 있지 않다 (§3.1). valued 관측에는
  // 값 state를 유지하는 코드(scope_not_activated 병기,
  // uncertainty_cross_covariance_unavailable)만 허용되며, 결측 전용
  // 코드는 공급 경계에서 거부한다. 결측 관측의 코드는 §4.5 표의 state와
  // 일치해야 한다 (scope_not_activated는 병기라 전 결측 state 허용).
  reasons: ReasonCode[];
}

export type ComponentObservation =
  | (ComponentObservationBase & { state: "measured" | "estimated" })
  | (ComponentObservationBase & {
      state: "occluded" | "not_visible" | "not_applicable" | "unreliable";
      value: null; vector: null; label: null;
      actualPath: null; confClass: null;
      valueIed: null; valueFaceW: null;
      vectorIed: null; vectorFaceW: null;
      numerator: null; denominator: null; ratioOperandsByElement: null;
      reliabilityIndex: 0; reliabilityTier: "unusable"; uncertainty: null;
    });

export interface FeatureObservation {
  featureId: string;
  segment: SegmentId;
  state: ObservationState;
  nature: Nature;
  mutable: boolean;
  internalOnly: boolean;
  primaryComponentKey: string;
  components: ComponentObservation[];
  // primary slot 선택 component 값의 복사(편의용). 소비자 판정에 쓰지 않는다.
  reliabilityIndex: number;
  evidenceCeiling: { level: EvidenceLevel; refs: string[] };
  limitations: string[];
}

// ── 관계 층 (REASONER §1.2 + W1 §2.2) ───────────────────────────────────
export type GraphRelationKind =
  | "scalar_log_ratio" | "scalar_difference" | "share_vector_difference"
  | "point_offset" | "angle_alignment" | "curve_comparison"
  | "color_difference" | "region_fraction_difference" | "area_log_ratio"
  | "coverage_fraction" | "width_profile_difference"
  | "enum_cooccurrence" | "enum_ordinal_difference" | "categorical_overlap";

export type EdgeInput =
  | { kind: "component"; ref: ComponentRef; role: "primary" | "gating_enum" }
  // 원시량은 미선언이다. 참조 형식만 예약하고 값·reliability를 만들지 않는다.
  | { kind: "primitive"; primitiveId: string }
  | { kind: "derived_scalar"; derivedId: string }
  // categorical_overlap 전용. 연속값 관계의 endpoint 금지, 노드가 아니다.
  | { kind: "segment_target"; segment: SegmentId };

export interface EdgeDef {
  edgeId: string;
  relationKind: GraphRelationKind;
  inputs: EdgeInput[];
  directed: boolean;
  formulaId: string;
  coordinateSystem: "q" | "q_mirrored" | "shape_normalized" | "image_frame" | "lab";
  alignmentId?: "q_pose" | "shape_orientation_preserving" | "shape_orientation_invariant";
  angleClass?: "directed_ray" | "undirected_axis";
  inputRequirements: {
    allowedStates: ("measured" | "estimated")[];
    denominatorPositive?: boolean;
    sameOperandKindAndUnit?: boolean;
    requiresQ: boolean;
  };
  // 1 미만은 OD-23 결정 없이는 선언 불가.
  edgeFactor: 1 | { value: number; reason: string; ownerDecisionRef: string };
  evidenceCeiling: EvidenceLevel;
  principleLinks: Array<{ principleId: string; role: "supporting" | "applicability" }>;
  independentEvidence: boolean;
  derivedFromFeatureIds: string[];
  activation: { status: ActivationStatus; conditions: string[] };
  inputConditions: string[];
}

export interface GraphNode {
  nodeId: string;
  nodeKind: "component" | "primitive" | "derived_scalar";
  segment: SegmentId | null;
}

export interface EdgeProvenance {
  formulaId: string;
  coordinateSystem: EdgeDef["coordinateSystem"];
  inputIds: string[];
  omittedOptionalInputIds: string[];
  alignmentId: EdgeDef["alignmentId"] | null;
}

// 곡선 부분지표 payload (REASONER §1.4). 원시량 미선언 동안 값 생성 금지.
export interface CurveComparisonPayload {
  shapeDistanceRms: number;
  shapeDistanceMax: number;
  tangentRmsDeg: number;
  tangentMeanSignedDeg: number;
  curvatureRms: number;
  curvatureSignAgreement: number;
  curvatureExcludedFraction: number;
  curvaturePeakPositionDifference: number;
  arcLengthLogRatio: number;
}

export interface GraphEdgeBase {
  edgeId: string;
  relationKind: GraphRelationKind;
  inputIds: string[];
  state: ComponentState;
  inputStates: Record<string, ObservationState>;
  reliabilityIndex: number;
  reliabilityTier: ReliabilityTier;
  internalOnly: boolean;
  uncertainty: ScalarUncertainty | VectorUncertainty | null;
  evidenceCeiling: EvidenceLevel;
  independentEvidence: boolean;
  derivedFromFeatureIds: string[];
  provenance: EdgeProvenance;
  reasons: ReasonCode[];
}

export type GraphEdge = GraphEdgeBase & (
  | { relationKind: "scalar_log_ratio"; payload: { logRatio: number } | null }
  | { relationKind: "scalar_difference"; payload: { difference: number; unit: string } | null }
  | { relationKind: "share_vector_difference"; payload: { componentIds: string[]; differences: number[] } | null }
  | { relationKind: "point_offset"; payload: { dx: number; dy: number; distance: number } | null }
  | { relationKind: "angle_alignment"; payload: { signedDifferenceDeg: number; absoluteDifferenceDeg: number; angleClass: "directed_ray" | "undirected_axis" } | null }
  | { relationKind: "curve_comparison"; payload: CurveComparisonPayload | null }
  | { relationKind: "color_difference"; payload: { deltaE76: number; deltaL: number; deltaA: number; deltaB: number } | null }
  | { relationKind: "region_fraction_difference"; payload: { difference: number } | null }
  | { relationKind: "area_log_ratio"; payload: { logRatio: number } | null }
  | { relationKind: "coverage_fraction"; payload: { coveredFraction: number } | null }
  | { relationKind: "width_profile_difference"; payload: { levelIds: string[]; differencesIed: number[]; rmsDifferenceIed: number; maxAbsDifferenceIed: number } | null }
  | { relationKind: "enum_cooccurrence"; payload: { labels: Record<string, string> } | null }
  | { relationKind: "enum_ordinal_difference"; payload: { stepDifference: number } | null }
  | { relationKind: "categorical_overlap"; payload: { category: string } | null }
);

export interface FacialFeatureGraph {
  edgeRegistryVersion: string;
  primitiveRegistryVersion: string | null;
  nodes: GraphNode[];
  // 등록 edge 29개 전수, edgeId 정렬. 비등록 X01–X32 제외.
  edges: GraphEdge[];
}

// ── 출력 (MEASUREMENT §1.2) ─────────────────────────────────────────────
export interface MeasurementOutput {
  schemaVersion: typeof MEASUREMENT_SCHEMA_VERSION;
  registryVersion: string;
  edgeRegistryVersion: string;
  primitiveRegistryVersion: string | null;
  conditions: CaptureConditions;
  gate: CaptureGateResult;
  normalization: NormalizationResult;
  covarianceGroupId: string;
  crossCovariances: CrossCovarianceBlock[];
  // feature 101개 전수(선언 순서). hard gate/IED 실패 시에도 빈 배열 금지.
  observations: FeatureObservation[];
  graph: FacialFeatureGraph;
}
