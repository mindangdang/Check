// L0 PR-2 — Deterministic Facial Measurement Engine 계약·반례 테스트.
//
// 합성 landmark/픽셀 fixture로 A군 생산 경로와 동결 계약 불변식을
// 검증한다. 합성 fixture 통과는 측정 정확도·재현성·실기기 검증이 아니다
// (NOT_VERIFIED — 실측 검증은 별도 단계다).

import { describe, expect, test } from "bun:test";
import {
  measureFacialFeatures,
  type MeasurementInput,
} from "../client/src/face/measurementEngine";
import type {
  ComponentObservation,
  MeasurementOutput,
} from "../client/src/face/measurementContract";
import { FEATURE_DEFS } from "../client/src/face/registry";

const IMAGE_W = 800;
const IMAGE_H = 1000;
const IED_PX = 200;
const ORIGIN = { x: 400, y: 400 };

/** q 좌표 → 정규화 이미지 좌표. */
function fromQ(x: number, y: number): { x: number; y: number } {
  return {
    x: (ORIGIN.x + x * IED_PX) / IMAGE_W,
    y: (ORIGIN.y + y * IED_PX) / IMAGE_H,
  };
}

function syntheticLandmarks(
  overrides: Record<number, [number, number]> = {},
  count = 478,
): { x: number; y: number }[] {
  const points: Record<number, [number, number]> = {
    33: [-0.75, 0], 133: [-0.25, 0], 362: [0.25, 0], 263: [0.75, 0],
    160: [-0.62, -0.08], 158: [-0.38, -0.08], 153: [-0.38, 0.08], 144: [-0.62, 0.08],
    385: [0.38, -0.08], 387: [0.62, -0.08], 373: [0.62, 0.08], 380: [0.38, 0.08],
    468: [-0.5, 0], 473: [0.5, 0],
    1: [0, 0.45], 129: [-0.22, 0.42], 358: [0.22, 0.42],
    61: [-0.35, 0.85], 291: [0.35, 0.85], 13: [0, 0.82], 14: [0, 0.88],
    234: [-1.1, 0.25], 454: [1.1, 0.25],
    54: [-0.85, -0.75], 284: [0.85, -0.75],
    172: [-0.8, 0.95], 397: [0.8, 0.95], 152: [0, 1.35], 10: [0, -1.0],
    176: [-0.35, 1.25], 400: [0.35, 1.25],
    136: [-0.95, 0.75], 365: [0.95, 0.75],
    150: [-0.65, 1.12], 149: [-0.5, 1.22], 148: [-0.18, 1.32],
    377: [0.18, 1.32], 378: [0.5, 1.22], 379: [0.65, 1.12],
    ...overrides,
  };
  return Array.from({ length: count }, (_, i) => {
    const point = points[i] ?? [0, 0.5];
    return fromQ(point[0], point[1]);
  });
}

function syntheticImage(): MeasurementInput["image"] {
  const pixels = new Uint8ClampedArray(IMAGE_W * IMAGE_H * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 210;
    pixels[i + 1] = 170;
    pixels[i + 2] = 140;
    pixels[i + 3] = 255;
  }
  return { width: IMAGE_W, height: IMAGE_H, pixels };
}

function syntheticInput(
  overrides: Partial<MeasurementInput> = {},
): MeasurementInput {
  return {
    image: syntheticImage(),
    landmarks: syntheticLandmarks(),
    conditions: {
      faceCount: 1,
      rollDeg: 0,
      yawDeg: 0,
      pitchDeg: 0,
      faceWidthRatio: 0.55,
      faceWidthPx: 440,
      clipped: false,
      meanFaceL: 72,
      overFrac: 0,
      shadowDiff: 0,
      blurRatio: 0.05,
      occlusion: 0,
      earMean: 0.32,
      mouthOpen: 0.09,
      hasColorRoi: true,
      inputSource: "camera",
    },
    gate: {
      captureAllowed: true,
      hardReasons: [],
      inPreferredZone: true,
      measurementReliability: 0.9,
    },
    covarianceGroupId: "test-group",
    ...overrides,
  };
}

function component(
  output: MeasurementOutput,
  id: string,
): ComponentObservation {
  const dot = id.indexOf(".");
  const feature = output.observations.find(
    (obs) => obs.featureId === id.slice(0, dot),
  );
  const found = feature?.components.find((c) => c.key === id.slice(dot + 1));
  if (!found) throw new Error(`missing component ${id}`);
  return found;
}

function valued(output: MeasurementOutput, id: string): ComponentObservation {
  const obs = component(output, id);
  expect(["measured", "estimated"]).toContain(obs.state);
  return obs;
}

describe("L0 PR-2 측정 엔진 — 정상 경로", () => {
  const output = measureFacialFeatures(syntheticInput());

  test("전수 구조 101/202/29, edge 전부 결측", () => {
    expect(output.observations.length).toBe(101);
    const total = output.observations.reduce(
      (sum, feature) => sum + feature.components.length,
      0,
    );
    expect(total).toBe(202);
    expect(output.graph.edges.length).toBe(29);
    for (const edge of output.graph.edges) {
      expect(edge.payload).toBeNull();
      expect(edge.reliabilityIndex).toBe(0);
    }
    expect(output.primitiveRegistryVersion).toBeNull();
    expect(output.crossCovariances).toEqual([]);
    expect(output.normalization.status).toBe("ok");
    expect(output.normalization.iedPx).toBeCloseTo(IED_PX, 6);
    expect(output.normalization.faceWInIed).toBeCloseTo(2.2, 6);
  });

  test("A군 75개 valued, undertone_direction만 BLOCKED 결측", () => {
    const aFeatures = FEATURE_DEFS.filter(
      (feature) => feature.activation.group === "A",
    );
    expect(aFeatures.length).toBe(33);
    let valuedCount = 0;
    for (const feature of aFeatures) {
      for (const def of feature.components) {
        const obs = component(output, `${feature.featureId}.${def.key}`);
        if (obs.state === "measured" || obs.state === "estimated") valuedCount++;
        expect(obs.uncertainty).toBeNull();
        expect(obs.qualityFlags).toContain("reliability_uncalibrated");
      }
    }
    expect(valuedCount).toBe(75);
    // 비율 평균 mean: operand는 양측 참조라 단일 operand 쌍이 없다.
    expect(valued(output, "EYE-01.ear_mean").value).toBeCloseTo(0.32, 6);
    expect(valued(output, "EYE-01.ear_mean").numerator).toBeNull();
    expect(valued(output, "HAIR-03.side_coverage_mean").value).toBe(0);
    expect(valued(output, "EYE-06.gaze_offset_mean").vector![0]).toBeCloseTo(0, 9);
    const undertone = component(output, "SKIN-01.undertone_direction");
    expect(undertone.value).toBeNull();
    expect(undertone.vector).toBeNull();
  });

  test("기하 값·이중 정규화·SELF_REFERENCE", () => {
    expect(valued(output, "PROP-02.inner_canthal_width").value).toBeCloseTo(0.5, 6);
    expect(valued(output, "PROP-02.eye_width_mean").value).toBeCloseTo(0.5, 6);
    const ipd = valued(output, "PROP-02.ipd_proxy");
    expect(ipd.state).toBe("estimated");
    expect(ipd.value).toBeCloseTo(1, 6);
    expect(ipd.qualityFlags).toContain("gaze_dependent");
    expect(valued(output, "PROP-02.ipd_proxy_over_face_w").value).toBeCloseTo(1 / 2.2, 6);
    const cheek = valued(output, "CHEEK-01.width");
    expect(cheek.value).toBeCloseTo(2.2, 6);
    expect(cheek.valueIed).toBeCloseTo(2.2, 6);
    expect(cheek.valueFaceW).toBeNull();
    const nose = valued(output, "NOSE-02.width");
    expect(nose.valueFaceW).toBeCloseTo(0.44 / 2.2, 6);
    const profile = valued(output, "SHAPE-01.width_profile");
    expect(profile.vector![0]).toBeCloseTo(1.7, 6);
    expect(profile.vector![1]).toBeCloseTo(2.2, 6);
    expect(profile.vectorFaceW![1]).toBeNull();
    expect(valued(output, "SHAPE-02.taper_cheek_jaw").value).toBeCloseTo(
      (2.2 - 1.6) / 2.2,
      6,
    );
    expect(valued(output, "EYE-01.ear_imgL").value).toBeCloseTo(0.32, 6);
    expect(valued(output, "EYE-06.gaze_offset_imgL").vector![0]).toBeCloseTo(0, 9);
    expect(valued(output, "EYE-06.gaze_offset_imgL").vector![1]).toBeCloseTo(0, 9);
    expect(valued(output, "EYE-02.canthal_tilt_imgL").value).toBeCloseTo(0, 6);
    expect(valued(output, "LIP-04.corner_angle_imgL").value).toBeCloseTo(0, 6);
    expect(valued(output, "FORE-02.width").state).toBe("estimated");
    expect(valued(output, "JAW-02.angle_proxy_imgL").state).toBe("estimated");
  });

  test("operand integrity: 비율 operand가 원천 관측과 일치", () => {
    const ratio = valued(output, "NOSE-03.mouth_nose_ratio");
    expect(ratio.numerator!.value).toBeCloseTo(
      valued(output, "LIP-01.width").value!,
      9,
    );
    expect(ratio.denominator!.value).toBeCloseTo(
      valued(output, "NOSE-02.width").value!,
      9,
    );
    expect(ratio.value).toBeCloseTo(0.7 / 0.44, 6);
    const hair = valued(output, "HAIR-03.side_coverage_imgL");
    expect(hair.value).toBe(0);
    expect(hair.denominator!.value).toBeGreaterThan(40);
    const rednessArea = valued(output, "SKIN-03.redness_area_ratio");
    expect(rednessArea.value).toBe(
      rednessArea.numerator!.value / rednessArea.denominator!.value,
    );
  });

  test("신뢰도 상한과 DERIVED min 전파 (이중 감쇠 없음)", () => {
    expect(valued(output, "NOSE-02.width").reliabilityIndex).toBeCloseTo(0.95, 9);
    expect(valued(output, "SKIN-01.lab_cheek").reliabilityIndex).toBeCloseTo(0.85, 9);
    expect(valued(output, "NOSE-03.mouth_nose_ratio").reliabilityIndex).toBeCloseTo(
      Math.min(
        valued(output, "LIP-01.width").reliabilityIndex,
        valued(output, "NOSE-02.width").reliabilityIndex,
      ),
      9,
    );
    expect(valued(output, "PROP-02.eye_width_mean").reliabilityIndex).toBeCloseTo(
      Math.min(
        valued(output, "PROP-02.eye_width_imgL").reliabilityIndex,
        valued(output, "PROP-02.eye_width_imgR").reliabilityIndex,
      ),
      9,
    );
  });

  test("비활성 범위 값 생성 금지: B/C/externalRef/SHAPE-05", () => {
    for (const id of [
      "EYE-05.canthal_tilt_ref",
      "JAW-04.chin_angle_ref",
      "GROOM-05.lip_color_ref",
    ]) {
      const obs = component(output, id);
      expect(obs.state).toBe("not_visible");
      expect(obs.reasons).toContain("external_ref_only");
      expect(obs.value).toBeNull();
    }
    const shape05 = output.observations.find((f) => f.featureId === "SHAPE-05")!;
    for (const obs of shape05.components) {
      expect(obs.state).toBe("not_applicable");
      expect(obs.label).toBeNull();
    }
    for (const feature of output.observations) {
      const def = FEATURE_DEFS.find((f) => f.featureId === feature.featureId)!;
      if (def.activation.group === "A") continue;
      for (const obs of feature.components) {
        expect(["measured", "estimated"]).not.toContain(obs.state);
      }
    }
  });
});

describe("L0 PR-2 측정 엔진 — 반례", () => {
  test("hard gate 실패: 전수 결측 구조 유지, 값 없음", () => {
    const output = measureFacialFeatures(
      syntheticInput({
        gate: {
          captureAllowed: false,
          hardReasons: [{ code: "pose_extreme", message: "자세" }],
          inPreferredZone: false,
          measurementReliability: 0.2,
        },
      }),
    );
    expect(output.observations.length).toBe(101);
    expect(component(output, "NOSE-02.width").state).toBe("unreliable");
    expect(component(output, "NOSE-02.width").reasons).toContain(
      "hard_gate:pose_extreme",
    );
    for (const feature of output.observations) {
      for (const obs of feature.components) {
        expect(["measured", "estimated"]).not.toContain(obs.state);
      }
    }
  });

  test("정규화 실패: landmark 부족·눈 중심 일치 시 대체 분모 없음", () => {
    const few = measureFacialFeatures(
      syntheticInput({ landmarks: syntheticLandmarks({}, 400) }),
    );
    expect(few.normalization.status).toBe("failed");
    expect(few.normalization.failureReason).toBe("insufficient_landmarks");
    expect(component(few, "NOSE-02.width").state).toBe("unreliable");

    const coincident = measureFacialFeatures(
      syntheticInput({
        landmarks: syntheticLandmarks({
          362: [-0.25, 0],
          263: [-0.75, 0],
        }),
      }),
    );
    expect(coincident.normalization.status).toBe("failed");
    expect(coincident.normalization.failureReason).toBe("ied_not_positive");
    expect(coincident.normalization.iedPx).toBeNull();
  });

  test("468점: 홍채 component만 결측, 나머지는 측정", () => {
    const output = measureFacialFeatures(
      syntheticInput({ landmarks: syntheticLandmarks({}, 468) }),
    );
    expect(component(output, "PROP-02.ipd_proxy").state).toBe("not_visible");
    expect(component(output, "EYE-06.gaze_offset_imgL").state).toBe("not_visible");
    expect(component(output, "EYE-06.gaze_offset_mean").state).toBe("not_visible");
    valued(output, "NOSE-02.width");
    valued(output, "PROP-02.inner_canthal_width");
  });

  test("거울 반전: imgL/imgR 교환, 각도 부호 보존", () => {
    const asymmetric = syntheticLandmarks({ 33: [-0.75, 0.05], 61: [-0.35, 0.92] });
    const normal = measureFacialFeatures(syntheticInput({ landmarks: asymmetric }));
    const tiltL = valued(normal, "EYE-02.canthal_tilt_imgL").value!;
    const cornerL = valued(normal, "LIP-04.corner_angle_imgL").value!;
    expect(tiltL).toBeGreaterThan(0);
    expect(cornerL).toBeGreaterThan(0);

    const mirrored = asymmetric.map((point) => ({ x: 1 - point.x, y: point.y }));
    const flipped = measureFacialFeatures(syntheticInput({ landmarks: mirrored }));
    expect(valued(flipped, "EYE-02.canthal_tilt_imgR").value).toBeCloseTo(tiltL, 6);
    expect(valued(flipped, "LIP-04.corner_angle_imgR").value).toBeCloseTo(cornerL, 6);
    expect(valued(flipped, "NOSE-03.mouth_nose_ratio").value).toBeCloseTo(
      valued(normal, "NOSE-03.mouth_nose_ratio").value!,
      6,
    );
  });

  test("poseClass cutoff: yaw 21°면 P-W 결측, P-H는 유지", () => {
    const input = syntheticInput();
    input.conditions = { ...input.conditions, yawDeg: 21 };
    const output = measureFacialFeatures(input);
    expect(component(output, "NOSE-02.width").state).toBe("unreliable");
    expect(component(output, "NOSE-03.mouth_nose_ratio").state).toBe("unreliable");
    valued(output, "PROP-06.nose_tip_y");
    valued(output, "SKIN-01.lab_cheek");
  });

  test("개구간 끝값 거부: 퇴화 턱 각도는 0/180 값을 만들지 않는다", () => {
    const output = measureFacialFeatures(
      syntheticInput({
        landmarks: syntheticLandmarks({ 172: [0, 1.35] }),
      }),
    );
    const chin = component(output, "SHAPE-03.chin_angle");
    expect(chin.state).toBe("unreliable");
    expect(chin.value).toBeNull();
  });

  test("부분 관측: 한쪽 ROI 실패 시 mean 결측 전파, 반대쪽 값 대체 금지", () => {
    const image = syntheticImage();
    // 이미지 왼쪽 절반을 과노출로 만들어 imgL 볼 ROI를 실패시킨다.
    for (let y = 0; y < IMAGE_H; y++) {
      for (let x = 0; x < IMAGE_W / 2; x++) {
        const i = (y * IMAGE_W + x) * 4;
        image.pixels[i] = 255;
        image.pixels[i + 1] = 255;
        image.pixels[i + 2] = 255;
      }
    }
    const output = measureFacialFeatures(syntheticInput({ image }));
    expect(component(output, "CHEEK-04.highlight_imgL").state).toBe("unreliable");
    valued(output, "CHEEK-04.highlight_imgR");
    expect(component(output, "CHEEK-04.highlight_mean").state).toBe("unreliable");
    expect(component(output, "CHEEK-04.highlight_mean").value).toBeNull();
  });

  test("프레임 밖 landmark: 해당 component만 결측", () => {
    const output = measureFacialFeatures(
      syntheticInput({
        landmarks: syntheticLandmarks({ 152: [0, 3.2] }),
      }),
    );
    expect(component(output, "PROP-06.menton_y").value).toBeNull();
    valued(output, "NOSE-02.width");
  });

  test("광대만 프레임 밖: faceWInIed null, valueFaceW 만들지 않음", () => {
    const output = measureFacialFeatures(
      syntheticInput({
        landmarks: syntheticLandmarks({ 234: [-2.6, 0.25] }),
      }),
    );
    expect(output.normalization.status).toBe("ok");
    expect(output.normalization.faceWInIed).toBeNull();
    const nose = valued(output, "NOSE-02.width");
    expect(nose.valueIed).not.toBeNull();
    expect(nose.valueFaceW).toBeNull();
    expect(component(output, "CHEEK-01.width").value).toBeNull();
  });

  test("PERI-04 segment 부분 잘림: unreliable 결측", () => {
    const output = measureFacialFeatures(
      syntheticInput({
        landmarks: syntheticLandmarks({
          33: [-2.2, 0], 133: [-1.7, 0], 362: [-1.2, 0], 263: [-0.7, 0],
          468: [-1.95, 0], 473: [-0.95, 0],
        }),
      }),
    );
    // 눈 중심이 왼쪽으로 이동해 imgL segment 일부가 프레임 밖이다.
    expect(component(output, "PERI-04.texture_imgL").value).toBeNull();
  });

  test("프레임 밖 홍채: EYE-06 결측", () => {
    const output = measureFacialFeatures(
      syntheticInput({
        landmarks: syntheticLandmarks({ 468: [-2.6, 0] }),
      }),
    );
    expect(component(output, "EYE-06.gaze_offset_imgL").value).toBeNull();
    expect(component(output, "EYE-06.gaze_offset_imgL").vector).toBeNull();
  });

  test("DERIVED valued 관측은 교차공분산 부재 사유를 기록", () => {
    const output = measureFacialFeatures(syntheticInput());
    expect(valued(output, "NOSE-03.mouth_nose_ratio").reasons).toContain(
      "uncertainty_cross_covariance_unavailable",
    );
    expect(valued(output, "PROP-02.eye_width_mean").reasons).toContain(
      "uncertainty_cross_covariance_unavailable",
    );
  });

  test("입력 계약 위반은 throw (픽셀 길이·snapshot 모순)", () => {
    const bad = syntheticInput();
    bad.image = { width: 10, height: 10, pixels: new Uint8ClampedArray(4) };
    expect(() => measureFacialFeatures(bad)).toThrow();
    const inconsistent = syntheticInput();
    inconsistent.conditions = { ...inconsistent.conditions, faceCount: 2 };
    expect(() => measureFacialFeatures(inconsistent)).toThrow();
  });
});
