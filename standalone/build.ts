// 독립 빌드: 기존 client/server 소스를 수정 없이 번들한다.
// @hatch/space-sdk import만 standalone/shims/*로 alias한다.
//
//   bun run standalone/build.ts
//   -> standalone/dist/client/ (정적 파일, MediaPipe 자산 포함)
//   -> standalone/dist/server.js (Bun 실행 파일)

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tailwind from "bun-plugin-tailwind";

const root = join(import.meta.dir, "..");
const dist = join(import.meta.dir, "dist");
const clientOut = join(dist, "client");

const aliasPlugin: Bun.BunPlugin = {
  name: "hatch-sdk-alias",
  setup(build) {
    build.onResolve({ filter: /^@hatch\/space-sdk$/ }, () => ({
      path: join(import.meta.dir, "shims", "space-sdk.ts"),
    }));
    build.onResolve({ filter: /^@hatch\/space-sdk\/client$/ }, () => ({
      path: join(import.meta.dir, "shims", "client.tsx"),
    }));
    build.onResolve({ filter: /^@hatch\/space-sdk\/fields$/ }, () => ({
      path: join(import.meta.dir, "shims", "fields.ts"),
    }));
    // macro import(`with { type: "macro" }`)는 onResolve alias를 거치지
    // 않고 실제 모듈을 찾으므로, 독립 환경(@hatch/space-sdk 미설치)에서
    // 빌드가 깨진다. 해당 import만 shim 상대 경로로 치환해 일반
    // import로 만든다 (값은 shims/fields.ts가 스키마와 동일하게 명시).
    build.onLoad({ filter: /Evaluation\.tsx$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8").replace(
        /from\s+"@hatch\/space-sdk\/fields"\s+with\s*\{\s*type:\s*"macro"\s*\}/,
        'from "../../standalone/shims/fields"',
      ),
      loader: "tsx",
    }));
  },
};

rmSync(dist, { recursive: true, force: true });
mkdirSync(clientOut, { recursive: true });

// ---- 클라이언트 ----
const clientBuild = await Bun.build({
  entrypoints: [join(root, "client", "src", "main.tsx")],
  outdir: clientOut,
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  naming: { entry: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
  plugins: [aliasPlugin, tailwind],
});
if (!clientBuild.success) {
  for (const log of clientBuild.logs) console.error(log);
  throw new Error("client build failed");
}
const entry = clientBuild.outputs.find((o) => o.kind === "entry-point");
const css = clientBuild.outputs.find((o) => o.path.endsWith(".css"));
if (!entry) throw new Error("client entry output missing");
const rel = (p: string) => p.replace(`${clientOut}/`, "");
writeFileSync(
  join(clientOut, "index.html"),
  `<!doctype html>
<html lang="ko">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no" />
    <meta name="color-scheme" content="light dark" />
    <link rel="icon" href="data:," />
    <title>외모체크</title>
    ${css ? `<link rel="stylesheet" href="/${rel(css.path)}" />` : ""}
    <script src="/config.js"></script>
    <script src="/${rel(entry.path)}" type="module"></script>
  </head>
  <body>
    <div class="hatch-space-root" data-generated-space-root=""></div>
  </body>
</html>
`,
);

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

console.log(
  JSON.stringify({
    event: "standalone_build_ok",
    clientOutputs: clientBuild.outputs.map((o) => rel(o.path)),
    server: "standalone/dist/server.js",
  }),
);
