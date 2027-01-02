// L0 PR-1 계약 테스트: 선언 전수·참조 무결성·명시적 결측 출력.
// 측정 정확도·실기기·Luna 품질 검증이 아니다 (NOT_VERIFIED).
import { describe, expect, test } from "bun:test";
import {
  MEASUREMENT_SCHEMA_VERSION,
  PRIMITIVE_REGISTRY_VERSION,
  reliabilityTierOf,
  type CaptureConditions,
  type CaptureGateResult,
  type ComponentObservation,
} from "../client/src/face/measurementContract";
import { FEATURE_DEFS, featureDef, mayProduceValue } from "../client/src/face/registry";
import { EDGE_DEFS, EXCLUDED_RELATIONS } from "../client/src/face/edgeRegistry";
import {
  assembleMeasurementOutput,
  deriveFeatureState,
  validateRegistryIntegrity,
} from "../client/src/face/measurementOutput";

const conditions: CaptureConditions = {
  faceCount: 1, rollDeg: 0, yawDeg: 0, pitchDeg: 0,
  faceWidthRatio: 0.55, faceWidthPx: 400, clipped: false,
  meanFaceL: 55, overFrac: 0.05, shadowDiff: 2, blurRatio: 0.02,
  occlusion: 0.05, earMean: 0.25, mouthOpen: 0.1, hasColorRoi: true,
};
const gateOk: CaptureGateResult = {
  captureAllowed: true, hardReasons: [], inPreferredZone: true,
  measurementReliability: 0.9,
};
const normalizationOk = {
  status: "ok" as const, iedPx: 120, faceWInIed: 2.4, failureReason: null,
};

function assemble(overrides: Partial<Parameters<typeof assembleMeasurementOutput>[0]> = {}) {
  return assembleMeasurementOutput({
    conditions, gate: gateOk, normalization: normalizationOk,
    covarianceGroupId: "test-group", ...overrides,
  });
}

describe("L0 registry declaration", () => {
  test("feature 101 / component 202 / edge 29 전수", () => {
    expect(FEATURE_DEFS.length).toBe(101);
    expect(FEATURE_DEFS.reduce((n, f) => n + f.components.length, 0)).toBe(202);
    expect(EDGE_DEFS.length).toBe(29);
    expect(EXCLUDED_RELATIONS.length).toBe(32);
  });

  test("활성화 분포 A33/B34/C1/CONDITIONAL30/BLOCKED3, edge 3/15/11", () => {
    const count = (pred: (f: (typeof FEATURE_DEFS)[number]) => boolean) =>
      FEATURE_DEFS.filter(pred).length;
    expect(count((f) => f.activation.group === "A")).toBe(33);
    expect(count((f) => f.activation.group === "B")).toBe(34);
    expect(count((f) => f.activation.group === "C")).toBe(1);
    expect(count((f) => f.activation.status === "CONDITIONAL")).toBe(30);
    expect(count((f) => f.activation.status === "BLOCKED")).toBe(3);
    expect(EDGE_DEFS.filter((e) => e.activation.status === "IMPLEMENTABLE").length).toBe(3);
    expect(EDGE_DEFS.filter((e) => e.activation.status === "CONDITIONAL").length).toBe(15);
    expect(EDGE_DEFS.filter((e) => e.activation.status === "BLOCKED").length).toBe(11);
  });

  test("internalOnly 8개 고정", () => {
    const ids = FEATURE_DEFS.filter((f) => f.internalOnly).map((f) => f.featureId).sort();
    expect(ids).toEqual([
      "BROW-06", "PHIL-01", "PHIL-02", "PHIL-03",
      "PROP-03", "PROP-04", "PROP-05", "PROP-07",
    ]);
  });

  test("선언 무결성 위반 없음", () => {
    expect(validateRegistryIntegrity()).toEqual([]);
  });

  test("단위 문자열 IPD 금지 (ipd_proxy key 예외)", () => {
    for (const feature of FEATURE_DEFS) {
      for (const def of feature.components) {
        expect(def.unit).not.toBe("IPD" as never);
        if (def.ratio) {
          expect(def.ratio.numerator.unit).not.toBe("IPD" as never);
          expect(def.ratio.denominator.unit).not.toBe("IPD" as never);
        }
      }
    }
  });

  test("B군 label은 enumValues/stateLabelMap 분리, capClass 전수 명시", () => {
    for (const feature of FEATURE_DEFS) {
      for (const def of feature.components) {
        expect(["standard", "local_patch", "vlm_auxiliary"]).toContain(def.capClass);
        if (def.valueKind === "label") {
          expect(def.enumValues!.length).toBeGreaterThan(0);
          expect(def.enumValues).not.toContain("unknown");
          expect(def.sideScope).toBe("both_impression");
        }
      }
    }
    const vlmAuxiliary = FEATURE_DEFS.flatMap((f) => f.components)
      .filter((c) => c.capClass === "vlm_auxiliary").length;
    expect(vlmAuxiliary).toBe(6);
  });

  test("비등록 X01–X32 동결 표 전수 고정, 해당 edge 없음", () => {
    // 이름·구분까지 동결 표 원문으로 고정한다. 목록이 축약되거나
    // 제외 관계가 edge로 등록되면 이 테스트가 실제로 실패한다.
    expect(EXCLUDED_RELATIONS.map((x) => [x.id, x.name, x.disposition])).toEqual([
      ["X01", "relative_size: NOSE-03(파생)", "중복"],
      ["X02", "relative_size: JAW-01(파생)", "중복"],
      ["X03", "relative_size: PROP-02 내부 쌍", "입력 부재"],
      ["X04", "relative_position: BROW-05", "중복"],
      ["X05", "relative_position: PROP-06 쌍", "입력 부재"],
      ["X06", "shape_similarity: BROW-02↔SHAPE-04(턱 구간)", "비호환·대체"],
      ["X07", "shape_similarity: EYE-02↔LIP-04 곡선", "비호환"],
      ["X08", "shape_contrast: BROW-02↔JAW-02", "비호환"],
      ["X09", "shape_contrast: SHAPE-04 상단↔하단 구간", "입력 부재"],
      ["X10", "color_contrast: BROW-07", "중복"],
      ["X11", "color_contrast: GROOM-03", "중복·입력 부재"],
      ["X12", "color_contrast: PERI-02", "중복"],
      ["X13", "visual_density: BROW-01 두께↔SKIN-05", "비호환"],
      ["X14", "visual_density: GROOM-01↔JAW-05 (REL-12 후보)", "비호환"],
      ["X15", "framing: HAIR-08→face_shape", "비호환·대체"],
      ["X16", "silhouette_interaction: HAIR-03↔SHAPE-01", "비호환·대체"],
      ["X17", "silhouette_interaction: OUTFIT-04(enum)↔JAW-01", "비호환"],
      ["X18", "silhouette_interaction: HAIR-02↔PROP-03", "비호환·대체"],
      ["X19", "REL-10 광택 총량 (FORE-05+NOSE-06+CHEEK-04+SKIN-06)", "입력 부재"],
      ["X20", "REL-11 눈밑×프레임 (PERI-01×ACC-02)", "비호환"],
      ["X21", "REL-13 블러셔×광대 (GROOM-03×CHEEK-01/04)", "비호환·입력 부재"],
      ["X22", "share_vector_difference: PHIL-03↔PROP-05", "비호환"],
      ["X23", "enum_ordinal_difference: ACC-03 두께", "입력 부재"],
      ["X24", "framing: HAIR-04→forehead", "대체"],
      ["X25", "framing: ACC-01→eye", "대체"],
      ["X26", "occlusion: HAIR-04→FORE-01", "대체"],
      ["X27", "occlusion: ACC-06→FORE-01", "대체"],
      ["X28", "occlusion: ACC-06→HAIR-02", "대체"],
      ["X29", "occlusion: ACC-01→EYE-04", "대체"],
      ["X30", "occlusion: ACC-01→BROW-01", "대체"],
      ["X31", "occlusion: GROOM-01→PHIL-01", "대체"],
      ["X32", "occlusion: GROOM-01→JAW-05", "대체"],
    ]);
    const excludedKinds = new Set(
      EXCLUDED_RELATIONS.map((x) => x.name.split(":")[0]!.trim()),
    );
    for (const def of EDGE_DEFS) {
      expect(excludedKinds.has(def.relationKind)).toBe(false);
      expect(def.edgeFactor).toBe(1);
    }
  });

  test("reliabilityTier 경계 0.70 포함 high", () => {
    expect(reliabilityTierOf("measured", 0.7)).toBe("high");
    expect(reliabilityTierOf("measured", 0.5)).toBe("medium");
    expect(reliabilityTierOf("estimated", 0.49)).toBe("low");
    expect(reliabilityTierOf("not_visible", 0.9)).toBe("unusable");
  });
});

describe("canonical missing output", () => {
  test("정상 초기화에서도 101/29 전수, 전 값 null·reliability 0", () => {
    const out = assemble();
    expect(out.schemaVersion).toBe(MEASUREMENT_SCHEMA_VERSION);
    expect(out.primitiveRegistryVersion).toBe(PRIMITIVE_REGISTRY_VERSION);
    expect(out.observations.length).toBe(101);
    expect(out.graph.edges.length).toBe(29);
    expect(out.crossCovariances).toEqual([]);
    for (const feature of out.observations) {
      expect(feature.reliabilityIndex).toBe(0);
      for (const component of feature.components) {
        expect(component.value).toBeNull();
        expect(component.vector).toBeNull();
        expect(component.label).toBeNull();
        expect(component.reliabilityIndex).toBe(0);
        expect(component.uncertainty).toBeNull();
        expect(component.reasons.length).toBeGreaterThan(0);
      }
    }
    for (const edge of out.graph.edges) {
      expect(edge.payload).toBeNull();
      expect(edge.reliabilityIndex).toBe(0);
      expect(edge.uncertainty).toBeNull();
    }
    const edgeIds = out.graph.edges.map((e) => e.edgeId);
    expect(edgeIds).toEqual([...edgeIds].sort());
  });

  test("게이트별 결측 사유: B군/C군/BLOCKED/externalRef/SHAPE-05", () => {
    const out = assemble();
    const byId = new Map(out.observations.map((f) => [f.featureId, f]));
    expect(byId.get("HAIR-04")!.components[0]!.reasons).toContain("vlm_enum_not_activated");
    expect(byId.get("SHAPE-04")!.components[0]!.reasons).toContain("declaration_not_frozen");
    expect(byId.get("PROP-01")!.state).toBe("not_visible");
    expect(byId.get("SHAPE-05")!.state).toBe("not_applicable");
    const eye05 = byId.get("EYE-05")!;
    const ref = eye05.components.find((c) => c.key === "canthal_tilt_ref")!;
    expect(ref.state).toBe("not_visible");
    expect(ref.reasons).toContain("external_ref_only");
    // E25–E29는 B군 활성화 전 명시적 결측, not_applicable 단정 금지
    const enumEdges = out.graph.edges.filter(
      (e) => e.relationKind === "enum_cooccurrence" || e.relationKind === "categorical_overlap",
    );
    expect(enumEdges.length).toBe(5);
    for (const edge of enumEdges) {
      expect(edge.state).toBe("not_visible");
      expect(edge.reasons).toContain("scope_not_activated");
      expect(edge.payload).toBeNull();
    }
    // internalOnly edge 파생: E03(BROW-06 입력)
    const e03 = out.graph.edges.find((e) => e.edgeId.includes("BROW-06"))!;
    expect(e03.internalOnly).toBe(true);
  });

  test("hard gate 실패에서도 101/29 유지, unreliable + hard_gate 사유", () => {
    const out = assemble({
      gate: {
        captureAllowed: false,
        hardReasons: [{ code: "blur_severe", message: "blur" }],
        inPreferredZone: false, measurementReliability: 0,
      },
    });
    expect(out.observations.length).toBe(101);
    expect(out.graph.edges.length).toBe(29);
    const prop02 = out.observations.find((f) => f.featureId === "PROP-02")!;
    expect(prop02.state).toBe("unreliable");
    expect(prop02.components[0]!.reasons).toContain("hard_gate:blur_severe");
    // externalRef/SHAPE-05 고정 상태는 게이트와 무관하게 유지
    expect(out.observations.find((f) => f.featureId === "SHAPE-05")!.state)
      .toBe("not_applicable");
  });

  test("IED 정규화 실패: requiresQ만 unreliable, VLM enum은 게이트 사유 유지", () => {
    const out = assemble({
      normalization: {
        status: "failed", iedPx: null, faceWInIed: null,
        failureReason: "eye_landmarks_missing",
      },
    });
    expect(out.observations.length).toBe(101);
    const prop02 = out.observations.find((f) => f.featureId === "PROP-02")!;
    expect(prop02.components[0]!.reasons)
      .toContain("normalization_failed:eye_landmarks_missing");
    const hair04 = out.observations.find((f) => f.featureId === "HAIR-04")!;
    expect(hair04.components[0]!.reasons).toContain("vlm_enum_not_activated");
  });
});

describe("supplied observation boundary (PR-2/PR-4 handoff)", () => {
  function measuredA(): ComponentObservation {
    const def = featureDef("NOSE-02")!.components.find((c) => c.key === "width")!;
    return {
      key: "width", state: "measured",
      actualPath: def.allowedPaths[0]!,
      confClass: def.confClassByPath[def.allowedPaths[0]!]!,
      value: 0.42, vector: null, label: null, unit: def.unit,
      valueIed: 0.42, valueFaceW: 0.175, vectorIed: null, vectorFaceW: null,
      numerator: null, denominator: null, ratioOperandsByElement: null,
      reliabilityIndex: 0.8, reliabilityTier: "high", uncertainty: null,
      qualityFlags: ["reliability_uncalibrated"], reasons: [],
    };
  }

  test("A군 공급 관측은 조립되고 나머지는 결측 유지", () => {
    const out = assemble({
      componentObservations: new Map([["NOSE-02.width", measuredA()]]),
    });
    const nose02 = out.observations.find((f) => f.featureId === "NOSE-02")!;
    expect(nose02.components.find((c) => c.key === "width")!.value).toBe(0.42);
    expect(out.observations.length).toBe(101);
  });

  test("B군 값 공급은 게이트 우회로 거부", () => {
    const def = featureDef("HAIR-04")!.components[0]!;
    const obs: ComponentObservation = {
      key: def.key, state: "measured", actualPath: "VLM", confClass: "VLM",
      value: null, vector: null, label: "full", unit: def.unit,
      valueIed: null, valueFaceW: null, vectorIed: null, vectorFaceW: null,
      numerator: null, denominator: null, ratioOperandsByElement: null,
      reliabilityIndex: 0.7, reliabilityTier: "high", uncertainty: null,
      qualityFlags: ["reliability_uncalibrated"], reasons: [],
    };
    expect(() => assemble({
      componentObservations: new Map([["HAIR-04.bangs_form", obs]]),
    })).toThrow("gated/inactive");
  });

  test("unknown component 공급 거부, mayProduceValue는 A군만", () => {
    expect(() => assemble({
      componentObservations: new Map([["NOSE-02.nope", measuredA()]]),
    })).toThrow("unknown component");
    expect(FEATURE_DEFS.filter(mayProduceValue).length).toBe(33);
  });

  test("feature state 유도: required 결측 + 값 보유 slot = partial", () => {
    const def = featureDef("PROP-02")!;
    const out = assemble();
    const components = out.observations
      .find((f) => f.featureId === "PROP-02")!.components
      .map((c) => ({ ...c }));
    const first = components[0]!;
    const valued: ComponentObservation = {
      ...first, state: "measured", actualPath: "GEO", confClass: "GEO-H",
      value: 0.5, valueIed: 0.5, reliabilityIndex: 0.8,
      reliabilityTier: "high", reasons: [],
    };
    components[0] = valued;
    expect(deriveFeatureState(def, components)).toBe("partial");
  });
});

describe("PR #43 audit fixes: declaration transcription", () => {
  test("edgeId 29개 동결 표 전수 고정 (gating_enum 제외)", () => {
    expect(EDGE_DEFS.map((e) => e.edgeId)).toEqual([
      "scalar_log_ratio:LIP-01.width+NOSE-02.width",
      "scalar_log_ratio:HAIR-02.crown_volume+face_length_glabella",
      "scalar_difference:BROW-06.brow_eye_distance_imgL+BROW-06.brow_eye_distance_imgR",
      "scalar_difference:FORE-04.exposure_fraction+HAIR-04.coverage_fraction",
      "angle_alignment:BROW-04.tail_angle_imgL+EYE-02.canthal_tilt_imgL",
      "angle_alignment:BROW-04.tail_angle_imgR+EYE-02.canthal_tilt_imgR",
      "angle_alignment:LIP-04.corner_angle_imgL+EYE-02.canthal_tilt_imgL",
      "angle_alignment:LIP-04.corner_angle_imgR+EYE-02.canthal_tilt_imgR",
      "curve_comparison:brow_upper_curve_imgL+jaw_side_curve_imgL",
      "curve_comparison:brow_upper_curve_imgR+jaw_side_curve_imgR",
      "curve_comparison:eye_upper_lid_curve_imgL+lip_upper_half_curve_imgL",
      "curve_comparison:eye_upper_lid_curve_imgR+lip_upper_half_curve_imgR",
      "color_difference:LIP-05.lab+OUTFIT-03.lab",
      "color_difference:HAIR-06.lab+OUTFIT-03.lab",
      "color_difference:LIP-05.lab+HAIR-06.lab",
      "area_log_ratio:hair_region+face_oval_region",
      "coverage_fraction:hair_region+forehead_region",
      "coverage_fraction:hat_region+forehead_region",
      "coverage_fraction:hat_region+hair_region",
      "coverage_fraction:glasses_region+eye_region",
      "coverage_fraction:glasses_region+brow_region",
      "coverage_fraction:beard_region+philtrum_region",
      "coverage_fraction:beard_region+jaw_region",
      "width_profile_difference:hair_silhouette_profile+SHAPE-01.width_profile",
      "enum_cooccurrence:ACC-03.frame_form+EYE-05.corner_impression",
      "enum_cooccurrence:OUTFIT-01.neckline_form+OUTFIT-04.shoulder_impression",
      "enum_cooccurrence:HAIR-04.bangs_form+FORE-03.hairline_shape",
      "categorical_overlap:ACC-02.frame_brow_offset_impression+segment:brow",
      "categorical_overlap:HAIR-04.bangs_form+segment:forehead",
    ]);
    // gating 입력 선언·inputStates 기록은 유지된다.
    const e18 = EDGE_DEFS.find((e) => e.edgeId === "coverage_fraction:hat_region+forehead_region")!;
    expect(e18.inputs).toContainEqual({
      kind: "component",
      ref: { featureId: "ACC-06", componentKey: "hat_form" },
      role: "gating_enum",
    });
    const out = assemble();
    const edge = out.graph.edges.find((e) => e.edgeId === e18.edgeId)!;
    expect(edge.inputIds).toContain("ACC-06.hat_form");
    expect(edge.inputStates["ACC-06.hat_form"]).toBeDefined();
  });

  test("validRange 반무한·0고정 23개 전수, (0,∞) positiveOnly 48개 전수", () => {
    const semiInfinite: string[] = [];
    const positiveOnly: string[] = [];
    for (const feature of FEATURE_DEFS) {
      for (const def of feature.components) {
        const id = `${feature.featureId}.${def.key}`;
        if (def.validRange && (def.validRange.includes(Infinity)
          || def.validRange.includes(-Infinity)
          || (def.validRange[0] === 0 && def.validRange[1] === 0))) {
          semiInfinite.push(id);
        }
        if (def.positiveOnly) positiveOnly.push(id);
      }
    }
    expect(semiInfinite).toEqual([
      "PROP-06.eye_center_y", "PROP-07.reflection_residual",
      "SHAPE-04.curvature_profile", "BROW-02.curvature_imgL",
      "BROW-02.curvature_imgR", "BROW-02.curvature_mean",
      "BROW-07.delta_e_imgL", "BROW-07.delta_e_imgR", "BROW-07.delta_e_mean",
      "PERI-02.delta_e_mean", "PERI-04.texture_imgL", "PERI-04.texture_imgR",
      "PERI-04.texture_mean", "NOSE-06.texture", "LIP-05.delta_e_vs_cheek",
      "LIP-06.texture", "JAW-05.contour_gradient", "SKIN-02.uniformity",
      "SKIN-03.redness_intensity_p95", "SKIN-05.texture",
      "SKIN-08.local_variation", "HAIR-06.delta_e_vs_skin",
      "OUTFIT-03.delta_e_vs_skin",
    ]);
    const byId = (id: string) => {
      const [featureId, key] = id.split(".") as [string, string];
      return featureDef(featureId)!.components.find((c) => c.key === key)!;
    };
    expect(byId("PROP-07.reflection_residual").validRange).toEqual([0, Infinity]);
    // SHAPE-04는 벡터 원소마다 [0,∞) 적용이다.
    expect(byId("SHAPE-04.curvature_profile").validRange).toEqual([0, Infinity]);
    expect(byId("SHAPE-04.curvature_profile").valueKind).toBe("vector");
    expect(byId("SKIN-02.uniformity").validRange).toEqual([-Infinity, 0]);
    expect(byId("SKIN-08.local_variation").validRange).toEqual([-Infinity, 0]);
    expect(byId("PROP-06.eye_center_y").validRange).toEqual([0, 0]);
    expect(positiveOnly).toEqual([
      "PROP-02.inner_canthal_width", "PROP-02.eye_width_imgL",
      "PROP-02.eye_width_imgR", "PROP-02.eye_width_mean", "PROP-02.ipd_proxy",
      "PROP-02.ipd_proxy_over_face_w", "PROP-03.ratio_trichion",
      "PROP-03.ratio_glabella", "SHAPE-01.width_profile", "FORE-01.height",
      "FORE-02.width", "BROW-01.length_imgL", "BROW-01.length_imgR",
      "BROW-01.length_mean", "BROW-01.thickness_proxy_imgL",
      "BROW-01.thickness_proxy_imgR", "BROW-01.thickness_proxy_mean",
      "BROW-02.arch_height_imgL", "BROW-02.arch_height_imgR",
      "BROW-02.arch_height_mean", "BROW-06.brow_eye_distance_imgL",
      "BROW-06.brow_eye_distance_imgR", "BROW-06.brow_eye_distance_mean",
      "EYE-01.width_imgL", "EYE-01.width_imgR", "EYE-01.width_mean",
      "EYE-01.height_imgL", "EYE-01.height_imgR", "EYE-01.height_mean",
      "EYE-01.ear_imgL", "EYE-01.ear_imgR", "EYE-01.ear_mean",
      "NOSE-01.length", "NOSE-02.width", "NOSE-03.mouth_nose_ratio",
      "CHEEK-01.width", "CHEEK-01.width_over_face_height", "LIP-01.width",
      "LIP-02.upper_height", "LIP-02.lower_height", "LIP-02.upper_lower_ratio",
      "LIP-02.height_width_ratio", "JAW-01.jaw_width", "JAW-01.jaw_cheek_ratio",
      "JAW-03.chin_height", "JAW-06.masseter_width_ratio",
      "HAIR-02.crown_volume", "OUTFIT-02.neck_length_proxy",
    ]);
  });

  test("BROW-05 direction 내안각→눈썹 머리, |dx| 평균 인코딩", () => {
    const brow05 = featureDef("BROW-05")!;
    expect(brow05.components.map((c) => [c.direction!.from, c.direction!.to])).toEqual([
      ["inner_canthal_reference_imgL", "brow_head_imgL"],
      ["inner_canthal_reference_imgR", "brow_head_imgR"],
      ["inner_canthal_reference_mean", "brow_head_mean"],
    ]);
    const mean = brow05.components.find((c) => c.key === "head_offset_mean")!;
    expect(mean.aggregation!.elementAggregation).toEqual(["abs_mean", "mean"]);
    expect(mean.vectorLabels).toEqual(["abs_dx_mean", "dy_mean"]);
  });

  test("derivation landmark 입력 22개 명시, 입력 없는 derivation 없음", () => {
    const landmark: string[] = [];
    for (const feature of FEATURE_DEFS) {
      for (const def of feature.components) {
        if (!def.derivation) continue;
        const total = def.derivation.inputs.length
          + (def.derivation.landmarkInputs?.length ?? 0);
        expect(total).toBeGreaterThan(0);
        if (def.derivation.landmarkInputs) {
          landmark.push(`${feature.featureId}.${def.key}`);
          for (const input of def.derivation.landmarkInputs) {
            expect(input.kind).toBe("landmark_span");
            expect(input.landmarkIndices.length).toBeGreaterThan(0);
            expect(input.declaration).toBe(def.formulaDeclaration);
          }
        }
      }
    }
    expect(landmark).toEqual([
      "PROP-01.share_glabella_degraded", "PROP-03.ratio_trichion",
      "PROP-03.ratio_glabella", "PROP-04.midface_share", "PROP-05.lower_share",
      "BROW-03.peak_position_imgL", "BROW-03.peak_position_imgR",
      "EYE-01.ear_imgL", "EYE-01.ear_imgR", "EYE-03.iris_exposure_imgL",
      "EYE-03.iris_exposure_imgR", "EYE-06.gaze_offset_imgL",
      "EYE-06.gaze_offset_imgR", "NOSE-03.mouth_nose_ratio",
      "CHEEK-01.width_over_face_height", "CHEEK-02.cheek_jaw_step",
      "LIP-02.upper_lower_ratio", "LIP-02.height_width_ratio",
      "PHIL-01.philtrum_share", "PHIL-03.share", "JAW-01.jaw_cheek_ratio",
      "JAW-06.masseter_width_ratio",
    ]);
  });

  test("BROW-03 mean ratio 없음, 다른 비율 평균은 양측 참조 선언 유지", () => {
    const brow03Mean = featureDef("BROW-03")!.components
      .find((c) => c.key === "peak_position_mean")!;
    expect(brow03Mean.ratio).toBeUndefined();
    for (const [featureId, key] of [
      ["EYE-01", "ear_mean"], ["EYE-03", "iris_exposure_mean"],
      ["HAIR-03", "side_coverage_mean"],
    ] as const) {
      expect(featureDef(featureId)!.components.find((c) => c.key === key)!.ratio)
        .toBeDefined();
    }
    expect(featureDef("EYE-06")!.components
      .find((c) => c.key === "gaze_offset_mean")!.ratioByElement).toBeDefined();
  });

  test("PROP-01 share_trichion SEG→GEO 복원, BLOCKED 유지", () => {
    const prop01 = featureDef("PROP-01")!;
    const share = prop01.components.find((c) => c.key === "share_trichion")!;
    expect(share.allowedPaths).toEqual(["SEG", "GEO"]);
    expect(share.confClassByPath).toEqual({ SEG: "SEG", GEO: "GEO-M" });
    expect(prop01.activation.status).toBe("BLOCKED");
  });
});

describe("PR #43 audit P1-3: §3.4 supplied-observation counterexamples", () => {
  function defOf(id: string) {
    const [featureId, key] = id.split(".") as [string, string];
    return featureDef(featureId)!.components.find((c) => c.key === key)!;
  }
  function valued(id: string, overrides: Partial<ComponentObservation>): ComponentObservation {
    const def = defOf(id);
    const path = def.allowedPaths[0]!;
    return {
      key: def.key, state: "measured", actualPath: path,
      confClass: def.confClassByPath[path]!,
      value: null, vector: null, label: null, unit: def.unit,
      valueIed: null, valueFaceW: null, vectorIed: null, vectorFaceW: null,
      numerator: null, denominator: null, ratioOperandsByElement: null,
      reliabilityIndex: 0.8, reliabilityTier: "high", uncertainty: null,
      qualityFlags: ["reliability_uncalibrated"], reasons: [],
      ...overrides,
    } as ComponentObservation;
  }
  // 이중 정규화 scalar 정상 공급 (faceWInIed=2.4).
  function dualScalar(id: string, value: number): ComponentObservation {
    return valued(id, { value, valueIed: value, valueFaceW: value / 2.4 });
  }
  function ratioScalar(id: string, numerator: number, denominator: number): ComponentObservation {
    const def = defOf(id);
    return valued(id, {
      value: numerator / denominator,
      numerator: { ...def.ratio!.numerator, value: numerator },
      denominator: { ...def.ratio!.denominator, value: denominator },
    });
  }
  function supply(entries: [string, ComponentObservation][]) {
    return assemble({ componentObservations: new Map(entries) });
  }

  test("정상 경로: 비율 operand·양측+mean·벡터 이중 정규화 공급 수용", () => {
    const out = supply([
      ["NOSE-03.mouth_nose_ratio", ratioScalar("NOSE-03.mouth_nose_ratio", 0.84, 0.42)],
      ["PROP-02.eye_width_imgL", dualScalar("PROP-02.eye_width_imgL", 0.4)],
      ["PROP-02.eye_width_imgR", dualScalar("PROP-02.eye_width_imgR", 0.6)],
      ["PROP-02.eye_width_mean", dualScalar("PROP-02.eye_width_mean", 0.5)],
      ["HAIR-03.side_coverage_imgL", ratioScalar("HAIR-03.side_coverage_imgL", 30, 100)],
      ["SHAPE-01.width_profile", valued("SHAPE-01.width_profile", {
        vector: [1.8, 2.4, 1.9, 0.9],
        vectorIed: [1.8, 2.4, 1.9, 0.9],
        // cheek 원소는 SELF_REFERENCE라 vectorFaceW null이다.
        vectorFaceW: [1.8 / 2.4, null, 1.9 / 2.4, 0.9 / 2.4],
      })],
      ["SKIN-02.uniformity", valued("SKIN-02.uniformity", { value: -1.2 })],
      ["PERI-04.texture_imgL", valued("PERI-04.texture_imgL", { value: 0 })],
    ]);
    expect(out.observations.length).toBe(101);
  });

  test("① mean 단독 공급 거부, mean 값 불일치 거부", () => {
    expect(() => supply([
      ["PROP-02.eye_width_mean", dualScalar("PROP-02.eye_width_mean", 0.5)],
    ])).toThrow("mean supplied without both sides");
    expect(() => supply([
      ["PROP-02.eye_width_imgL", dualScalar("PROP-02.eye_width_imgL", 0.4)],
      ["PROP-02.eye_width_imgR", dualScalar("PROP-02.eye_width_imgR", 0.6)],
      ["PROP-02.eye_width_mean", dualScalar("PROP-02.eye_width_mean", 0.9)],
    ])).toThrow("mean value inconsistent");
  });

  test("② 비율 operand 없음·선언 불일치·값 불일치·분모 0 거부", () => {
    expect(() => supply([
      ["NOSE-03.mouth_nose_ratio", valued("NOSE-03.mouth_nose_ratio", { value: 2 })],
    ])).toThrow("ratio numerator operand required");
    const wrongLabel = ratioScalar("NOSE-03.mouth_nose_ratio", 0.84, 0.42);
    wrongLabel.numerator = { ...wrongLabel.numerator!, label: "other" };
    expect(() => supply([["NOSE-03.mouth_nose_ratio", wrongLabel]]))
      .toThrow("operand declaration mismatch");
    const wrongValue = ratioScalar("NOSE-03.mouth_nose_ratio", 0.84, 0.42);
    wrongValue.value = 3;
    expect(() => supply([["NOSE-03.mouth_nose_ratio", wrongValue]]))
      .toThrow("value != numerator/denominator");
    expect(() => supply([
      ["NOSE-03.mouth_nose_ratio", ratioScalar("NOSE-03.mouth_nose_ratio", 0.84, 0)],
    ])).toThrow();
  });

  test("③ 이중 정규화 valueIed 없음·valueFaceW 불일치·잔여 필드 거부", () => {
    expect(() => supply([
      ["NOSE-02.width", valued("NOSE-02.width", { value: 0.42 })],
    ])).toThrow("valueIed required");
    expect(() => supply([
      ["NOSE-02.width", valued("NOSE-02.width", {
        value: 0.42, valueIed: 0.42, valueFaceW: 0.9,
      })],
    ])).toThrow("valueFaceW inconsistent");
    const residual = ratioScalar("NOSE-03.mouth_nose_ratio", 0.84, 0.42);
    residual.valueIed = 2;
    expect(() => supply([["NOSE-03.mouth_nose_ratio", residual]]))
      .toThrow("dual normalization fields must be null");
  });

  test("④ 벡터 길이 불일치·전 원소 null 거부", () => {
    expect(() => supply([
      ["SHAPE-01.width_profile", valued("SHAPE-01.width_profile", {
        vector: [1.8, 2.4], vectorIed: [1.8, 2.4],
        vectorFaceW: [1.8 / 2.4, null],
      })],
    ])).toThrow("vector length != vectorLabels length");
    expect(() => supply([
      ["SHAPE-01.width_profile", valued("SHAPE-01.width_profile", {
        vector: [null, null, null, null],
        vectorIed: [null, null, null, null],
        vectorFaceW: [null, null, null, null],
      })],
    ])).toThrow("all elements null");
  });

  test("⑤ 범위·신뢰도 무검증 반례 거부 (너비 −5, FRACTION 1.7, reliability 1.5)", () => {
    expect(() => supply([["NOSE-02.width", dualScalar("NOSE-02.width", -5)]]))
      .toThrow("positiveOnly");
    expect(() => supply([
      ["HAIR-03.side_coverage_imgL", ratioScalar("HAIR-03.side_coverage_imgL", 170, 100)],
    ])).toThrow("validRange violated");
    const unreliable = dualScalar("NOSE-02.width", 0.42);
    unreliable.reliabilityIndex = 1.5;
    expect(() => supply([["NOSE-02.width", unreliable]]))
      .toThrow("reliabilityIndex outside [0,1]");
    expect(() => supply([
      ["SKIN-02.uniformity", valued("SKIN-02.uniformity", { value: 0.5 })],
    ])).toThrow("validRange violated");
    expect(() => supply([
      ["PERI-04.texture_imgL", valued("PERI-04.texture_imgL", { value: -0.1 })],
    ])).toThrow("validRange violated");
    expect(() => supply([["NOSE-02.width", dualScalar("NOSE-02.width", NaN)]]))
      .toThrow("non-finite");
  });

  test("⑥ gate/normalization 입력 모순 거부, 사유 위조 없음", () => {
    expect(() => assemble({
      gate: { ...gateOk, captureAllowed: false, hardReasons: [] },
    })).toThrow("captureAllowed/hardReasons inconsistent");
    expect(() => assemble({
      gate: {
        ...gateOk, captureAllowed: true,
        hardReasons: [{ code: "blur_severe", message: "blur" }],
      },
    })).toThrow("captureAllowed/hardReasons inconsistent");
    expect(() => assemble({
      normalization: { status: "ok", iedPx: null, faceWInIed: 2.4, failureReason: null },
    })).toThrow("positive finite iedPx");
    expect(() => assemble({
      normalization: { status: "failed", iedPx: null, faceWInIed: null, failureReason: null },
    })).toThrow("requires failureReason");
    expect(() => assemble({
      normalization: {
        status: "failed", iedPx: 120, faceWInIed: null,
        failureReason: "ied_not_positive",
      },
    })).toThrow("iedPx/faceWInIed null");
  });

  test("⑦ 결측 관측 잔여 필드 거부", () => {
    const def = defOf("NOSE-02.width");
    const missing = {
      key: def.key, state: "not_visible", actualPath: null, confClass: null,
      value: null, vector: null, label: null, unit: def.unit,
      valueIed: 9, valueFaceW: null, vectorIed: null, vectorFaceW: null,
      numerator: null, denominator: null, ratioOperandsByElement: null,
      reliabilityIndex: 0, reliabilityTier: "unusable", uncertainty: null,
      qualityFlags: ["reliability_uncalibrated"], reasons: ["occluded_by_glasses" as never],
    } as unknown as ComponentObservation;
    // reasons 어휘 위반도 함께 거부되므로 사유를 유효 코드로 바꿔 잔여
    // 필드 자체가 거부 사유임을 분리 확인한다.
    missing.reasons = ["scope_not_activated"];
    expect(() => supply([["NOSE-02.width", missing]]))
      .toThrow("missing observation invariant violated");
    const clean = { ...missing, valueIed: null } as ComponentObservation;
    expect(supply([["NOSE-02.width", clean]]).observations.length).toBe(101);
  });

  test("⑧ derivation 미선언 DERIVED 값 공급 거부, 입력 결측 파생 거부", () => {
    expect(() => supply([
      ["SKIN-01.undertone_direction", valued("SKIN-01.undertone_direction", {
        vector: [1, 2],
      })],
    ])).toThrow("without derivation/aggregation declaration");
    expect(() => supply([
      ["SHAPE-02.taper_cheek_jaw", ratioScalar("SHAPE-02.taper_cheek_jaw", 0.5, 2.4)],
    ])).toThrow("derived value without valued input");
  });
});

describe("PR #43 audit P1-3: normal supplied paths stay open", () => {
  function defOf(id: string) {
    const [featureId, key] = id.split(".") as [string, string];
    return featureDef(featureId)!.components.find((c) => c.key === key)!;
  }
  function valued(id: string, overrides: Partial<ComponentObservation>): ComponentObservation {
    const def = defOf(id);
    const path = def.allowedPaths[0]!;
    return {
      key: def.key, state: "measured", actualPath: path,
      confClass: def.confClassByPath[path]!,
      value: null, vector: null, label: null, unit: def.unit,
      valueIed: null, valueFaceW: null, vectorIed: null, vectorFaceW: null,
      numerator: null, denominator: null, ratioOperandsByElement: null,
      reliabilityIndex: 0.8, reliabilityTier: "high", uncertainty: null,
      qualityFlags: ["reliability_uncalibrated"], reasons: [],
      ...overrides,
    } as ComponentObservation;
  }
  function gaze(id: string, dx: number, dy: number): ComponentObservation {
    const def = defOf(id);
    return valued(id, {
      vector: [dx, dy],
      ratioOperandsByElement: [dx, dy].map((value, i) => ({
        numerator: { ...def.ratioByElement![i]!.numerator, value },
        denominator: { ...def.ratioByElement![i]!.denominator, value: 1 },
      })),
    });
  }

  test("EYE-06 원소별 operand + mean, PERI-02 ΔE mean, 원형 평균 수용", () => {
    const out = assemble({
      componentObservations: new Map<string, ComponentObservation>([
        ["EYE-06.gaze_offset_imgL", gaze("EYE-06.gaze_offset_imgL", 0.1, 0.2)],
        ["EYE-06.gaze_offset_imgR", gaze("EYE-06.gaze_offset_imgR", 0.3, 0.4)],
        ["EYE-06.gaze_offset_mean", gaze("EYE-06.gaze_offset_mean", 0.2, 0.3)],
        ["PERI-02.delta_lab_imgL", valued("PERI-02.delta_lab_imgL", { vector: [3, 0, 0] })],
        ["PERI-02.delta_lab_imgR", valued("PERI-02.delta_lab_imgR", { vector: [0, 4, 0] })],
        ["PERI-02.delta_lab_mean", valued("PERI-02.delta_lab_mean", { vector: [1.5, 2, 0] })],
        ["PERI-02.delta_e_mean", valued("PERI-02.delta_e_mean", { value: 3.5 })],
        ["EYE-02.canthal_tilt_imgL", valued("EYE-02.canthal_tilt_imgL", { value: -10 })],
        ["EYE-02.canthal_tilt_imgR", valued("EYE-02.canthal_tilt_imgR", { value: 10 })],
        ["EYE-02.canthal_tilt_mean", valued("EYE-02.canthal_tilt_mean", { value: 0 })],
        ["CHEEK-01.width", valued("CHEEK-01.width", { value: 2.4, valueIed: 2.4 })],
        ["SHAPE-01.width_profile", valued("SHAPE-01.width_profile", {
          vector: [1.8, 2.4, 1.9, 0.9],
          vectorIed: [1.8, 2.4, 1.9, 0.9],
          vectorFaceW: [1.8 / 2.4, null, 1.9 / 2.4, 0.9 / 2.4],
        })],
        ["SHAPE-02.taper_cheek_jaw", valued("SHAPE-02.taper_cheek_jaw", {
          value: 0.5 / 2.4,
          numerator: { ...defOf("SHAPE-02.taper_cheek_jaw").ratio!.numerator, value: 0.5 },
          denominator: { ...defOf("SHAPE-02.taper_cheek_jaw").ratio!.denominator, value: 2.4 },
        })],
      ]),
    });
    expect(out.observations.length).toBe(101);
  });

  test("faceWInIed null이면 valueFaceW null 공급 수용, 기록 시 거부", () => {
    const normalization = {
      status: "ok" as const, iedPx: 120, faceWInIed: null, failureReason: null,
    };
    const ok = assemble({
      normalization,
      componentObservations: new Map([
        ["NOSE-02.width", valued("NOSE-02.width", { value: 0.42, valueIed: 0.42 })],
      ]),
    });
    expect(ok.observations.length).toBe(101);
    expect(() => assemble({
      normalization,
      componentObservations: new Map([
        ["NOSE-02.width", valued("NOSE-02.width", {
          value: 0.42, valueIed: 0.42, valueFaceW: 0.175,
        })],
      ]),
    })).toThrow("valueFaceW without faceWInIed");
  });
});

describe("L0 shared contract P2 closure (F01 range boundary, F02 state semantics)", () => {
  function defOf(id: string) {
    const [featureId, key] = id.split(".") as [string, string];
    return featureDef(featureId)!.components.find((c) => c.key === key)!;
  }
  function valued(id: string, overrides: Partial<ComponentObservation>): ComponentObservation {
    const def = defOf(id);
    const path = def.allowedPaths[0]!;
    return {
      key: def.key, state: "measured", actualPath: path,
      confClass: def.confClassByPath[path]!,
      value: null, vector: null, label: null, unit: def.unit,
      valueIed: null, valueFaceW: null, vectorIed: null, vectorFaceW: null,
      numerator: null, denominator: null, ratioOperandsByElement: null,
      reliabilityIndex: 0.8, reliabilityTier: "high", uncertainty: null,
      qualityFlags: ["reliability_uncalibrated"], reasons: [],
      ...overrides,
    } as ComponentObservation;
  }
  function missing(
    id: string,
    state: ComponentObservation["state"],
    overrides: Partial<ComponentObservation>,
  ): ComponentObservation {
    const def = defOf(id);
    return {
      key: def.key, state, actualPath: null, confClass: null,
      value: null, vector: null, label: null, unit: def.unit,
      valueIed: null, valueFaceW: null, vectorIed: null, vectorFaceW: null,
      numerator: null, denominator: null, ratioOperandsByElement: null,
      reliabilityIndex: 0, reliabilityTier: "unusable", uncertainty: null,
      qualityFlags: ["reliability_uncalibrated"], reasons: ["scope_not_activated"],
      ...overrides,
    } as ComponentObservation;
  }
  function supply(id: string, obs: ComponentObservation) {
    return assemble({ componentObservations: new Map([[id, obs]]) });
  }

  test("F01: (0,180) 개구간 선언 5개 전수, 폐구간 선언은 표시 없음", () => {
    const open: string[] = [];
    for (const feature of FEATURE_DEFS) {
      for (const def of feature.components) {
        if (def.validRangeOpen) {
          open.push(`${feature.featureId}.${def.key}`);
          expect(def.validRange).toEqual([0, 180]);
          expect(def.validRangeOpen).toEqual({ lower: true, upper: true });
        }
      }
    }
    expect(open).toEqual([
      "SHAPE-03.chin_angle",
      "JAW-02.angle_proxy_imgL", "JAW-02.angle_proxy_imgR",
      "JAW-02.angle_proxy_mean", "JAW-04.chin_angle_ref",
    ]);
    // 폐구간은 기존 선언 그대로다 (범위·임계값 임의 변경 없음).
    expect(defOf("FORE-05.gloss_proxy").validRange).toEqual([0, 100]);
    expect(defOf("FORE-05.gloss_proxy").validRangeOpen).toBeUndefined();
    expect(defOf("PROP-04.midface_share").validRange).toEqual([0, 1]);
    expect(defOf("PROP-04.midface_share").validRangeOpen).toBeUndefined();
    expect(validateRegistryIntegrity()).toEqual([]);
  });

  test("F01: (0,180) 끝값 0·180 거부, 내부값 수용", () => {
    expect(() => supply("SHAPE-03.chin_angle",
      valued("SHAPE-03.chin_angle", { value: 0 }))).toThrow("validRange violated");
    expect(() => supply("SHAPE-03.chin_angle",
      valued("SHAPE-03.chin_angle", { value: 180 }))).toThrow("validRange violated");
    expect(() => supply("JAW-02.angle_proxy_imgL",
      valued("JAW-02.angle_proxy_imgL", { value: 180 }))).toThrow("validRange violated");
    expect(supply("SHAPE-03.chin_angle",
      valued("SHAPE-03.chin_angle", { value: 90 })).observations.length).toBe(101);
    // 폐구간 끝값은 여전히 수용된다 ([0,100]의 0·100).
    expect(supply("FORE-05.gloss_proxy",
      valued("FORE-05.gloss_proxy", { value: 0 })).observations.length).toBe(101);
    expect(supply("FORE-05.gloss_proxy",
      valued("FORE-05.gloss_proxy", { value: 100 })).observations.length).toBe(101);
  });

  test("F02: valued 관측의 결측 사유 잔존 거부, 값 유지 코드만 수용", () => {
    const nose = (reasons: ComponentObservation["reasons"]) => valued("NOSE-02.width", {
      value: 0.42, valueIed: 0.42, valueFaceW: 0.175, reasons,
    });
    expect(() => supply("NOSE-02.width", nose(["hard_gate:blur_severe"])))
      .toThrow("missing reason on valued observation");
    expect(() => supply("NOSE-02.width", nose(["topology_unverified"])))
      .toThrow("missing reason on valued observation");
    expect(() => supply("NOSE-02.width", nose(["path_not_used"])))
      .toThrow("missing reason on valued observation");
    expect(() => supply("NOSE-02.width", nose(["registry_mismatch"])))
      .toThrow("registry_mismatch is edge-only");
    // §4.5 값/선언 state 유지 코드 2종은 수용된다.
    expect(supply("NOSE-02.width", nose(["scope_not_activated"]))
      .observations.length).toBe(101);
    expect(supply("NOSE-02.width", nose(["uncertainty_cross_covariance_unavailable"]))
      .observations.length).toBe(101);
  });

  test("F02: valued 품질 경고 보존, reliability_uncalibrated 필수", () => {
    const nose = (qualityFlags: ComponentObservation["qualityFlags"]) =>
      valued("NOSE-02.width", {
        value: 0.42, valueIed: 0.42, valueFaceW: 0.175, qualityFlags,
      });
    // 실제 품질 저하 정보는 일괄 삭제하지 않는다.
    expect(supply("NOSE-02.width", nose([
      "reliability_uncalibrated", "blur", "perspective_unverifiable", "pose_yaw",
    ])).observations.length).toBe(101);
    expect(() => supply("NOSE-02.width", nose([])))
      .toThrow("reliability_uncalibrated flag required");
    expect(() => supply("NOSE-02.width", nose(["blur"])))
      .toThrow("reliability_uncalibrated flag required");
  });

  test("F02: 결측 사유-state 일치 강제, 모순 조합 거부", () => {
    // §4.5 표: topology_unverified는 unreliable 전용이다.
    expect(() => supply("NOSE-02.width", missing("NOSE-02.width", "not_visible", {
      reasons: ["topology_unverified"],
    }))).toThrow("reason/state mismatch");
    expect(supply("NOSE-02.width", missing("NOSE-02.width", "unreliable", {
      reasons: ["topology_unverified"],
    })).observations.length).toBe(101);
    expect(() => supply("NOSE-02.width", missing("NOSE-02.width", "unreliable", {
      reasons: ["path_not_used"],
    }))).toThrow("reason/state mismatch");
    // valued 전용·edge 전용 코드는 결측에 쓸 수 없다.
    expect(() => supply("NOSE-02.width", missing("NOSE-02.width", "not_visible", {
      reasons: ["uncertainty_cross_covariance_unavailable"],
    }))).toThrow("valued-only reason on missing observation");
    expect(() => supply("NOSE-02.width", missing("NOSE-02.width", "unreliable", {
      reasons: ["registry_mismatch"],
    }))).toThrow("registry_mismatch is edge-only");
    // 결측도 reliability_uncalibrated 필수, 품질 경고는 보존된다.
    expect(() => supply("NOSE-02.width", missing("NOSE-02.width", "not_visible", {
      qualityFlags: [],
    }))).toThrow("reliability_uncalibrated flag required");
    expect(supply("NOSE-02.width", missing("NOSE-02.width", "occluded", {
      reasons: ["scope_not_activated"],
      qualityFlags: ["reliability_uncalibrated", "occluded_by_glasses"],
    })).observations.length).toBe(101);
  });
});
