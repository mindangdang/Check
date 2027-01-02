import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Actions } from "../server/src/actions";
import { contentResultSchema, readStoredContent, projectContent, adviceContext } from "../server/src/shared/viral";
import { defineAction, z, type Ctx } from "./shims/space-sdk";

const cookieName = "__Host-check-guest";
const lifetime = 90 * 86400;

export function guestIdentity(req: Request, secret: string, issue: boolean) {
  const raw = req.headers.get("cookie")?.split(";").map(part => part.trim())
    .find(part => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  const sign = (id: string) => createHmac("sha256", secret).update("check-guest:" + id).digest("hex");
  const [id, signature] = raw?.split(".") ?? [];
  const valid = id && /^[a-f0-9]{64}$/.test(id) && signature && /^[a-f0-9]{64}$/.test(signature) &&
    timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(sign(id), "hex"));
  if (!valid && !issue) return null;
  const value = valid ? id : randomBytes(32).toString("hex");
  const hash = (prefix: string) => createHash("sha256").update(prefix + value).digest("hex");
  return {
    principal: "guest:" + hash("owner:"),
    binding: hash("consent:"),
    cookie: valid ? undefined : cookieName + "=" + value + "." + sign(value) +
      "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + lifetime,
  };
}

const consentContext = z.object({ binding: z.string().length(64), epoch: z.number().int().nonnegative() });
const check = Actions.evaluateCheck.response.shape.check;
const display = check.omit({ evaluation: true, features: true });
const analysis = Actions.analyzeContent.response;
const trialStatus = consentContext.extend({
  state: z.enum(["available", "running", "completed", "cancelled", "uncertain", "failed"]),
  measurementId: z.string().nullish(),
  ruleMeasurementId: z.string().nullish(),
  ruleImageSha256: z.string().nullish(),
  ruleVisionImageSha256: z.string().nullish(),
  expiresAt: z.number().nullish(),
  recovered: z.object({
    check,
    analysis: contentResultSchema.shape.analysis,
    categories: analysis.shape.experimental.unwrap().shape.categories.nullable(),
  }).nullable(),
});

function store(ctx: Ctx) {
  if (!ctx.postgres?.guest) throw new Error("FORBIDDEN: 체험 세션을 확인해주세요.");
  return ctx.postgres;
}

const guestInput = consentContext.extend({
  consent: z.literal(true),
  input: Actions.evaluateCheck.request.omit({
    expectedRevision: true, expectedBaselineRevision: true, forceReplace: true,
    expectedAnalysisKey: true, preview: true, visionConsent: true,
  }).required({ measurementId: true, imageSha256: true }),
  image: Actions.analyzeContent.request.shape.image,
}).strict();

// 인증 사용자 액션 맵과 분리한다. 사진이나 서명된 미리보기는 조회 응답에 포함하지 않는다.
export const guestActions = {
  guestStatus: defineAction({
    description: "현재 브라우저의 무료 체험 상태 및 유효한 결과 조회",
    request: consentContext.pick({ binding: true }).partial().strict(),
    response: trialStatus,
    async handler(ctx, args) {
      const db = store(ctx);
      if (args.binding && args.binding !== db.guest!.binding) {
        throw new Error("FORBIDDEN: 체험 세션을 확인해주세요.");
      }
      const { settled, ...trial } = await db.guestStatus();
      const parsed = z.object({
        display, evaluation: check.shape.evaluation, result: z.unknown(),
      }).nullable().safeParse(settled ?? null);
      const data = parsed.success ? parsed.data : null;
      const stored = readStoredContent(data?.result, data?.evaluation ? adviceContext(data.evaluation) : undefined);
      const result = stored && projectContent(stored, null, true, data?.evaluation?.faceSpans);
      return {
        ...trial, binding: db.guest!.binding,
        recovered: data && result ? {
          check: { ...data.display, features: {}, evaluation: data.evaluation, score: data.evaluation?.score ?? null },
          analysis: result.analysis,
          categories: result.experimental?.categories ?? null,
        } : null,
      };
    },
  }),
  guestClaimRule: defineAction({
    description: "게스트 전체 서비스 1회의 Rule 소비를 서버에 원자적으로 기록",
    // 사진 자체가 아니라 해시만 바인딩한다. 같은 measurement의 AI
    // 업그레이드는 이 해시와 일치하는 사진만 허용된다. 해시 없는
    // claim(구 로컬 기록 이관 등)은 소비만 기록하고 AI 업그레이드는
    // 바인딩을 확인할 수 없어 차단한다(fail-closed).
    request: consentContext.extend({
      measurementId: z.string().min(1).max(128),
      imageSha256: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
      visionImageSha256: z.string().regex(/^[a-f0-9]{64}$/).nullish(),
    }).strict(),
    response: z.object({ measurementId: z.string(), epoch: z.number().int().nonnegative() }),
    async handler(ctx, args) {
      const db = store(ctx);
      if (args.binding !== db.guest!.binding || args.epoch !== db.guestEpoch()) {
        throw new Error("SNAPSHOT_CHANGED: 체험 세션이나 동의가 변경됐어요.");
      }
      return db.guestRuleClaim(args.measurementId,
        args.imageSha256 ?? null, args.visionImageSha256 ?? null);
    },
  }),
  guestWithdraw: defineAction({
    description: "게스트 AI 동의 철회 및 임시 결과 폐기",
    request: consentContext.pick({ binding: true }).strict(),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = store(ctx);
      if (args.binding !== db.guest!.binding) throw new Error("SNAPSHOT_CHANGED: 체험 세션이 변경됐어요.");
      await db.guestWithdraw();
      return { ok: true as const };
    },
  }),
  guestAnalyze: defineAction({
    description: "무료 AI 평가 한 번으로 점수와 숨은 느좋력 분석",
    request: guestInput,
    response: analysis,
    async handler(ctx, args) {
      const db = store(ctx);
      if (args.binding !== db.guest!.binding || args.epoch !== db.guestEpoch()) {
        throw new Error("SNAPSHOT_CHANGED: 체험 세션이나 동의가 변경됐어요.");
      }
      const trial = await db.guestStatus();
      if (trial.ruleMeasurementId && trial.ruleMeasurementId !== args.input.measurementId) {
        throw new Error("TRIAL_USED: 무료 체험을 이미 사용했어요.");
      }
      // Rule claim에 바인딩된 사진 해시와 다른 사진은 같은
      // measurementId를 붙여도 AI 업그레이드로 허용하지 않는다.
      // 원자적 최종 판정은 SQL(003)의 owners 잠금 아래 검사가 담당하고,
      // 여기는 공급자 호출 전 조기 차단이다.
      if (trial.ruleMeasurementId === args.input.measurementId &&
          (trial.ruleImageSha256 !== args.input.imageSha256 ||
            (trial.ruleVisionImageSha256 ?? null) !==
              (args.input.visionImageSha256 ?? null))) {
        throw new Error("TRIAL_USED: 무료 체험을 이미 사용했어요.");
      }
      if (trial.state !== "available") {
        if (trial.measurementId !== args.input.measurementId) throw new Error("TRIAL_USED: 무료 체험을 이미 사용했어요.");
        if (trial.state === "running") throw new Error("ANALYSIS_PENDING: 분석이 진행 중이에요.");
        if (trial.state !== "completed" || !trial.settled) {
          throw new Error("ANALYSIS_UNCERTAIN: 이 요청은 다시 실행할 수 없어요.");
        }
      }
      // 동일 요청의 병렬 재전송은 최초 요청의 예약 상태를 다시 읽는다.
      try {
        return await evaluateGuest(ctx, args);
      } catch (error) {
        if (!(error instanceof Error && error.message.startsWith("SNAPSHOT_CHANGED:"))) throw error;
        const current = await db.guestStatus();
        if (current.epoch !== args.epoch || current.measurementId !== args.input.measurementId) throw error;
        if (current.state === "running") throw new Error("ANALYSIS_PENDING: 분석 중이에요.");
        if (current.state !== "completed" || !current.settled) throw error;
        await db.open();
        if (db.guestEpoch() !== args.epoch) throw error;
        return evaluateGuest(ctx, args);
      }
    },
  }),
};

async function evaluateGuest(ctx: Ctx, args: z.infer<typeof guestInput>) {
  const db = store(ctx);
  const preview = await Actions.evaluateCheck.handler(ctx, { ...args.input, preview: true, visionConsent: true });
  if (!preview.signedSnapshot || preview.check.score == null) {
    throw new Error("SNAPSHOT_MISMATCH: 평가 가능한 사진을 확인해주세요.");
  }
  db.setGuestDisplay(display.parse(preview.check));
  return Actions.analyzeContent.handler(ctx, {
    consent: true, image: args.image, measurementId: args.input.measurementId,
    signedSnapshot: preview.signedSnapshot,
  });
}
