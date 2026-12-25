// Bun/Node DB 구현이 공유하는 순수 헬퍼 (런타임 의존 없음).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function userDbFileName(userId: string): string {
  return `${createHash("sha256").update(userId).digest("hex")}.db`;
}

export interface DbOptions {
  /** 열린 DB 핸들 캐시 상한 (초과 시 LRU close) */
  cacheMax?: number;
  /** 사용자 DB 파일 총수 상한. 신규 가입 폭주로 디스크가 차는 것을 막는다. */
  maxUserDbs?: number;
}

export function dbOptionsFromEnv(
  env: Record<string, string | undefined>,
): Required<DbOptions> {
  const int = (name: string, fallback: number) => {
    const n = Number(env[name] ?? "");
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    cacheMax: int("DB_CACHE_MAX", 64),
    maxUserDbs: int("MAX_USER_DBS", 1000),
  };
}

export class UserDbLimitError extends Error {
  constructor() {
    super("USER_DB_LIMIT: 신규 사용자 등록 상한에 도달했어요.");
    this.name = "UserDbLimitError";
  }
}

/**
 * 사용자 DB 파일 경로를 정하고, 신규 파일이면 총수 상한을 검사한다.
 * 상한 초과 시 UserDbLimitError (호출자는 503).
 */
export function resolveUserDbFile(
  dataDir: string,
  userId: string,
  maxUserDbs: number,
): { file: string; isNew: boolean } {
  const usersDir = join(dataDir, "users");
  mkdirSync(usersDir, { recursive: true });
  const file = join(usersDir, userDbFileName(userId));
  const isNew = !existsSync(file);
  if (isNew) {
    const count = readdirSync(usersDir).filter((f) => f.endsWith(".db")).length;
    if (count >= maxUserDbs) throw new UserDbLimitError();
  }
  return { file, isNew };
}

/** 기존 사용자 DB 파일 목록 (기동 시 migration 일괄 적용용). */
export function listUserDbFiles(dataDir: string): string[] {
  const usersDir = join(dataDir, "users");
  if (!existsSync(usersDir)) return [];
  return readdirSync(usersDir)
    .filter((f) => f.endsWith(".db"))
    .sort()
    .map((f) => join(usersDir, f));
}
