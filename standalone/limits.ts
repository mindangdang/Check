// 요청 크기·속도 제한 (SEC-04/SEC-05).
//
// 인메모리 sliding-window 카운터다. Primary 배포(Railway 단일 프로세스,
// SQLite 파일 격리 전제)에서는 프로세스 내 카운터가 곧 전역 카운터다.
// Vercel staging은 인스턴스별 카운터라 캡이 인스턴스 수만큼 느슨해지는
// 한계가 있으며, 그래서 Vercel은 staging 전용이다 (RT-02).
// 키는 사용자 id 또는 IP이며, 맵이 무한히 자라지 않도록 만료 키를
// 주기적으로 청소하고 키 수 상한을 둔다.

export interface RateLimitResult {
  allowed: boolean;
  /** 거부 시 재시도까지 남은 초 (Retry-After) */
  retryAfterSeconds: number;
  remaining: number;
}

const MAX_KEYS = 50_000;

export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();
  private lastSweep = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** 기록하지 않고 허용 여부만 본다. */
  peek(key: string, now = Date.now()): RateLimitResult {
    const recent = this.prune(key, now);
    if (recent.length >= this.limit) {
      const retryMs = recent[0]! + this.windowMs - now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryMs / 1000)),
        remaining: 0,
      };
    }
    return { allowed: true, retryAfterSeconds: 0, remaining: this.limit - recent.length };
  }

  /** 허용되면 기록하고 true, 상한 초과면 기록 없이 false. */
  check(key: string, now = Date.now()): RateLimitResult {
    const result = this.peek(key, now);
    if (!result.allowed) return result;
    this.sweep(now);
    if (this.hits.size >= MAX_KEYS && !this.hits.has(key)) {
      // 키 폭주 시 신규 키를 거부해 메모리 상한을 지킨다 (fail-closed).
      return { allowed: false, retryAfterSeconds: 60, remaining: 0 };
    }
    const recent = this.hits.get(key) ?? [];
    recent.push(now);
    this.hits.set(key, recent);
    return { ...result, remaining: result.remaining - 1 };
  }

  private prune(key: string, now: number): number[] {
    const recent = (this.hits.get(key) ?? []).filter(
      (t) => now - t < this.windowMs,
    );
    if (recent.length === 0) this.hits.delete(key);
    else this.hits.set(key, recent);
    return recent;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const key of [...this.hits.keys()]) this.prune(key, now);
  }
}

function envInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export interface ActionLimits {
  /** rate limit 카운터를 공유하는 버킷 (액션별 분리로 상한이 곱해지지 않게) */
  bucket: string;
  bodyBytes: number;
  /** 분당 사용자 상한 */
  perUserPerMinute: number;
  /** 분당 IP 상한 */
  perIpPerMinute: number;
}

const KB = 1024;
const MB = 1024 * KB;

/**
 * 액션별 본문 상한. 기본 256KB면 파생 feature payload에 충분하고,
 * 실험 batch·Vision 이미지만 더 크게 연다. Vision은 이미지 3장
 * (각 base64 최대 2,000,000자, actions 스키마) + 메타데이터 기준이다.
 */
export function limitsForAction(
  name: string,
  env: Record<string, string | undefined>,
): ActionLimits {
  if (name === "compareLongTerm") {
    // VLM 1회 호출. Vision과 같은 비용 캡 버킷을 쓴다.
    return {
      bucket: "vision",
      bodyBytes: 64 * KB,
      perUserPerMinute: envInt(env, "VISION_RATE_PER_MINUTE", 6),
      perIpPerMinute: envInt(env, "VISION_IP_RATE_PER_MINUTE", 12),
    };
  }
  if (
    name === "registerLongTermPhoto" ||
    name === "replaceLongTermPhoto" ||
    name === "importCanonicalArtifact"
  ) {
    return { bucket: "write", bodyBytes: 2 * MB, perUserPerMinute: 30, perIpPerMinute: 90 };
  }
  if (name === "analyzeStyleVision" || name === "analyzeContent") {
    return {
      bucket: "vision",
      bodyBytes: 7 * MB,
      perUserPerMinute: envInt(env, "VISION_RATE_PER_MINUTE", 6),
      perIpPerMinute: envInt(env, "VISION_IP_RATE_PER_MINUTE", 12),
    };
  }
  if (
    name === "saveExperimentMeasurements" ||
    name === "saveExperimentPair" ||
    name === "saveCheck" || name === "evaluateCheck"
  ) {
    return { bucket: "write", bodyBytes: 1 * MB, perUserPerMinute: 60, perIpPerMinute: 180 };
  }
  if (name === "exportChecks" || name === "exportExperiments") {
    return { bucket: "export", bodyBytes: 16 * KB, perUserPerMinute: 10, perIpPerMinute: 30 };
  }
  if (
    name === "resetChecks" ||
    name === "deleteExperiments" ||
    name === "deleteCheck" ||
    name === "deletePreferences"
  ) {
    return { bucket: "destructive", bodyBytes: 16 * KB, perUserPerMinute: 20, perIpPerMinute: 60 };
  }
  return {
    bucket: "general",
    bodyBytes: 256 * KB,
    perUserPerMinute: envInt(env, "RATE_LIMIT_PER_MINUTE", 120),
    perIpPerMinute: envInt(env, "RATE_LIMIT_IP_PER_MINUTE", 300),
  };
}

/**
 * 클라이언트 IP. 프록시 헤더는 신뢰할 수 있는 플랫폼 뒤에서만 읽는다
 * (TRUST_PROXY=1 명시, 또는 Vercel/Railway 신호). Bun 서버는
 * server.requestIP 결과를 x-client-ip로 덮어써 전달한다 (server.ts).
 */
export function clientIp(
  req: Request,
  env: Record<string, string | undefined>,
): string {
  const direct = req.headers.get("x-client-ip");
  if (direct) return direct;
  const trustProxy =
    env.TRUST_PROXY === "1" || Boolean(env.VERCEL) || Boolean(env.RAILWAY_ENVIRONMENT);
  if (trustProxy) {
    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) return forwarded.split(",")[0]!.trim() || "unknown";
    const real = req.headers.get("x-real-ip");
    if (real) return real;
  }
  return "unknown";
}

/** 본문을 상한까지만 읽는다. 초과 시 null (호출자는 413). */
export async function readBodyWithLimit(
  req: Request,
  maxBytes: number,
): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}
