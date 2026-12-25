// 독립 Vision: OpenAI 호환 Chat Completions API 호출.
// ctx.inference.complete(prompt, {schema, system, images}) 계약을 그대로
// 구현하므로 analyzeStyleVision 액션 코드는 수정 없이 동작한다.
//
// 환경 변수 (서버에만 보관, 클라이언트 노출 금지):
//   VISION_API_KEY      필수. 없으면 Vision만 비활성화되고 로컬 분석은 정상.
//   VISION_API_BASE_URL 기본 https://api.openai.com/v1
//   VISION_MODEL        기본 gpt-4o-mini (이미지 입력 지원 모델이어야 함)
//
// 정책: 촬영 전 명시적 동의는 기존 액션 스키마(consent: literal true)가
// 강제한다. 이미지는 ROI만 전송되고 서버에 저장하지 않는다. 제공자 측
// 보존 정책은 선택한 제공자 계약으로 확인해야 한다 (docs/MIGRATION.md).
// measurementId 기반 중복 방지는 기존 액션의 멱등 경로가 담당한다.

import { z } from "zod";
import type { InferenceOptions } from "./shims/space-sdk";

export interface VisionConfig {
  apiKey: string | null;
  baseUrl: string;
  model: string;
}

export function visionConfigFromEnv(env: Record<string, string | undefined>): VisionConfig {
  return {
    apiKey: env.VISION_API_KEY ?? null,
    baseUrl: (env.VISION_API_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
    model: env.VISION_MODEL ?? "gpt-4o-mini",
  };
}

// 사용자별 분당 호출 상한 (인메모리, 단일 프로세스 기준)
const RATE_LIMIT_PER_MINUTE = 6;
const callTimes = new Map<string, number[]>();

export function checkVisionRateLimit(userId: string, now = Date.now()): boolean {
  const recent = (callTimes.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= RATE_LIMIT_PER_MINUTE) {
    callTimes.set(userId, recent);
    return false;
  }
  recent.push(now);
  callTimes.set(userId, recent);
  return true;
}

export function createInference(config: VisionConfig, userId: string) {
  return {
    async complete<T>(prompt: string, options: InferenceOptions<T>): Promise<T> {
      if (!config.apiKey) {
        throw new Error(
          "VISION_UNAVAILABLE: Vision 분석이 이 서버에 설정되지 않았어요. 기본 분석 결과는 그대로 사용할 수 있어요.",
        );
      }
      if (!checkVisionRateLimit(userId)) {
        throw new Error("VISION_RATE_LIMITED: Vision 분석 요청이 많아요. 잠시 후 다시 시도해주세요.");
      }
      const jsonSchema = z.toJSONSchema(options.schema as z.ZodType);
      const timeoutMs = Math.min((options.timeout_secs ?? 60) * 1000, 180_000);
      const content: unknown[] = [
        {
          type: "text",
          text: `${prompt}\n\n반드시 아래 JSON Schema를 만족하는 JSON 객체 하나만 반환하라. 코드 펜스나 설명 문장을 붙이지 마라.\n${JSON.stringify(jsonSchema)}`,
        },
        ...(options.images ?? []).map((img) => ({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
        })),
      ];
      const captions = (options.images ?? [])
        .map((img, i) => (img.caption ? `이미지 ${i + 1}: ${img.caption}` : null))
        .filter(Boolean)
        .join("\n");
      if (captions) content.push({ type: "text", text: captions });

      let lastError: unknown = null;
      // bounded retry: 네트워크/5xx/스키마 불일치 시 최대 2회 재시도
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(`${config.baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${config.apiKey}`,
            },
            body: JSON.stringify({
              model: config.model,
              messages: [
                ...(options.system ? [{ role: "system", content: options.system }] : []),
                { role: "user", content },
              ],
              response_format: { type: "json_object" },
            }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`Vision provider ${res.status}: ${text.slice(0, 200)}`);
          }
          const body = (await res.json()) as {
            choices?: { message?: { content?: string } }[];
          };
          const raw = body.choices?.[0]?.message?.content;
          if (!raw) throw new Error("Vision provider returned no content");
          const parsed: unknown = JSON.parse(raw);
          return options.schema.parse(parsed);
        } catch (e) {
          lastError = e;
          if (attempt < 2)
            await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
      }
      throw new Error(
        `VISION_FAILED: Vision 분석에 실패했어요. 기본 분석 결과는 그대로 사용할 수 있어요. (${String(lastError).slice(0, 160)})`,
      );
    },
  };
}
