// 보안 헤더 (앱 핸들러와 Vercel 빌드 스크립트 공용, 의존성 없음).
//
// CSP는 MediaPipe WASM 실행에 필요한 최소 구성이다. blob:은 로더 JS를
// blob URL로 제공하는 기존 faceMesh.ts 구조 때문이다. 외부 CDN
// fallback(jsdelivr/unpkg)은 독립 배포에서 제거 대상이므로 허용하지
// 않는다 — 번들 자산이 same-origin으로 배포되므로 필요 없다
// (docs/MIGRATION.md).

export const CSP = [
  "default-src 'self'",
  "script-src 'self' blob: 'wasm-unsafe-eval'",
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
