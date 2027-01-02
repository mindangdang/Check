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

  test("비등록 X01–X32에 해당하는 edge 없음, edgeFactor 전부 1", () => {
    const excludedNames = new Set(EXCLUDED_RELATIONS.map((x) => x.name));
    for (const def of EDGE_DEFS) {
      expect(excludedNames.has(def.edgeId)).toBe(false);
      expect(def.edgeFactor).toBe(1);
      expect(def.relationKind).not.toBe("share_vector_difference" as never);
      expect(def.relationKind).not.toBe("enum_ordinal_difference" as never);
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
