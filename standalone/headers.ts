// 보안 헤더 (앱 핸들러와 Vercel 빌드 스크립트 공용, 의존성 없음).
//
// CSP는 MediaPipe WASM 실행에 필요한 최소 구성이다. blob:은 로더 JS를
// blob URL로 제공하는 기존 faceMesh.ts 구조 때문이다. 모델 자산은
// same-origin 번들만 사용한다(CDN fallback 제거됨).
//
// 'unsafe-eval'은 필수다: @mediapipe/face_mesh의 Emscripten embind
// 런타임(face_mesh_solution_*_wasm_bin.js)이 createNamedFunction /
// craftInvokerFunction에서 Function 생성자로 invoker를 만들기 때문에,
// 없으면 script-src 위반(blockedURI=eval)으로 모델 초기화가 실패한다
// (2026-12-25 헤드리스 Chrome 재현으로 확정). 대안 검토:
// - blob Worker: 생성 문서의 CSP를 상속해 같은 차단이 발생한다.
// - same-origin Worker 파일 + 전용 CSP 헤더: 모델 전체를 Worker로
//   옮기는 대규모 변경(OffscreenCanvas 등)이라 출시 전 범위 밖.
// - 벤더 로더 텍스트 패치: minified embind 내부 구현에 결합돼
//   버전 업그레이드 시 깨진다.
// 완화는 script-src의 eval 허용만으로 한정하고, 스크립트 출처는
// 'self'/blob:으로 유지하며 인라인 스크립트는 허용하지 않는다.

export const CSP = [
  "default-src 'self'",
  "script-src 'self' blob: 'wasm-unsafe-eval' 'unsafe-eval'",
  // connect-src의 supabase.co는 로그인 페이지의 매직링크 요청용이다.
  "connect-src 'self' blob: data: https://*.supabase.co",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function securityHeaders(): Record<string, string> {
  return {
    "content-security-policy": CSP,
    "permissions-policy": "camera=(self), microphone=(), geolocation=()",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "x-frame-options": "DENY",
  };
}
