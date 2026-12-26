// 최종 운영 마감 회귀 테스트: OWNER-SETUP 문서 정확성, backup/restore의
// usage.db·model-artifact 포함, CI 게이트, TrainingStudio 키보드 가드,
// clip_pipeline 기본 encoder(SigLIP2). 실제 배포/실기기 검증은 NOT_VERIFIED.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

describe("OWNER-SETUP 정확성", () => {
  const doc = read("docs/OWNER-SETUP.md");

  test("NEUJOH_ENGINE은 배선된 변수로 기술된다", () => {
    expect(doc).not.toContain("미배선");
    expect(doc).toContain("`NEUJOH_ENGINE`");
    expect(doc).toContain("`legacy`(기본)");
    expect(doc).toContain("`prototype`");
    expect(doc).toContain("`learned`");
  });

  test("INFERENCE_* / USAGE_* 변수가 빠짐없이 적혀 있다", () => {
    for (const name of [
      "INFERENCE_ENABLED",
      "INFERENCE_ENCODER",
      "INFERENCE_ARTIFACT_PATH",
      "INFERENCE_CONSENT_VERSION",
      "INFERENCE_ALLOW_UNVALIDATED_ARTIFACT",
      "INFERENCE_ALLOW_RESEARCH_ONLY",
      "INFERENCE_MODEL_PATH",
      "INFERENCE_MANIFEST_PATH",
      "INFERENCE_MODEL_SHA256",
      "INFERENCE_PYTHON",
      "INFERENCE_WORKER_PATH",
      "INFERENCE_MAX_CONCURRENCY",
      "INFERENCE_MAX_QUEUE",
      "INFERENCE_TIMEOUT_MS",
      "INFERENCE_STARTUP_TIMEOUT_MS",
      "INFERENCE_INTRA_OP_THREADS",
      "USAGE_SUBJECT_DAILY_LIMIT",
      "USAGE_GLOBAL_DAILY_LIMIT",
      "USAGE_DAILY_COST_LIMIT_USD",
      "USAGE_KILL_SWITCH",
      "USAGE_RETENTION_DAYS",
    ]) {
      expect(doc).toContain(name);
    }
  });

  test("siglip2 기본 명령과 768d가 적혀 있고 stale 주장이 없다", () => {
    expect(doc).toContain(
      "clip_pipeline.py provision --encoder siglip2-base-patch16-224",
    );
    expect(doc).toContain("768d");
    // import 불가 / 캡 전부 인메모리라는 옛 주장 제거
    expect(doc).not.toContain("import\n   경로가 생기기 전까지 불가");
    expect(doc).not.toContain("캡 카운터는 인메모리라 재시작 시 초기화");
    expect(doc).toContain("usage.db`에 영속");
    expect(doc).toContain("canonical artifact import");
  });
});

describe("clip_pipeline 기본 encoder", () => {
  const py = read("training/clip_pipeline.py");

  test("기본값은 siglip2-base-patch16-224, CLIP 기본값 잔재 없음", () => {
    expect(py).toContain('DEFAULT_ENCODER = "siglip2-base-patch16-224"');
    expect(py).not.toContain('default="clip-vit-b-32"');
    expect(py).not.toContain('or "clip-vit-b-32"');
    expect(py).toContain("set_encoder(DEFAULT_ENCODER)");
  });

  test("py_compile 통과", () => {
    const cache = mkdtempSync(join(tmpdir(), "oemo-pycache-"));
    try {
      execFileSync(
        "python3",
        ["-m", "py_compile", join(repoRoot, "training/clip_pipeline.py")],
        { env: { ...process.env, PYTHONPYCACHEPREFIX: cache }, stdio: "pipe" },
      );
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });
});

describe("CI 게이트", () => {
  // workflow 파일은 GitHub App 권한상 snapshot push로 갱신할 수 없어
  // 원격 ci.yml이 로컬과 다를 수 있다. 테스트가 workflow 존재/내용에
  // 의존하면 CI 자체가 깨지므로, CI가 실행할 로컬 명령의 존재만 검증한다.
  // ci.yml 갱신 안내는 docs/OWNER-SETUP.md에 별도 유지한다.
  test("CI가 실행할 로컬 명령이 존재한다", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["build:vercel"]).toBeTruthy();
    expect(pkg.scripts["typecheck"]).toBeTruthy();
    expect(pkg.scripts["test"]).toBeTruthy();
    expect(existsSync(join(repoRoot, "standalone/Dockerfile"))).toBe(true);
    expect(existsSync(join(repoRoot, "training/clip_pipeline.py"))).toBe(true);
  });
});

describe("TrainingStudio 키보드 가드", () => {
  test("입력 포커스/수식키에서는 라벨 단축키를 가로채지 않는다", () => {
    const tsx = read("client/src/TrainingStudio.tsx");
    const guard = tsx.indexOf("isContentEditable");
    const firstLabel = tsx.indexOf('e.key === "ArrowLeft"');
    expect(guard).toBeGreaterThan(-1);
    expect(tsx).toContain('target.tagName === "INPUT"');
    expect(tsx).toContain('target.tagName === "TEXTAREA"');
    expect(tsx).toContain('target.tagName === "SELECT"');
    expect(tsx).toContain("e.metaKey || e.ctrlKey || e.altKey");
    expect(guard).toBeLessThan(firstLabel);
  });
});

describe("backup/restore usage.db + model-artifact", () => {
  test("백업에 포함되고 제자리로 복원된다 (.tmp 제외, pre-restore 보존)", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "oemo-final-ops-"));
    const backupDir = join(dataDir, "backup-out");
    const restoreDir = mkdtempSync(join(tmpdir(), "oemo-final-restore-"));
    try {
      mkdirSync(join(dataDir, "users"), { recursive: true });
      mkdirSync(join(dataDir, "model-artifact"), { recursive: true });
      const user = new Database(join(dataDir, "users", "u1.db"), {
        create: true,
      });
      user.run("CREATE TABLE t (v TEXT)");
      user.run("INSERT INTO t VALUES ('user-row')");
      user.close();
      const usage = new Database(join(dataDir, "usage.db"), { create: true });
      usage.run("CREATE TABLE counters (v TEXT)");
      usage.run("INSERT INTO counters VALUES ('usage-row')");
      usage.close();
      writeFileSync(
        join(dataDir, "model-artifact", "active.json"),
        '{"modelVersion":"v2"}',
      );
      writeFileSync(
        join(dataDir, "model-artifact", "previous.json"),
        '{"modelVersion":"v1"}',
      );
      writeFileSync(join(dataDir, "model-artifact", "active.json.tmp"), "junk");

      execFileSync(
        "bash",
        [join(repoRoot, "standalone/scripts/backup-data.sh"), backupDir],
        { env: { ...process.env, DATA_DIR: dataDir }, stdio: "pipe" },
      );
      const manifest = readFileSync(join(backupDir, "manifest.sha256"), "utf8");
      expect(manifest).toContain("usage.db");
      expect(manifest).toContain("model-artifact/active.json");
      expect(manifest).toContain("model-artifact/previous.json");
      expect(manifest).not.toContain(".tmp");
      expect(existsSync(join(backupDir, "model-artifact", "active.json.tmp"))).toBe(
        false,
      );

      // 복원 대상에 기존 artifact가 있으면 pre-restore로 보존된다.
      mkdirSync(join(restoreDir, "model-artifact"), { recursive: true });
      writeFileSync(
        join(restoreDir, "model-artifact", "active.json"),
        '{"modelVersion":"old"}',
      );
      execFileSync(
        "bash",
        [join(repoRoot, "standalone/scripts/restore-data.sh"), backupDir],
        { env: { ...process.env, DATA_DIR: restoreDir }, stdio: "pipe" },
      );

      expect(
        readFileSync(join(restoreDir, "model-artifact", "active.json"), "utf8"),
      ).toBe('{"modelVersion":"v2"}');
      expect(
        readFileSync(join(restoreDir, "model-artifact", "previous.json"), "utf8"),
      ).toBe('{"modelVersion":"v1"}');
      // usage.db는 users/가 아니라 DATA_DIR 바로 아래
      expect(existsSync(join(restoreDir, "usage.db"))).toBe(true);
      expect(existsSync(join(restoreDir, "users", "usage.db"))).toBe(false);
      const restoredUsage = new Database(join(restoreDir, "usage.db"), {
        readonly: true,
      });
      const row = restoredUsage.query("SELECT v FROM counters").get() as {
        v: string;
      };
      expect(row.v).toBe("usage-row");
      restoredUsage.close();
      expect(
        readdirSync(join(restoreDir, "model-artifact")).some((f) =>
          f.includes(".pre-restore-"),
        ),
      ).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(restoreDir, { recursive: true, force: true });
    }
  });
});

describe("worker status gate / scoreLearned 차단", () => {
  test("미검증 status artifact는 worker가 거부, override에서만 허용", () => {
    const script = `
import sys, types
# CI에는 numpy가 없을 수 있다. gate 검증은 순수 파이썬 경로만 쓰므로 stub.
try:
    import numpy  # noqa
except ImportError:
    sys.modules["numpy"] = types.ModuleType("numpy")
sys.path.insert(0, "training")
from inference_worker import normalize_artifact, WorkerError
raw = {"manifest": {"status": "MODEL_TRAINED", "preprocessingVersion": "clip-official-224-v1", "cropVersion": "head-crop-v1", "embeddingDim": 4},
       "head": {"kind": "linear", "weights": [0.1,0.2,0.3,0.4], "bias": 0.0},
       "calibration": {"kind": "sigmoid", "center": 0.0, "temperature": 1.0}}
try:
    normalize_artifact(raw, 4)
    print("ALLOWED")
except WorkerError as e:
    print("BLOCKED", e.code)
out = normalize_artifact(raw, 4, allow_unvalidated=True)
print("OVERRIDE_OK", out["head"]["kind"])
`;
    const out = execFileSync("python3", ["-c", script], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(out).toContain("BLOCKED model_unavailable");
    expect(out).toContain("OVERRIDE_OK linear");
  });

  test("scoreLearned는 클라이언트 embedding으로 채점하지 않는다", () => {
    const src = read("server/src/actions.ts");
    const start = src.indexOf("scoreLearned: defineAction");
    const block = src.slice(start, src.indexOf("장기기록:", start));
    expect(block).toContain("클라이언트가 보낸 embedding은 신뢰할 수 없으므로");
    expect(block).not.toContain("scoreWithArtifact");
  });

  test("reset/export에 canonical·장기기록 포함", () => {
    const src = read("server/src/actions.ts");
    expect(src).toContain("db.delete(schema.canonicalInferenceResults)");
    expect(src).toContain("db.delete(schema.longtermPhotos)");
    expect(src).toContain("canonicalInferenceResults: canonicalRows.map");
    expect(src).toContain("longtermPhotos: longtermPhotoRows.map");
  });
});
