// Vercel 배포 빌드: Build Output API v3 산출물(.vercel/output)을 만든다.
//
//   bun run build:vercel
//   -> .vercel/output/static/                 정적 클라이언트
//        index.html, login.html, assets/* (MediaPipe WASM/graph/data 포함)
//   -> .vercel/output/functions/server.func/  Node 런타임 함수
//        index.mjs (액션 API 번들), drizzle/*.sql (migration)
//   -> .vercel/output/config.json             라우팅 + 보안 헤더
//
// vercel.json이 install/build 커맨드를 지정하므로 Vercel git 연동
// 배포에서는 이 스크립트가 빌드 단계에서 실행된다. 프레임워크
// 프리셋은 Other(null)이며 출력 디렉터리는 지정하지 않는다
// (.vercel/output이 있으면 Vercel이 Build Output API로 해석한다).

import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { securityHeaders } from "./headers";
import { aliasPlugin, buildClient, repoRoot } from "./client-build";

const outputDir = join(repoRoot, ".vercel", "output");
const staticDir = join(outputDir, "static");
const funcDir = join(outputDir, "functions", "server.func");

rmSync(outputDir, { recursive: true, force: true });
mkdirSync(staticDir, { recursive: true });
mkdirSync(funcDir, { recursive: true });

// ---- 정적 클라이언트 ----
const clientOutputs = await buildClient(staticDir);
cpSync(join(import.meta.dir, "public", "login.html"), join(staticDir, "login.html"));
cpSync(join(import.meta.dir, "public", "login.js"), join(staticDir, "login.js"));

// ---- API 함수 (Node 런타임) ----
const funcBuild = await Bun.build({
  entrypoints: [join(import.meta.dir, "vercel-entry.ts")],
  outdir: funcDir,
  target: "node",
  format: "esm",
  naming: "index.mjs",
  plugins: [aliasPlugin],
});
if (!funcBuild.success) {
  for (const log of funcBuild.logs) console.error(log);
  throw new Error("vercel function build failed");
}
cpSync(join(repoRoot, "drizzle"), join(funcDir, "drizzle"), {
  recursive: true,
});
writeFileSync(
  join(funcDir, ".vc-config.json"),
  JSON.stringify(
    {
      runtime: "nodejs24.x",
      handler: "index.mjs",
      launcherType: "Nodejs",
      shouldAddHelpers: false,
      // Vision 분석(외부 API 왕복)이 기본 10초를 넘을 수 있다.
      maxDuration: 60,
    },
    null,
    2,
  ) + "\n",
);

// ---- 라우팅/헤더 ----
// 보안 헤더는 모든 응답에 적용한다. CSP는 app.ts와 동일하게 유지해
// MediaPipe WASM(blob 로더 + wasm-unsafe-eval)과 카메라 권한
// (Permissions-Policy camera=(self))이 독립 HTTPS origin에서 동작한다.
// 정적 자산 MIME(.wasm -> application/wasm 등)은 Vercel 정적 서빙이
// 확장자 기준으로 제공한다.
const headers = securityHeaders();
const config = {
  version: 3,
  routes: [
    { src: "/(.*)", headers, continue: true },
    {
      src: "/assets/(.*)",
      headers: { "cache-control": "public, max-age=31536000, immutable" },
      continue: true,
    },
    { src: "/api/(.*)", dest: "/server" },
    { src: "/healthz", dest: "/server" },
    { src: "/readyz", dest: "/server" },
    { src: "/config.js", dest: "/server" },
    { src: "/login", dest: "/login.html" },
    { handle: "filesystem" },
    { src: "/(.*)", dest: "/index.html" },
  ],
};
writeFileSync(join(outputDir, "config.json"), JSON.stringify(config, null, 2) + "\n");

console.log(
  JSON.stringify({
    event: "vercel_build_ok",
    clientOutputs,
    function: ".vercel/output/functions/server.func/index.mjs",
    static: ".vercel/output/static",
  }),
);
