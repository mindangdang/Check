// 독립 실행용 @hatch/space-sdk 대체 shim (서버 측).
//
// 기존 server/src/actions.ts를 수정하지 않고 재사용하기 위해, 빌드 시
// "@hatch/space-sdk" import를 이 모듈로 alias한다 (standalone/build.ts).
// defineAction은 스키마·핸들러를 그대로 보존하는 identity 함수이고,
// 실제 HTTP 라우팅·인증·DB·Vision 연결은 standalone/server.ts가 담당한다.
// 타입은 실제 SDK 계약(zod 스키마에서 args/결과 타입 추론, ctx.db의
// Drizzle DB 반환)을 따라 독립 환경에서도 strict 타입체크가 되게 한다.

import { z } from "zod";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { BatchItem } from "drizzle-orm/batch";
import type { VisionUsage } from "../../server/src/shared/viral";

/** 플랫폼 ctx.db 계약: Drizzle DB + 원자적 batch (standalone/db.ts가 구현). */
export type SpaceDb<TSchema extends Record<string, unknown>> =
  BunSQLiteDatabase<TSchema> & {
    batch(
      statements: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
    ): Promise<unknown[]>;
  };

export { z };

export interface Viewer {
  isOwner: boolean;
  museId?: string;
  role?: string;
  onBehalfOf?: string;
}

export interface InferenceImage {
  dataBase64: string;
  mimeType: "image/jpeg" | "image/png";
  filename?: string;
  caption?: string;
}

export interface InferenceOptions<T> {
  schema: z.ZodType<T>;
  system?: string;
  images?: InferenceImage[];
  timeout_secs?: number;
  maxAttempts?: 1;
  beforeDispatch?: () => Promise<void>;
  onUsage?: (usage: VisionUsage) => void;
  /** 스키마 검증 실패 시 원본 JSON을 부분구제한다. null이면 기존 실패.
   * 반환값은 스키마 재검증을 통과해야 하며, 잘린 JSON·거부·필터
   * 응답에는 호출되지 않는다. */
  salvage?: (raw: unknown) => T | null;
  /** 구제 과정에서 파생된 필드가 있으면 원본과 별도의 엄격한 스키마로 재검증한다. */
  salvageSchema?: z.ZodType<T>;
}

export interface Ctx {
  requestSignal?: AbortSignal;
  viewer: Viewer | null | undefined;
  postgres?: import("../postgres/store").PostgresStore;
  db<TSchema extends Record<string, unknown> = Record<string, never>>(): SpaceDb<TSchema>;
  invalidateQueries(): void;
  inference: {
    modelIdentity?: string;
    complete<T>(prompt: string, options: InferenceOptions<T>): Promise<T>;
  };
}

export interface ActionDef<
  ReqSchema extends z.ZodType = z.ZodType,
  ResSchema extends z.ZodType = z.ZodType,
> {
  description: string;
  request: ReqSchema;
  response: ResSchema;
  handler: (ctx: Ctx, args: z.infer<ReqSchema>) => Promise<z.infer<ResSchema>>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ActionsModule = Record<string, ActionDef<any, any>>;

export function defineAction<
  ReqSchema extends z.ZodType,
  ResSchema extends z.ZodType,
>(def: ActionDef<ReqSchema, ResSchema>): ActionDef<ReqSchema, ResSchema> {
  return def;
}
