// 카메라/UX 순수 로직 회귀 테스트 (CAM-02 고아 스트림, 오류 구분,
// 개발자 게이트, 저장 실패 문구). 실기기 카메라 검증이 아니다.
import { describe, expect, test } from "bun:test";
import {
  acquireCameraStream,
  classifyCameraError,
  describeSaveFailure,
  isDeveloperToolsEnabled,
  isRetryableConstraintError,
  kakaoExternalBrowserUrl,
  stopMediaStream,
  type CameraEnvironment,
} from "../client/src/camera";

const env = (over: Partial<CameraEnvironment> = {}): CameraEnvironment => ({
  browser: "Chrome",
  os: "Android",
  isKakaoInApp: false,
  isIOS: false,
  coarsePointer: true,
  secureContext: true,
  inIframe: false,
  mediaDevicesSupported: true,
  permissionsApiSupported: true,
  policyAllowsCamera: true,
  ...over,
});

function fakeStream() {
  const track = {
    stopped: 0,
    stop() {
      this.stopped++;
    },
  };
  return {
    track,
    stream: { getTracks: () => [track] } as unknown as MediaStream,
  };
}

const namedError = (name: string) => {
  const e = new Error(name);
  e.name = name;
  return e;
};

describe("CAM-02: 타임아웃 후 늦은 스트림 정리", () => {
  test("타임아웃 뒤 도착한 스트림은 즉시 stop되고 재요청하지 않는다", async () => {
    const { stream, track } = fakeStream();
    let calls = 0;
    let resolveLate!: (s: MediaStream) => void;
    const gum = () => {
      calls++;
      return new Promise<MediaStream>((resolve) => {
        resolveLate = resolve;
      });
    };
    await expect(
      acquireCameraStream(gum, [{ video: true }, { video: true }], 20),
    ).rejects.toMatchObject({ name: "CameraTimeoutError" });
    expect(calls).toBe(1); // 병렬 재요청 없음
    resolveLate(stream); // 사용자가 뒤늦게 허용
    await new Promise((r) => setTimeout(r, 0));
    expect(track.stopped).toBe(1); // 고아 스트림 없음
  });

  test("정상 도착한 스트림은 stop되지 않는다", async () => {
    const { stream, track } = fakeStream();
    const got = await acquireCameraStream(async () => stream, [{ video: true }], 1000);
    expect(got).toBe(stream);
    expect(track.stopped).toBe(0);
  });

  test("닫힌 뒤(gen 무효) 도착한 스트림은 stop된다", async () => {
    const { stream, track } = fakeStream();
    let current = true;
    let resolveLate!: (s: MediaStream) => void;
    const gum = () =>
      new Promise<MediaStream>((resolve) => {
        resolveLate = resolve;
      });
    const pending = acquireCameraStream(gum, [{ video: true }], 1000, () => current);
    current = false; // 사용자가 화면을 닫음
    resolveLate(stream);
    await pending.catch(() => undefined);
    expect(track.stopped).toBe(1);
  });

  test("Overconstrained만 제약 완화 재시도, 권한 거부·사용 중은 재요청 없음", async () => {
    const { stream } = fakeStream();
    let calls = 0;
    const gum = async () => {
      calls++;
      if (calls === 1) throw namedError("OverconstrainedError");
      return stream;
    };
    const got = await acquireCameraStream(
      gum,
      [{ video: { width: { exact: 9999 } } }, { video: true }],
      1000,
    );
    expect(got).toBe(stream);
    expect(calls).toBe(2);

    for (const name of ["NotAllowedError", "NotReadableError", "NotFoundError"]) {
      let n = 0;
      await expect(
        acquireCameraStream(
          async () => {
            n++;
            throw namedError(name);
          },
          [{ video: true }, { video: true }, { video: true }],
          1000,
        ),
      ).rejects.toMatchObject({ name });
      expect(n).toBe(1);
    }
    expect(isRetryableConstraintError("OverconstrainedError")).toBe(true);
    expect(isRetryableConstraintError("CameraTimeoutError")).toBe(false);
  });

  test("stopMediaStream은 null과 이미 꺼진 트랙에도 안전하다", () => {
    expect(() => stopMediaStream(null)).not.toThrow();
    expect(() => stopMediaStream(undefined)).not.toThrow();
    const bad = {
      getTracks: () => [
        {
          stop() {
            throw new Error("already ended");
          },
        },
      ],
    };
    expect(() => stopMediaStream(bad)).not.toThrow();
  });
});

describe("카메라 오류 구분", () => {
  test("권한 거부 / 사용 중 / 미지원 / 타임아웃 / 없음이 구분된다", () => {
    expect(classifyCameraError("NotAllowedError", env(), "denied").reason).toBe(
      "permission",
    );
    expect(classifyCameraError("NotReadableError", env(), null).reason).toBe(
      "in-use",
    );
    expect(
      classifyCameraError("", env({ mediaDevicesSupported: false }), null).reason,
    ).toBe("unsupported");
    expect(classifyCameraError("CameraTimeoutError", env(), null).reason).toBe(
      "timeout",
    );
    expect(classifyCameraError("NotFoundError", env(), null).reason).toBe(
      "not-found",
    );
    expect(
      classifyCameraError(
        "NotAllowedError",
        env({ policyAllowsCamera: false }),
        null,
      ).reason,
    ).toBe("policy");
  });

  test("카카오톡 타임아웃·미지원 안내는 외부 브라우저/사진 경로를 제시한다", () => {
    const kakao = env({ isKakaoInApp: true });
    expect(classifyCameraError("CameraTimeoutError", kakao, null).body).toContain(
      "다른 브라우저",
    );
    expect(
      classifyCameraError("", env({ isKakaoInApp: true, secureContext: false }), null)
        .body,
    ).toContain("다른 브라우저");
  });
});

describe("카카오톡 외부 브라우저 딥링크", () => {
  test("URL을 인코딩해 openExternal 스킴을 만든다", () => {
    expect(kakaoExternalBrowserUrl("https://example.com/a?b=1&c=2")).toBe(
      "kakaotalk://web/openExternal?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1%26c%3D2",
    );
  });
});

describe("개발자 평가 production 게이트", () => {
  const prod = {
    config: { staging: false, authMode: "jwt" },
    search: "",
    hostname: "check.example.com",
    storedOptIn: false,
  };
  test("production에서는 숨긴다", () => {
    expect(isDeveloperToolsEnabled(prod)).toBe(false);
    expect(isDeveloperToolsEnabled({ ...prod, config: undefined })).toBe(false);
  });
  test("staging·로컬·?dev=1·저장된 옵트인에서는 연다", () => {
    expect(
      isDeveloperToolsEnabled({ ...prod, config: { staging: true } }),
    ).toBe(true);
    expect(isDeveloperToolsEnabled({ ...prod, hostname: "localhost" })).toBe(true);
    expect(isDeveloperToolsEnabled({ ...prod, search: "?dev=1" })).toBe(true);
    expect(isDeveloperToolsEnabled({ ...prod, storedOptIn: true })).toBe(true);
  });
  test("?dev=0은 옵트인보다 우선해 닫는다", () => {
    expect(
      isDeveloperToolsEnabled({ ...prod, search: "?dev=0", storedOptIn: true }),
    ).toBe(false);
  });
});

describe("저장 실패 vs 분석 성공 구분", () => {
  test("모든 문구가 분석 완료를 먼저 알리고 원문을 노출하지 않는다", () => {
    for (const msg of [
      "Failed to fetch",
      "FORBIDDEN: owner only",
      "request timeout",
      "db exploded at /srv/secret.db",
      "",
    ]) {
      const out = describeSaveFailure(msg);
      expect(out).toContain("분석은 완료됐어요");
      expect(out).not.toContain("secret");
      expect(out).not.toContain("FORBIDDEN");
    }
    expect(describeSaveFailure("Failed to fetch")).toContain("네트워크");
    expect(describeSaveFailure("FORBIDDEN")).toContain("권한");
  });
});
