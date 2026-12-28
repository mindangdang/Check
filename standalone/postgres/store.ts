// 전환 준비용 서버 어댑터. SQLite와 이중 쓰기하지 않는다.
import type { EvaluationSnapshot } from "../../server/src/shared/scoringVNext";
import { contentResultSchema, scoreContent, type ContentResult } from "../../server/src/shared/viral";
import { canonicalJsonStringify } from "../../server/src/shared/contentHash";
import type { ContentSnapshots } from "../content-snapshot";
import type { VisionConfig } from "../vision";
import type { UsageConfig } from "../usage";

interface Owner {
  consent: boolean;
  epoch: number;
  baseline_revision: number;
  settings: Record<string, unknown>;
}
interface Snapshot {
  evaluation: EvaluationSnapshot;
  scoringSnapshot: { finalScore: number };
}
interface Row {
  measurement_id: string;
  payload_hash: string;
  revision: number;
  saved: boolean;
  snapshot: Snapshot;
  analysis: ContentResult | null;
  analysis_key: string | null;
}
interface Guard {
  measurementId: string;
  payloadHash: string;
  revision: number;
  epoch: number;
}
type Reservation =
  | { state: "claimed"; claim: string; row: Row }
  | { state: "completed"; row: Row | null }
  | { state: "running" | "failed" | "cancelled" | "uncertain" };

export function evaluationStore(
  viewer: { museId: string },
  env: Record<string, string | undefined>,
  snapshots: ContentSnapshots,
  vision: VisionConfig,
  usage: UsageConfig,
) {
  // viewer는 JWT 검증을 끝낸 서버 컨텍스트에서만 받는다.
  const principal = viewer.museId;
  const url = new URL(env.SUPABASE_URL ?? "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!principal || !key || url.protocol !== "https:" || !url.hostname.endsWith(".supabase.co") ||
      url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("STORAGE_CONFIG_INVALID");
  }
  async function transition<T>(op: string, payload: object): Promise<T> {
    const response = await fetch(new URL("/rest/v1/rpc/check_transition", url), {
      method: "POST",
      redirect: "error",
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ p_principal: principal, p_op: op, p: payload }),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { message?: string; code?: string } | null;
      if (error?.code === "23505") throw new Error("CONFLICT");
      const code = error?.message ?? "";
      throw new Error(["CONFLICT", "MISSING", "STALE", "RATE_LIMIT", "ALREADY_CLAIMED", "CONSENT_REQUIRED"]
        .includes(code) ? code : "STORAGE_UNAVAILABLE");
    }
    return response.json() as Promise<T>;
  }

  return {
    context: () => transition<Owner>("context", {}),
    list: () => transition<Row[]>("list", {}),
    read: (measurementId: string) => transition<Row>("read", { measurementId }),
    status: (requestKey: string) => transition<{ state: string; revision: number } | null>("status", { requestKey }),
    settings: (epoch: number, settings: Owner["settings"]) => transition<Owner>("settings", { epoch, settings }),
    grant: (epoch: number) => transition<Owner>("consent", { epoch }),
    withdraw: (epoch: number) => transition<Owner>("withdraw", { epoch }),
    create: (input: Omit<Guard, "revision"> & {
      baselineRevision: number; dateKey: string; snapshot: Snapshot; save: boolean;
    }) => transition<Row>("create", input),
    save: (guard: Guard, analysisKey: string | null) => transition<Row>("save", { ...guard, analysisKey }),
    cancel: (guard: Guard) => transition<Row>("cancel", guard),
    remove: (guard: Guard) => transition<{ deleted: true; revision: number }>("delete", guard),

    async analyze(
      input: Guard & { requestKey: string; digest: string; signedSnapshot: string; imageHash: string },
      model: string,
      signal: AbortSignal,
      // 기존 서버의 단일 Luna 호출 + 의미 검증 + ranking을 사용한다.
      run: (snapshot: EvaluationSnapshot) => Promise<ContentResult>,
    ): Promise<Reservation> {
      if (!vision.apiKey || vision.usageKillSwitch || usage.envKillSwitch ||
          usage.globalDailyCostLimitUsd || vision.monthlyCostLimitUsd) {
        // 금액 예산 이관 전에는 호출을 차단한다.
        throw new Error("VISION_UNAVAILABLE");
      }
      const { measurementId, payloadHash, revision, epoch, requestKey, digest } = input;
      const signed = snapshots.verify(input.signedSnapshot, principal, measurementId, input.imageHash);
      if (signed.epoch !== epoch) throw new Error("STALE");
      const request = { measurementId, payloadHash, revision, epoch, requestKey, digest };
      signal.throwIfAborted();
      const reservation = await transition<Reservation>("claim", {
        ...request, minuteLimit: vision.perMinuteLimit,
        dailyLimit: usage.subjectDailyLimit, globalLimit: usage.globalDailyLimit,
      });
      if (reservation.state !== "claimed") return reservation;
      const { row, claim } = reservation;
      const token = { ...request, claim };
      const evaluation = row.snapshot.evaluation;
      let analysis: ContentResult;
      try {
        if (signed.revision !== (row.saved ? row.revision : null) ||
            (!row.saved && signed.payloadHash !== payloadHash) ||
            canonicalJsonStringify(signed.evaluation) !== canonicalJsonStringify(evaluation)) {
          throw new Error("STALE");
        }
        snapshots.assertCurrent(signed);
        signal.throwIfAborted();
        analysis = contentResultSchema.parse(await run(evaluation));
        signal.throwIfAborted();
        snapshots.assertCurrent(signed);
      } catch (error) {
        await transition("failed", token);
        throw error;
      }
      const scoring = scoreContent(evaluation, analysis, model, evaluation.scoring!.configVersion).scoring;
      // 응답이 유실된 경우 status/read로 확인한다. 재호출하거나 새 claim을 만들지 않는다.
      const updated = await transition<Row>("finish", { ...token, analysis, scoring });
      return { state: "completed", row: updated };
    },
  };
}
