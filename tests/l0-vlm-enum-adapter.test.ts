// L0 PR-4 계약 테스트: B군 선언 전수·후보 검증 경계·게이트 차단.
// 모델 정확도·토큰·지연·grounding 검증이 아니다 (NOT_VERIFIED).
import { describe, expect, test } from "bun:test";
import {
  B_GROUP_COVERAGE,
  VLM_ENUM_ACTIVATION_GATE,
  VLM_GRAPH_INPUT_REFS,
  validateVlmEnumCandidates,
  vlmEnumCanonicalSupply,
} from "../server/src/shared/vlmEnumAdapter";
import { assembleMeasurementOutput } from "../client/src/face/measurementOutput";
import type {
  CaptureConditions,
  CaptureGateResult,
} from "../client/src/face/measurementContract";

const EXPECTED_B = [
  "FORE-03", "BROW-08", "EYE-04", "EYE-05", "EYE-07", "PERI-03", "PERI-05",
  "CHEEK-03", "PHIL-02", "JAW-04", "JAW-07", "SKIN-07", "HAIR-01", "HAIR-04",
  "HAIR-05", "HAIR-07", "HAIR-09", "GROOM-01", "GROOM-02", "GROOM-03",
  "GROOM-04", "GROOM-05", "GROOM-06", "GROOM-07", "ACC-01", "ACC-02",
  "ACC-03", "ACC-04", "ACC-05", "ACC-06", "OUTFIT-01", "OUTFIT-04",
  "OUTFIT-05", "OUTFIT-06",
];

const candidate = (featureId: string, componentKey: string, label: unknown,
  selfReportedConfidence: unknown = "high") =>
  ({ featureId, componentKey, label, selfReportedConfidence });

describe("B-group coverage", () => {
  test("34개 feature 전수, label component는 후보 자격·미검수 catalog", () => {
    expect(B_GROUP_COVERAGE.map((f) => f.featureId).sort())
      .toEqual([...EXPECTED_B].sort());
    for (const feature of B_GROUP_COVERAGE) {
      const eligible = feature.components.filter((c) => c.candidateEligible);
      expect(eligible.length).toBeGreaterThan(0);
      for (const c of eligible) {
        expect(c.catalogStatus).toBe("declared_unreviewed_od14");
        expect(c.enumValues?.length).toBeGreaterThan(0);
      }
    }
    expect(VLM_ENUM_ACTIVATION_GATE.status).toBe("closed");
  });

  test("externalRef 3개는 후보 자격 없음", () => {
    const refs = B_GROUP_COVERAGE.flatMap((f) => f.components)
      .filter((c) => c.externalRef);
    expect(refs.map((c) => `${c.ref.featureId}.${c.ref.componentKey}`).sort())
      .toEqual([
        "EYE-05.canthal_tilt_ref", "GROOM-05.lip_color_ref",
        "JAW-04.chin_angle_ref",
      ]);
    expect(refs.every((c) => !c.candidateEligible)).toBe(true);
  });
});

describe("candidate validation", () => {
  test("유효 label 수용, 그러나 공급 자격 없음·reliability 미배정", () => {
    const result = validateVlmEnumCandidates([
      candidate("HAIR-04", "bangs_form", "full"),
      candidate("ACC-01", "glasses_presence_width", "none", "medium"),
    ]);
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toHaveLength(2);
    for (const accepted of result.accepted) {
      expect(accepted.supplyEligible).toBe(false);
      expect(accepted.activationGate).toBe("closed");
      expect(accepted.reliabilityIndex).toBeNull();
      expect(accepted.uncertainty).toBeNull();
      expect(accepted.provenance.actualPath).toBe("VLM");
    }
    expect(vlmEnumCanonicalSupply(result.accepted).size).toBe(0);
  });

  test("stateLabelMap 변환: covered→occluded, label=null", () => {
    const result = validateVlmEnumCandidates([
      candidate("FORE-03", "hairline_shape", "covered"),
      candidate("EYE-05", "corner_impression", "unknown", "low"),
    ]);
    expect(result.accepted.map((a) => [a.label, a.mappedState])).toEqual([
      [null, "occluded"], [null, "unreliable"],
    ]);
  });

  test("미등록 ID/enum/수치 payload/위조 필드 거부, 독립 후보는 유지", () => {
    const result = validateVlmEnumCandidates([
      candidate("NOPE-01", "x", "full"),
      candidate("HAIR-04", "nope", "full"),
      candidate("HAIR-04", "bangs_form", "invented_label"),
      candidate("HAIR-04", "bangs_form", 0.42),
      { ...candidate("GROOM-01", "beard_form", "beard"), value: 3 },
      { ...candidate("GROOM-01", "beard_form", "beard"), reliabilityIndex: 0.99 },
      { ...candidate("GROOM-01", "beard_form", "beard"), evidenceCeiling: "E3" },
      candidate("PROP-02", "eye_width_mean", "full"),
      candidate("EYE-05", "canthal_tilt_ref", "full"),
      candidate("HAIR-04", "coverage_fraction", "full"),
      candidate("HAIR-04", "bangs_form", "toString"),
      candidate("ACC-06", "hat_form", "cap"),
    ]);
    expect(result.accepted.map((a) => a.ref.featureId)).toEqual(["ACC-06"]);
    expect(result.rejected.map((r) => r.codes[0])).toEqual([
      "unknown_feature", "unknown_component", "unregistered_enum",
      "label_not_string", "unexpected_field", "unexpected_field",
      "unexpected_field", "not_b_group", "external_ref_component",
      "path_not_allowed", "unregistered_enum",
    ]);
  });

  test("중복·상충 후보는 전부 제외, 다른 component는 유지", () => {
    const result = validateVlmEnumCandidates([
      candidate("HAIR-04", "bangs_form", "full"),
      candidate("HAIR-04", "bangs_form", "full"),
      candidate("GROOM-01", "beard_form", "none"),
      candidate("GROOM-01", "beard_form", "beard"),
      candidate("ACC-06", "hat_form", "none"),
    ]);
    expect(result.accepted.map((a) => a.ref.featureId)).toEqual(["ACC-06"]);
    expect(result.rejected.map((r) => r.codes[0])).toEqual([
      "duplicate_candidate", "duplicate_candidate",
      "conflicting_candidate", "conflicting_candidate",
    ]);
  });

  test("ACC-01=none이면 프레임 후보 applicability 거부", () => {
    const result = validateVlmEnumCandidates([
      candidate("ACC-01", "glasses_presence_width", "none"),
      candidate("ACC-03", "frame_form", "round"),
      candidate("ACC-02", "frame_brow_offset_impression", "frame_at_brow"),
    ]);
    expect(result.accepted.map((a) => a.ref.featureId)).toEqual(["ACC-01"]);
    expect(result.rejected.map((r) => r.codes[0])).toEqual([
      "applicability_not_met", "applicability_not_met",
    ]);
    const unverified = validateVlmEnumCandidates([
      candidate("ACC-03", "frame_form", "round"),
    ]);
    expect(unverified.accepted[0]?.applicability).toBe("unverified");
  });

  test("배열 아닌 입력·잘못된 confidence 거부", () => {
    expect(validateVlmEnumCandidates("full").accepted).toEqual([]);
    const result = validateVlmEnumCandidates([
      candidate("ACC-06", "hat_form", "cap", 0.9),
      null,
    ]);
    expect(result.accepted).toEqual([]);
    expect(result.rejected.map((r) => r.codes[0]))
      .toEqual(["invalid_confidence", "not_an_object"]);
  });
});

describe("canonical output gate", () => {
  const conditions: CaptureConditions = {
    faceCount: 1, rollDeg: 0, yawDeg: 0, pitchDeg: 0,
    faceWidthRatio: 0.55, faceWidthPx: 400, clipped: false,
    meanFaceL: 55, overFrac: 0.05, shadowDiff: 2, blurRatio: 0.02,
    occlusion: 0.05, earMean: 0.25, mouthOpen: 0.1, hasColorRoi: true,
  };
  const gate: CaptureGateResult = {
    captureAllowed: true, hardReasons: [], inPreferredZone: true,
    measurementReliability: 0.9,
  };

  test("검증된 후보가 있어도 B군은 결측, edge 전수 결측", () => {
    const validated = validateVlmEnumCandidates([
      candidate("HAIR-04", "bangs_form", "full"),
    ]);
    expect(validated.accepted).toHaveLength(1);
    const output = assembleMeasurementOutput({
      conditions,
      gate,
      normalization: { status: "ok", iedPx: 120, faceWInIed: 2.4, failureReason: null },
      covarianceGroupId: "test",
      componentObservations: vlmEnumCanonicalSupply(validated.accepted),
    });
    expect(output.observations).toHaveLength(101);
    expect(output.graph.edges).toHaveLength(29);
    expect(output.primitiveRegistryVersion).toBeNull();
    for (const featureId of EXPECTED_B) {
      const feature = output.observations.find((f) => f.featureId === featureId)!;
      for (const component of feature.components) {
        expect(component.label).toBeNull();
        expect(component.value).toBeNull();
        expect(component.reliabilityIndex).toBe(0);
      }
      const primary = feature.components
        .find((c) => c.key === feature.primaryComponentKey)!;
      expect(primary.state).toBe("not_visible");
      expect(primary.reasons).toContain("vlm_enum_not_activated");
    }
    expect(output.graph.edges.every((e) => e.payload === null)).toBe(true);
  });

  test("E25–E29 입력 참조 5개, 전부 B군 게이트 조건", () => {
    expect(VLM_GRAPH_INPUT_REFS).toHaveLength(5);
    for (const ref of VLM_GRAPH_INPUT_REFS) {
      expect(ref.vlmInputs.length).toBeGreaterThan(0);
      expect(ref.activationConditions.join(" ")).toContain("B군");
    }
  });
});
