// 독립 빌드: 기존 client/server 소스를 수정 없이 번들한다.
// @hatch/space-sdk import만 standalone/shims/*로 alias한다.
//
//   bun run standalone/build.ts
//   -> standalone/dist/client/ (정적 파일, MediaPipe 자산 포함)
//   -> standalone/dist/server.js (Bun 실행 파일)
//
// Vercel 배포용 빌드는 standalone/build-vercel.ts 참조.

import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { aliasPlugin, buildClient } from "./client-build";

const dist = join(import.meta.dir, "dist");
const clientOut = join(dist, "client");

rmSync(dist, { recursive: true, force: true });
mkdirSync(clientOut, { recursive: true });

const clientOutputs = await buildClient(clientOut);

// ---- 서버 ----
const serverBuild = await Bun.build({
  entrypoints: [join(import.meta.dir, "server.ts")],
  outdir: dist,
  target: "bun",
  naming: "server.js",
  plugins: [aliasPlugin],
});
if (!serverBuild.success) {
  for (const log of serverBuild.logs) console.error(log);
  throw new Error("server build failed");
}

// 로그인 페이지도 dist에 복사해 배포 단위를 하나로 만든다
cpSync(join(import.meta.dir, "public", "login.html"), join(dist, "login.html"));
cpSync(join(import.meta.dir, "public", "login.js"), join(clientOut, "login.js"));

console.log(
  JSON.stringify({
    event: "standalone_build_ok",
    clientOutputs,
    server: "standalone/dist/server.js",
  }),
);
