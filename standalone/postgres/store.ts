import { randomUUID } from "node:crypto";
import type { EvaluationSnapshot } from "../../server/src/shared/scoringVNext";
import type { ContentResult, VisionUsage } from "../../server/src/shared/viral";
import type { VisionConfig } from "../vision";
import { usageConfigForVision } from "../usage";
import { validPostgresConfig } from "../runtime-config";
import { records } from "./records";

type Env = Record<string, string | undefined>;
type State = { version: number; epoch: number };
type Preview = {
  id: string;
  revision: number | null;
  payloadHash: string;
  evaluation: EvaluationSnapshot;
  settled?: { evaluation: EvaluationSnapshot; result: ContentResult };
};
type Reservation = { key: string; claim: string };
type Status = "running" | "completed" | "failed" | "cancelled" | "uncertain";

const errors: Record<string, string> = {
  TRIAL_USED: "TRIAL_USED: 무료 AI 체험을 이미 사용했어요.",
  STALE: "SNAPSHOT_CHANGED: 평가 기록이나 동의가 변경됐어요. 새로고침해주세요.",
  CONFLICT: "IDEMPOTENCY_CONFLICT: 동일한 식별자에 다른 요청이 있어요.",
  RATE_LIMIT: "VISION_RATE_LIMITED: AI 분석 사용 한도에 도달했어요.",
  RUNNING: "ANALYSIS_PENDING: 분석이 진행 중이에요. 잠시 후 결과를 확인해주세요.",
  UNCERTAIN: "ANALYSIS_UNCERTAIN: 분석 결과를 확인할 수 없어요. 기록을 확인해주세요.",
  FAILED: "VISION_FAILED: 이 요청의 분석이 종료됐어요. 기본 점수를 확인해주세요.",
  EXPIRED: "SNAPSHOT_EXPIRED: 평가 확인 시간이 지났어요. 다시 평가해주세요.",
};

async function transition<T>(env: Env, principal: string, op: string, payload: object): Promise<T> {
  const unavailable = "STORAGE_UNAVAILABLE: 기록 저장소를 확인해주세요.";
  if (!validPostgresConfig(env) || (!principal && op !== "ready")) throw new Error(unavailable);
  const response = await fetch(env.SUPABASE_URL + "/rest/v1/rpc/check_transition", {
    method: "POST",
    redirect: "error",
    headers: { apikey: env.SUPABASE_SECRET_KEY!, "Content-Type": "application/json" },
    body: JSON.stringify({ p_principal: principal, p_op: op, p: payload }),
    signal: AbortSignal.timeout(4000),
  }).catch(() => { throw new Error(unavailable); });
  const data = await response.json().catch(() => { throw new Error(unavailable); });
  if (!response.ok) {
    const code = data?.code === "23505" ? "CONFLICT" : data?.message;
    throw new Error(Object.hasOwn(errors, code) ? errors[code] : unavailable);
  }
  return data as T;
}

export async function postgresReady(env: Env) {
  return transition<number>(env, "", "ready", {}).then(version => version === 1).catch(() => false);
}

// 요청마다 검증된 viewer로만 생성한다. 사용자 입력에서 principal을 읽지 않는다.
export function evaluationStore(viewer: { museId: string }, env: Env, vision: VisionConfig,
  guest?: { binding: string; ipHash: string; ipLimit: number }) {
  const rpc = <T>(op: string, body: object) => transition<T>(env, viewer.museId, op, body);
  const usage = usageConfigForVision(env, vision);
  let state: State;
  let display: object | undefined;
  async function write<T>(op: string, payload: object) {
    const result = await rpc<State & { value: T }>(op, { ...payload, ...state });
    state = { version: result.version, epoch: result.epoch };
    return result.value;
  }
  const db = records(operations => write("records", { operations }));
  return {
    db,
    guest,
    setGuestDisplay(value: object) { display = value; },
    async open() { state = await rpc<State>(guest ? "guest_context" : "context", {}); },
    guestStatus: () => rpc<{
      state: Status | "available"; epoch: number; measurementId?: string;
      ruleMeasurementId?: string | null;
      ruleImageSha256?: string | null;
      ruleVisionImageSha256?: string | null;
      expiresAt?: number; settled?: unknown;
    }>("guest_status", {}),
    // Rule 결과 표시 전 서버 원자 claim. measurementId와 사진 해시만
    // 보내며 사진·특징·점수는 전송·저장하지 않는다.
    guestRuleClaim: (measurementId: string,
      imageSha256: string | null, visionImageSha256: string | null) =>
      rpc<{ measurementId: string; epoch: number }>("guest_rule_claim",
        { measurementId, imageSha256, visionImageSha256, epoch: state.epoch }),
    guestWithdraw: () => rpc("guest_withdraw", {}),
    guestEpoch: () => state.epoch,
    preview: (measurementId: string, ticket?: string) =>
      rpc<Preview | null>("preview", { measurementId, ticket, ...state }),
    issue: (measurementId: string, payloadHash: string, evaluation: EvaluationSnapshot, revision: number | null) =>
      write<string>("issue", { measurementId, payloadHash, evaluation, revision }),
    withdraw: (measurementId: string | undefined, rule: object) => write("withdraw", { measurementId, rule }),
    status: (key: string) => rpc<{ state: Status; revision: number | null; result: unknown } | null>("status", { key }),
    async claim(key: string, digest: string, guard: {
      measurementId: string; ticket: string; payloadHash: string; revision: number | null; imageHash: string;
    } | { photos: { id: string; revision: number; sha256: string }[] }): Promise<Reservation> {
      const reserve = Number(env.VISION_RESERVATION_USD ?? 0);
      if (!vision.apiKey || vision.usageKillSwitch || usage.envKillSwitch ||
          ((usage.globalDailyCostLimitUsd || vision.monthlyCostLimitUsd) &&
            (!Number.isFinite(reserve) || reserve <= 0))) {
        throw new Error("VISION_UNAVAILABLE: AI 분석 설정과 비용 예약 한도를 확인해주세요.");
      }
      const attempt = guest ? randomUUID() : undefined;
      const claim = await write<string>("claim", {
        key, digest, guard: guest ? { ...guard, ipHash: guest.ipHash, attempt } : guard,
        ipLimit: guest?.ipLimit, reserve: reserve || 0,
        minuteLimit: vision.perMinuteLimit,
        dailyLimit: Math.min(usage.subjectDailyLimit, vision.dailyLimit),
        globalLimit: Math.min(usage.globalDailyLimit, vision.globalDailyLimit),
        dailyCost: usage.globalDailyCostLimitUsd, monthlyCost: vision.monthlyCostLimitUsd,
        retentionDays: Math.max(usage.retentionDays, 32),
      }).catch(async error => {
        // 예약 응답 유실 시 이 호출만 취소한다. 공급자 요청은 아직 시작하지 않았다.
        if (guest && error instanceof Error && error.message.startsWith("STORAGE_UNAVAILABLE:")) {
          await rpc("guest_release", { key, attempt, ...state });
        }
        throw error;
      });
      return { key, claim };
    },
    async finish(reservation: Reservation, result: object | null, usage?: VisionUsage, uncertain = false) {
      // 커밋 응답이 유실돼도 새 실행권을 요청하지 않는다. 상태/결과는 별도 조회한다.
      try {
        return await rpc<number | null>("finish", {
          ...reservation, result: guest && result ? { ...result, display } : result,
          cost: usage?.estimatedCostUsd ?? null, uncertain,
        });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("STORAGE_UNAVAILABLE:")) {
          throw new Error(errors.UNCERTAIN);
        }
        throw error;
      }
    },
  };
}
export type PostgresStore = ReturnType<typeof evaluationStore>;
