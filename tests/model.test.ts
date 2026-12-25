// 모델 로딩 상태 머신·실패 분류·사진 입력 형식 판별 synthetic 테스트.
// 실제 모바일 브라우저/공유 페이지 검증이 아니다 — 실기기 절차는
// docs/RUNTIME-COMPAT.md 참조.
import { describe, expect, test } from "bun:test";
import {
  buildLocateFile,
  classifyModelFailure,
  createSingleFlight,
  guidanceForFailure,
  normalizeBundledAssetUrl,
  stageForFile,
  stateForFailure,
  stateForStage,
} from "../client/src/face/modelCore";
import {
  MAX_IMAGE_FILE_BYTES,
  decodeFailureMessage,
  loadImageFileWithInfo,
  sniffImageFormat,
} from "../client/src/face/imageFile";
import {
  classifyCameraError,
  type CameraEnvironment,
} from "../client/src/camera";

describe("model stage mapping", () => {
  test("locateFile 파일명으로 단계를 구분한다", () => {
    expect(stageForFile("face_mesh.js")).toBe("runtime-script");
    expect(stageForFile("face_mesh_solution_simd_wasm_bin.js")).toBe("wasm-loader");
    expect(stageForFile("face_mesh_solution_wasm_bin.wasm")).toBe("wasm-binary");
    expect(stageForFile("face_mesh_solution_packed_assets.data")).toBe("packed-assets");
    expect(stageForFile("face_mesh_solution_packed_assets_loader.js")).toBe("packed-assets");
    expect(stageForFile("face_mesh.binarypb")).toBe("graph");
    expect(stageForFile("something-else.bin")).toBe("unknown");
  });

  test("단계→상태, 실패종류→상태 매핑", () => {
    expect(stateForStage("runtime-script")).toBe("LOADING_RUNTIME");
    expect(stateForStage("wasm-binary")).toBe("LOADING_ASSETS");
    expect(stateForStage("backend-init")).toBe("INITIALIZING_BACKEND");
    expect(stateForFailure("network")).toBe("FAILED_NETWORK");
    expect(stateForFailure("policy")).toBe("FAILED_POLICY");
    expect(stateForFailure("timeout")).toBe("FAILED_TIMEOUT");
    expect(stateForFailure("unsupported")).toBe("UNSUPPORTED");
    expect(stateForFailure("runtime")).toBe("FAILED_RUNTIME");
  });
});

describe("model failure classification", () => {
  const base = {
    stage: "wasm-binary" as const,
    message: "",
    timedOut: false,
    cspViolationObserved: false,
    wasmSupported: true,
  };

  test("CSP 위반 관측 시 정책 차단으로 분류한다", () => {
    expect(
      classifyModelFailure({ ...base, cspViolationObserved: true, message: "x" }),
    ).toBe("policy");
  });

  test("CSP 오류 메시지 패턴도 정책 차단이다", () => {
    expect(
      classifyModelFailure({
        ...base,
        message: "Refused to compile or instantiate WebAssembly module because 'unsafe-eval' is not an allowed source",
      }),
    ).toBe("policy");
  });

  test("timeout은 FAILED_TIMEOUT 경로다", () => {
    expect(classifyModelFailure({ ...base, timedOut: true })).toBe("timeout");
  });

  test("WebAssembly 미지원은 unsupported다", () => {
    expect(classifyModelFailure({ ...base, wasmSupported: false })).toBe("unsupported");
  });

  test("스크립트 로딩 실패는 network다 (CDN primary 실패 → fallback 대상)", () => {
    expect(
      classifyModelFailure({
        ...base,
        stage: "runtime-script",
        message: "script load failed: https://cdn.jsdelivr.net/...",
      }),
    ).toBe("network");
  });

  test("WASM 리소스 fetch 실패는 network다", () => {
    expect(
      classifyModelFailure({ ...base, message: "Failed to fetch" }),
    ).toBe("network");
  });

  test("추론 단계 실패는 inference로 구분한다", () => {
    expect(
      classifyModelFailure({ ...base, stage: "inference", message: "send failed" }),
    ).toBe("inference");
  });

  test("근거 없는 초기화 실패는 runtime으로 두고 단정하지 않는다", () => {
    expect(
      classifyModelFailure({ ...base, stage: "backend-init", message: "abort" }),
    ).toBe("runtime");
  });

  test("실패 종류마다 복구 안내와 재시도 가능 여부가 다르다", () => {
    expect(guidanceForFailure("network", "runtime-script").retryable).toBe(true);
    expect(guidanceForFailure("policy", "wasm-binary").body).toContain("다른 브라우저");
    expect(guidanceForFailure("unsupported", "unknown").retryable).toBe(false);
    // 사진 보관 안내가 재시도 가능한 실패에 포함된다
    expect(guidanceForFailure("timeout", "backend-init").body).toContain("사진은 보관 중");
  });
});

describe("locateFile resource mapping", () => {
  const bundled = {
    "face_mesh_solution_simd_wasm_bin.wasm": "./assets/simd-abc.wasm",
    "face_mesh.binarypb": "./assets/graph-def.binarypb",
  };

  test("번들 자산이 있으면 same-origin URL을 쓴다", () => {
    const locate = buildLocateFile(bundled, null);
    expect(locate("face_mesh_solution_simd_wasm_bin.wasm")).toBe("./assets/simd-abc.wasm");
    expect(locate("face_mesh.binarypb")).toBe("./assets/graph-def.binarypb");
  });

  test("번들에 없는 파일은 CDN fallback 베이스로 간다", () => {
    const locate = buildLocateFile(
      bundled,
      "https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@0.4.1633559619/",
    );
    expect(locate("face_mesh_solution_wasm_bin.wasm")).toBe(
      "https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@0.4.1633559619/face_mesh_solution_wasm_bin.wasm",
    );
    // 번들 우선순위가 CDN보다 높다
    expect(locate("face_mesh.binarypb")).toBe("./assets/graph-def.binarypb");
  });
});

describe("single-flight model init", () => {
  test("동시 초기화 요청은 한 번만 실행된다", async () => {
    let calls = 0;
    const flight = createSingleFlight(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return "ready";
    });
    const [a, b, c] = await Promise.all([flight.run(), flight.run(), flight.run()]);
    expect(calls).toBe(1);
    expect([a, b, c]).toEqual(["ready", "ready", "ready"]);
    // 성공 결과는 캐시된다
    expect(await flight.run()).toBe("ready");
    expect(calls).toBe(1);
  });

  test("초기화 실패 후 재시도가 가능하다 (사진 유지 재분석 경로)", async () => {
    let calls = 0;
    const flight = createSingleFlight(async () => {
      calls++;
      if (calls === 1) throw new Error("network down");
      return "ready";
    });
    await expect(flight.run()).rejects.toThrow("network down");
    expect(flight.started()).toBe(false);
    expect(await flight.run()).toBe("ready");
    expect(calls).toBe(2);
  });
});

describe("image format sniffing", () => {
  test("JPEG/PNG/GIF/WebP를 판별한다", () => {
    expect(sniffImageFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(sniffImageFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBe("png");
    expect(sniffImageFormat(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBe("gif");
    expect(
      sniffImageFormat(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
      ),
    ).toBe("webp");
  });

  test("iPhone HEIC/HEIF 브랜드를 판별한다", () => {
    const heic = new Uint8Array(16);
    heic.set([0, 0, 0, 24], 0);
    heic.set([... "ftypheic"].map((c) => c.charCodeAt(0)), 4);
    expect(sniffImageFormat(heic)).toBe("heic");
    const heif = new Uint8Array(16);
    heif.set([... "ftypmif1"].map((c) => c.charCodeAt(0)), 4);
    expect(sniffImageFormat(heif)).toBe("heif");
    expect(decodeFailureMessage("heic")).toContain("HEIC");
    expect(decodeFailureMessage("unknown")).toContain("JPG");
  });

  test("알 수 없는 바이트는 unknown이다", () => {
    expect(sniffImageFormat(new Uint8Array([1, 2, 3]))).toBe("unknown");
    expect(sniffImageFormat(new Uint8Array([]))).toBe("unknown");
  });
});

describe("camera/model independence", () => {
  const kakaoEnv: CameraEnvironment = {
    browser: "KakaoTalk in-app",
    os: "iOS",
    isKakaoInApp: true,
    isIOS: true,
    coarsePointer: true,
    secureContext: true,
    inIframe: true,
    mediaDevicesSupported: true,
    permissionsApiSupported: false,
    policyAllowsCamera: false,
  };

  test("카메라 정책 차단이어도 사진 경로 안내가 나온다 (모델과 무관)", () => {
    const info = classifyCameraError("NotAllowedError", kakaoEnv, null);
    expect(info.state).toBe("HOST_POLICY_BLOCKED");
    expect(info.body).toContain("카메라 앱 촬영");
  });

  test("카메라 API 미지원 환경에서도 사진 check 안내가 나온다", () => {
    const info = classifyCameraError(
      "",
      { ...kakaoEnv, mediaDevicesSupported: false },
      null,
    );
    expect(info.state).toBe("UNSUPPORTED_BROWSER");
    expect(info.body).toContain("사진으로 check");
  });

  test("permissionsPolicy API 미지원(null)을 권한 거부로 해석하지 않는다", () => {
    const info = classifyCameraError(
      "NotAllowedError",
      { ...kakaoEnv, isKakaoInApp: false, browser: "Chrome iOS", policyAllowsCamera: null },
      null,
    );
    expect(info.state).toBe("PERMISSION_DENIED");
    expect(info.policyBlocked).toBe(false);
  });
});

describe("release readiness: single-flight reset·이미지 상한", () => {
  test("진행 중 reset은 병렬 초기화를 만들지 않는다", async () => {
    let calls = 0;
    let release: (v: number) => void = () => undefined;
    const flight = createSingleFlight(() => {
      calls++;
      return new Promise<number>((resolve) => { release = resolve; });
    });
    const first = flight.run();
    flight.reset();
    const second = flight.run();
    expect(calls).toBe(1);
    release(7);
    expect(await first).toBe(7);
    expect(await second).toBe(7);
    flight.reset();
    const third = flight.run();
    expect(calls).toBe(2);
    release(8);
    expect(await third).toBe(8);
  });
  test("factory 동기 throw도 재시도 가능한 rejection이다", async () => {
    let calls = 0;
    const flight = createSingleFlight(async () => {
      calls++;
      if (calls === 1) throw new Error("sync-ish failure");
      return calls;
    });
    await expect(flight.run()).rejects.toThrow("sync-ish failure");
    expect(await flight.run()).toBe(2);
  });
  test("상한 초과 파일은 디코딩 전에 거부된다", async () => {
    const big = new File(
      [new Uint8Array(MAX_IMAGE_FILE_BYTES + 1)],
      "big.jpg",
      { type: "image/jpeg" },
    );
    await expect(loadImageFileWithInfo(big)).rejects.toThrow("image decode failed");
  });
});

describe("bundled asset URL normalization", () => {
  test("루트 경로 번들 자산을 /assets/로 보정한다 (Bun 1.3.10)", () => {
    expect(normalizeBundledAssetUrl("/face_mesh_solution_simd_wasm_bin-abc.wasm"))
      .toBe("/assets/face_mesh_solution_simd_wasm_bin-abc.wasm");
    expect(normalizeBundledAssetUrl("./face_mesh-abc.binarypb"))
      .toBe("/assets/face_mesh-abc.binarypb");
    expect(normalizeBundledAssetUrl("face_mesh_solution_packed_assets-abc.data"))
      .toBe("/assets/face_mesh_solution_packed_assets-abc.data");
  });
  test("이미 /assets/면 유지한다 (Bun 1.4.4)", () => {
    expect(normalizeBundledAssetUrl("/assets/face_mesh-abc.wasm"))
      .toBe("/assets/face_mesh-abc.wasm");
  });
  test("외부 URL·blob·data는 그대로 둔다", () => {
    expect(normalizeBundledAssetUrl("https://cdn.example.com/face_mesh.wasm"))
      .toBe("https://cdn.example.com/face_mesh.wasm");
    expect(normalizeBundledAssetUrl("//cdn.example.com/face_mesh.wasm"))
      .toBe("//cdn.example.com/face_mesh.wasm");
    expect(normalizeBundledAssetUrl("blob:https://example.com/1234"))
      .toBe("blob:https://example.com/1234");
    expect(normalizeBundledAssetUrl("data:application/wasm;base64,AAAA"))
      .toBe("data:application/wasm;base64,AAAA");
  });
});
