// Analytics 클라이언트 sink 연결 (최소 구현).
//
// 이벤트는 보내기 전에 shared/production.ts sanitize를 거친다: allowlist
// 이벤트 + enum/구간 props만 남고 PII·자유 텍스트·사진·토큰은 어떤
// 경로로도 전송되지 않는다. 서버(/api/analytics)도 같은 sanitize를
// 다시 적용해 구조화 로그만 남긴다 (이중 방어).
// 전송 실패는 조용히 버린다 — 분석·공유 흐름을 막지 않는다.
// config.js의 analyticsEnabled=false(ANALYTICS_ENABLED=0)면 보내지 않는다.

import {
  sanitizeAnalyticsEvent,
  type AnalyticsEventName,
  type SanitizedAnalyticsEvent,
} from "../../server/src/shared/production";

export type { AnalyticsEventName };

function analyticsEnabled(): boolean {
  const config = (
    globalThis as { __OEMO_CONFIG__?: { analyticsEnabled?: boolean } }
  ).__OEMO_CONFIG__;
  // config가 없는 환경(플랫폼 내장)에서는 sink가 없으므로 보내지 않는다.
  return config?.analyticsEnabled === true;
}

function platform(): "ios" | "android" | "desktop" | "unknown" {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  if (/Macintosh|Windows|Linux/i.test(ua)) return "desktop";
  return "unknown";
}

/**
 * sanitize된 이벤트 1건을 fire-and-forget으로 보낸다.
 * props에 score를 넣으면 구간(scoreBand)으로만 변환돼 전송된다.
 */
export function trackAnalytics(
  event: AnalyticsEventName,
  props: Record<string, unknown> = {},
): void {
  try {
    if (!analyticsEnabled()) return;
    const sanitized: SanitizedAnalyticsEvent | null = sanitizeAnalyticsEvent({
      event,
      occurredAt: Date.now(),
      props: { platform: platform(), ...props },
    });
    if (!sanitized) return;
    void fetch("/api/analytics", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: sanitized.event,
        occurredAt: sanitized.occurredAtMinute,
        props: sanitized.props,
      }),
      keepalive: true,
    }).catch(() => {
      /* analytics 실패는 사용자 흐름과 무관하다 */
    });
  } catch {
    /* 동일 */
  }
}
