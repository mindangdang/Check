// CSP 회귀 테스트: MediaPipe embind 런타임이 Function 생성자를 쓰므로
// script-src에 'unsafe-eval'이 없으면 모델 초기화가 정책 차단으로
// 실패한다 (2026-12-25 맥 실기기 보고 + 헤드리스 Chrome 재현:
// directive=script-src, blockedURI=eval, source=blob 로더).
// 완화는 그 한 항목으로 한정하고 나머지는 조인 상태를 고정한다.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CSP, securityHeaders } from "../standalone/headers";

function directive(name: string): string {
  const found = CSP.split("; ")
    .map((d) => d.trim())
    .find((d) => d === name || d.startsWith(name + " "));
  if (!found) throw new Error(`directive missing: ${name}`);
  return found;
}

describe("CSP (MediaPipe model runtime)", () => {
  test("script-src는 embind Function 생성자용 unsafe-eval을 포함한다", () => {
    const scriptSrc = directive("script-src");
    expect(scriptSrc).toContain("'unsafe-eval'");
    expect(scriptSrc).toContain("'wasm-unsafe-eval'");
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain("blob:");
  });

  test("스크립트 출처는 self/blob만, 인라인·외부 CDN은 허용하지 않는다", () => {
    const scriptSrc = directive("script-src");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toMatch(/https?:/);
    expect(CSP).not.toContain("jsdelivr");
    expect(CSP).not.toContain("unpkg");
  });

  test("나머지 directive는 조인 상태를 유지한다", () => {
    expect(directive("default-src")).toBe("default-src 'self'");
    expect(directive("object-src")).toBe("object-src 'none'");
    expect(directive("frame-ancestors")).toBe("frame-ancestors 'none'");
    expect(directive("base-uri")).toBe("base-uri 'self'");
    expect(directive("worker-src")).toBe("worker-src 'self' blob:");
    expect(securityHeaders()["content-security-policy"]).toBe(CSP);
    expect(securityHeaders()["permissions-policy"]).toContain("camera=(self)");
  });

  test("모델 로더는 CDN fallback 없이 번들 자산만 쓴다", () => {
    const src = readFileSync(
      new URL("../client/src/face/faceMesh.ts", import.meta.url),
      "utf8",
    );
    // 주석의 과거 설명을 제외한 코드에 CDN URL이 없어야 한다
    const code = src
      .split("\n")
      .filter((line) => !line.trim().startsWith("*"))
      .join("\n");
    expect(code).not.toContain("cdn.jsdelivr.net");
    expect(code).not.toContain("unpkg.com");
    expect(code).toContain("bundledAssets()");
  });

  test("자산 URL은 절대 경로로 고정된다 (SPA fallback HTML 오인 방지)", () => {
    // publicPath가 없으면 file import가 "./<파일명>"이 되어 문서 루트
    // 기준으로 풀리고, wasm fetch가 index.html을 받아 magic word
    // 오류로 실패한다 (2026-12-25 헤드리스 재현).
    const build = readFileSync(
      new URL("../standalone/client-build.ts", import.meta.url),
      "utf8",
    );
    expect(build).toContain('publicPath: "/"');
  });
});
