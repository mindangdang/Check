// 클라이언트 번들 공용 빌드 (standalone/build.ts와
// standalone/build-vercel.ts가 공유). 기존 client/server 소스를 수정
// 없이 번들하고 @hatch/space-sdk import만 standalone/shims/*로 alias한다.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tailwind from "bun-plugin-tailwind";

export const repoRoot = join(import.meta.dir, "..");

export const aliasPlugin: Bun.BunPlugin = {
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

/** 정적 클라이언트(index.html + 해시 자산, MediaPipe 자산 포함)를 빌드한다. */
export async function buildClient(clientOut: string): Promise<string[]> {
  mkdirSync(clientOut, { recursive: true });
  const clientBuild = await Bun.build({
    entrypoints: [join(repoRoot, "client", "src", "main.tsx")],
    outdir: clientOut,
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    naming: { entry: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
    // file import 자산 URL(MediaPipe wasm/data/graph)은 locateFile을 거쳐
    // 문서 기준 fetch로 쓰인다. 기본값 "./<파일명>"은 루트에서
    // /<파일명>으로 풀려 SPA fallback HTML을 받아 WASM magic word
    // 오류가 났다 (2026-12-25 헤드리스 재현). 절대 경로로 고정한다.
    publicPath: "/",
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
  return clientBuild.outputs.map((o) => rel(o.path));
}
