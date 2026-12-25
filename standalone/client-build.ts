// 클라이언트 번들 공용 빌드 (standalone/build.ts와
// standalone/build-vercel.ts가 공유). 기존 client/server 소스를 수정
// 없이 번들하고 @hatch/space-sdk import만 standalone/shims/*로 alias한다.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tailwind from "bun-plugin-tailwind";
import { normalizeBundledAssetUrl } from "../client/src/face/modelCore";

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
    naming: { entry: "assets/[name]-[hash].[ext]", asset: "[name]-[hash].[ext]" },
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
  const rel = (p: string) => p.replace(`${clientOut}/`, "");
  // 번들 내 모델 자산 URL이 실제 배포 파일과 일치하는지 검증한다.
  // Bun 버전에 따라 file import URL이 "/<파일명>"으로 생성돼 SPA
  // fallback HTML을 받는 사고가 있었다 (2026-12-25). 런타임
  // 정규화(normalizeBundledAssetUrl) 적용 후 경로에 파일이 없으면
  // 빌드를 실패시켜 CI/Vercel 빌드에서 잡는다.
  if (entry) {
    const bundle = readFileSync(entry.path, "utf8");
    // 인용부호 종류·해시 문자셋은 Bun 버전/최소화 결과에 따라 달라질
    // 수 있다 (Vercel bun 1.3.14에서 URL 미검출로 빌드 실패, 로컬
    // 1.3.10/1.3.14/1.4.4에서는 재현 안 됨). 넓게 잡고, 그래도
    // 없으면 outputs 자산 목록으로 검증한다.
    const assetUrls = bundle.match(
      /["'`]\.?\/?(?:assets\/)?face_mesh[^"'`]*-[A-Za-z0-9_-]+\.(?:wasm|data|binarypb)["'`]/g,
    ) ?? [];
    const outputAssets = clientBuild.outputs
      .map((o) => rel(o.path))
      .filter((p) => /(?:^|\/)face_mesh[^/]*\.(?:wasm|data|binarypb)$/.test(p));
    if (assetUrls.length === 0 && outputAssets.length === 0) {
      throw new Error(
        `model asset URLs not found in client bundle (outputs=${clientBuild.outputs.map((o) => rel(o.path)).join(",")}, faceMeshOccurrences=${bundle.split("face_mesh").length - 1})`,
      );
    }
    const urlsToPlace = assetUrls.length > 0
      ? assetUrls.map((quoted) => quoted.slice(1, -1))
      : outputAssets.map((p) => `/${p.split("/").pop()}`);
    for (const rawUrl of urlsToPlace) {
      const url = normalizeBundledAssetUrl(rawUrl);
      const target = join(clientOut, url.replace(/^\//, ""));
      if (!existsSync(target)) {
        // Bun 버전에 따라 자산 파일이 루트/와 assets/ 중 한쪽에
        // 놓인다. 정규화된 URL 위치로 복사해 배포 배치를 고정한다.
        const base = url.split("/").pop() ?? "";
        const found = [join(clientOut, base), join(clientOut, "assets", base)]
          .find((candidate) => existsSync(candidate));
        if (!found) {
          throw new Error(`model asset URL ${url} has no file in build output`);
        }
        mkdirSync(join(clientOut, "assets"), { recursive: true });
        copyFileSync(found, target);
      }
    }
    // 배포 환경(Vercel)에서 Bun file-loader 산출물이 static 출력에
    // 포함되지 않아 wasm 요청이 SPA fallback HTML을 받는 사고가
    // 있었다 (2026-12-26). 번들이 참조하는 해시 파일명 그대로
    // node_modules 원본에서 명시 복사해 배치를 고정하고, 크기·
    // wasm magic을 검증한다.
    const sourceByPrefix: Record<string, string> = {
      face_mesh_solution_packed_assets: "face_mesh_solution_packed_assets.data",
      face_mesh_solution_simd_wasm_bin: "face_mesh_solution_simd_wasm_bin.wasm",
      face_mesh_solution_wasm_bin: "face_mesh_solution_wasm_bin.wasm",
      face_mesh: "face_mesh.binarypb",
    };
    const placed = new Set<string>();
    for (const rawUrl of urlsToPlace) {
      const url = normalizeBundledAssetUrl(rawUrl);
      const base = url.split("/").pop() ?? "";
      if (placed.has(base)) continue;
      placed.add(base);
      const prefix = Object.keys(sourceByPrefix)
        .sort((a, b) => b.length - a.length)
        .find((p) => base.startsWith(`${p}-`));
      if (!prefix) throw new Error(`unknown model asset ${base}`);
      const source = join(
        repoRoot, "node_modules", "@mediapipe", "face_mesh", sourceByPrefix[prefix]!,
      );
      if (!existsSync(source)) throw new Error(`model asset source missing: ${source}`);
      mkdirSync(join(clientOut, "assets"), { recursive: true });
      copyFileSync(source, join(clientOut, "assets", base));
      copyFileSync(source, join(clientOut, base));
      const bytes = readFileSync(join(clientOut, "assets", base));
      if (bytes.length === 0) throw new Error(`model asset empty: ${base}`);
      if (base.endsWith(".wasm") && bytes.subarray(0, 4).toString("hex") !== "0061736d") {
        throw new Error(`model asset wasm magic mismatch: ${base}`);
      }
      console.log(JSON.stringify({ event: "model_asset_placed", file: base, bytes: bytes.length }));
    }
    if (placed.size < 4) {
      throw new Error(`model assets incomplete: placed=${[...placed].join(",")}`);
    }
  }
  const css = clientBuild.outputs.find((o) => o.path.endsWith(".css"));
  if (!entry) throw new Error("client entry output missing");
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
