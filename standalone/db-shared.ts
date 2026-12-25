// Bun/Node DB 구현이 공유하는 순수 헬퍼 (런타임 의존 없음).

import { createHash } from "node:crypto";

export function userDbFileName(userId: string): string {
  return `${createHash("sha256").update(userId).digest("hex")}.db`;
}
