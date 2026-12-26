// 관리자 Training Studio (개발자 경로 전용, 일반 화면에 노출 없음).
// Reference Library / Pairwise Labeling / Active Learning / Training Controls.
// 원본 이미지는 서버에 저장하지 않는다 — imageRef 참조와 embedding만 등록.
// 학습 이용 권한이 확보된 사진만 등록할 것 (usagePermission 필수).
import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import {
  activateArtifact,
  inferenceHealth,
  rollbackArtifact,
} from "./inferenceClient";

type Sample = Awaited<ReturnType<typeof api.listTrainingSamples>>["samples"][number];
type Model = Awaited<ReturnType<typeof api.listLearnedModels>>["models"][number];
type Suggested = Awaited<ReturnType<typeof api.listTrainingPairs>>["suggested"][number];

const TIERS = ["exceptional", "high", "ordinary", "needs_styling", "unlabeled"] as const;

export function TrainingStudio({ toast }: { toast: (m: string) => void }) {
  const [samples, setSamples] = useState<Sample[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [suggested, setSuggested] = useState<Suggested[]>([]);
  const [pairCount, setPairCount] = useState(0);
  const [form, setForm] = useState({
    id: "",
    imageRef: "",
    subjectGroupId: "",
    gender: "female" as "male" | "female",
    aestheticTier: "high" as (typeof TIERS)[number],
    styleTags: "",
    sourceType: "admin-upload",
    usagePermission: "",
    embeddingJson: "",
  });
  const [arch, setArch] = useState<"prototype" | "linear" | "mlp">("prototype");
  const [embeddingOnly, setEmbeddingOnly] = useState(true);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [s, m, p] = await Promise.all([
        api.listTrainingSamples({}),
        api.listLearnedModels({}),
        api.listTrainingPairs({}),
      ]);
      setSamples(s.samples);
      setModels(m.models);
      setSuggested(p.suggested);
      setPairCount(p.pairs.length);
    } catch {
      toast("Training Studio 데이터를 불러오지 못했어요 (관리자 권한 확인).");
    }
  }, [toast]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const register = async () => {
    let embedding: number[] | null = null;
    if (form.embeddingJson.trim()) {
      try {
        const v = JSON.parse(form.embeddingJson) as unknown;
        if (!Array.isArray(v) || (v.length !== 512 && v.length !== 768))
          throw new Error("dim");
        embedding = v as number[];
      } catch {
        toast("embedding은 512(CLIP) 또는 768(SigLIP2)차원 JSON 배열이어야 해요.");
        return;
      }
    }
    setBusy(true);
    try {
      await api.registerTrainingSample({
        id: form.id.trim(),
        imageRef: form.imageRef.trim(),
        subjectGroupId: form.subjectGroupId.trim(),
        gender: form.gender,
        aestheticTier: form.aestheticTier,
        styleTags: form.styleTags.split(",").map((t) => t.trim()).filter(Boolean),
        sourceType: form.sourceType.trim(),
        usagePermission: form.usagePermission.trim(),
        embedding,
        localFeatures: null,
      });
      toast("샘플을 등록했어요.");
      await reload();
    } catch {
      toast("등록에 실패했어요. 권한 근거 등 필수 항목을 확인해주세요.");
    } finally {
      setBusy(false);
    }
  };

  const label = useCallback(
    async (pair: Suggested, value: 0 | 0.5 | 1) => {
      try {
        await api.saveTrainingPair({
          sampleAId: pair.aId,
          sampleBId: pair.bId,
          label: value,
        });
        await reload();
      } catch {
        toast("라벨 저장에 실패했어요.");
      }
    },
    [reload, toast],
  );

  // 키보드 단축키: ← A 우세, → B 우세, ↓ 비슷함, Space 보류(다음 쌍)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 입력 필드 포커스 중에는 단축키를 가로채지 않는다 (텍스트 편집 우선).
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable ||
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      )
        return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const pair = suggested[0];
      if (!pair) return;
      if (e.key === "ArrowLeft") void label(pair, 1);
      else if (e.key === "ArrowRight") void label(pair, 0);
      else if (e.key === "ArrowDown") void label(pair, 0.5);
      else if (e.key === " ") {
        e.preventDefault();
        setSuggested((s) => [...s.slice(1), s[0]!]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [suggested, label]);

  const train = async () => {
    setBusy(true);
    try {
      const out = await api.trainLearnedModel({
        architecture: arch,
        embeddingOnly,
      });
      toast(
        `학습 완료: ${out.modelVersion} (샘플 ${out.sampleCount}, 쌍 ${out.pairCount}, train 정확도 ${
          out.pairwiseAccuracy == null ? "측정 불가" : out.pairwiseAccuracy.toFixed(2)
        })`,
      );
      await reload();
    } catch {
      toast("학습에 실패했어요. embedding 있는 샘플이 필요해요.");
    } finally {
      setBusy(false);
    }
  };

  const activate = async (modelVersion: string | null) => {
    try {
      await api.activateLearnedModel({ modelVersion });
      toast(modelVersion ? "모델을 활성화했어요." : "legacy로 rollback했어요.");
      await reload();
    } catch {
      toast("활성화에 실패했어요.");
    }
  };

  const byId = new Map(samples.map((s) => [s.id, s]));
  const current = suggested[0];

  return (
    <section className="training-studio">
      <h2>Training Studio (관리자)</h2>
      <p>
        학습 이용 권한이 확보된 사진만 등록하세요. 원본 이미지는 저장하지 않고
        참조와 embedding만 보관합니다. 샘플 {samples.length}개 · 라벨 {pairCount}쌍
      </p>

      <h3>Reference Library</h3>
      <div className="ts-form">
        <input placeholder="id" value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} />
        <input placeholder="imageRef (관리자 보관 위치)" value={form.imageRef} onChange={(e) => setForm({ ...form, imageRef: e.target.value })} />
        <input placeholder="subjectGroupId (동일 인물 그룹)" value={form.subjectGroupId} onChange={(e) => setForm({ ...form, subjectGroupId: e.target.value })} />
        <select value={form.gender} onChange={(e) => setForm({ ...form, gender: e.target.value as "male" | "female" })}>
          <option value="female">여성</option>
          <option value="male">남성</option>
        </select>
        <select value={form.aestheticTier} onChange={(e) => setForm({ ...form, aestheticTier: e.target.value as (typeof TIERS)[number] })}>
          {TIERS.map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>
        <input placeholder="스타일 태그 (쉼표 구분)" value={form.styleTags} onChange={(e) => setForm({ ...form, styleTags: e.target.value })} />
        <input placeholder="출처 (sourceType)" value={form.sourceType} onChange={(e) => setForm({ ...form, sourceType: e.target.value })} />
        <input placeholder="사용 권한 근거 (필수)" value={form.usagePermission} onChange={(e) => setForm({ ...form, usagePermission: e.target.value })} />
        <textarea placeholder="embedding JSON 512/768차원 (선택 — Python 파이프라인 출력)" value={form.embeddingJson} onChange={(e) => setForm({ ...form, embeddingJson: e.target.value })} />
        <button disabled={busy} onClick={() => void register()}>샘플 등록</button>
      </div>
      <ul>
        {samples.map((s) => (
          <li key={s.id}>
            {s.id} · {s.gender} · {s.aestheticTier} · {s.subjectGroupId} ·{" "}
            {s.hasEmbedding ? "embedding 있음" : "embedding 없음"}{" "}
            <button
              onClick={() =>
                void api.deleteTrainingSample({ id: s.id }).then(reload)
              }
            >
              삭제
            </button>
          </li>
        ))}
      </ul>

      <h3>Pairwise Labeling (Active Learning 제안)</h3>
      {current ? (
        <div>
          <p>
            A: {current.aId} ({byId.get(current.aId)?.aestheticTier}) vs B:{" "}
            {current.bId} ({byId.get(current.bId)?.aestheticTier}) — 점수 차{" "}
            {current.gap.toFixed(3)}
          </p>
          <button onClick={() => void label(current, 1)}>A가 더 느좋 (←)</button>
          <button onClick={() => void label(current, 0.5)}>비슷함 (↓)</button>
          <button onClick={() => void label(current, 0)}>B가 더 느좋 (→)</button>
          <button onClick={() => setSuggested((s) => [...s.slice(1), s[0]!])}>
            판단 보류 (Space)
          </button>
        </div>
      ) : (
        <p>제안할 쌍이 없어요. embedding 있는 샘플을 더 등록하세요.</p>
      )}

      <h3>Training Controls</h3>
      <select value={arch} onChange={(e) => setArch(e.target.value as typeof arch)}>
        <option value="prototype">Prototype</option>
        <option value="linear">Linear Head</option>
        <option value="mlp">MLP Head</option>
      </select>
      <label>
        <input
          type="checkbox"
          checked={embeddingOnly}
          onChange={(e) => setEmbeddingOnly(e.target.checked)}
        />
        embedding-only (로컬 feature 제외)
      </label>
      <button disabled={busy} onClick={() => void train()}>학습 실행</button>
      <ul>
        {models.map((m) => (
          <li key={m.modelVersion}>
            {m.modelVersion} · {m.status} {m.active ? "· 활성" : ""}{" "}
            {!m.active && (
              <button onClick={() => void activate(m.modelVersion)}>활성화</button>
            )}
          </li>
        ))}
      </ul>
      <button onClick={() => void activate(null)}>legacy로 rollback</button>

      <h3>Python 파이프라인 연결</h3>
      <p>
        데이터셋을 export해 <code>training/clip_pipeline.py</code>로 학습하고,
        canonical artifact를 import·활성화합니다. 품질 검증 전 artifact는
        서버가 활성화를 거부합니다.
      </p>
      <div className="row">
        <button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void api
              .exportTrainingDataset({})
              .then((dataset) => {
                const blob = new Blob([JSON.stringify(dataset, null, 2)], {
                  type: "application/json",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = "training-dataset.json";
                a.click();
                URL.revokeObjectURL(url);
                toast(
                  `데이터셋 export 완료 (샘플 ${dataset.sampleCount}, 쌍 ${dataset.pairCount})`,
                );
              })
              .catch(() => toast("export에 실패했어요."))
              .finally(() => setBusy(false));
          }}
        >
          데이터셋 JSON export
        </button>
        <label className="btn btn-ghost btn-small">
          canonical artifact import
          <input
            type="file"
            accept="application/json"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              setBusy(true);
              void file
                .text()
                .then(async (text) => {
                  const imported = await api.importCanonicalArtifact({
                    artifactJson: text,
                  });
                  toast(
                    `artifact 등록: ${imported.modelVersion} (${imported.status})`,
                  );
                  const health = await activateArtifact(text);
                  toast(
                    health.ready
                      ? "runtime 활성화 완료"
                      : `활성화됐지만 준비 안 됨: ${JSON.stringify(health.reasons)}`,
                  );
                  await reload();
                })
                .catch((err: unknown) =>
                  toast(
                    err instanceof Error ? err.message : "import에 실패했어요.",
                  ),
                )
                .finally(() => setBusy(false));
            }}
          />
        </label>
        <button
          disabled={busy}
          onClick={() => {
            void rollbackArtifact()
              .then((h) =>
                toast(
                  h.ready
                    ? "이전 artifact로 rollback했어요."
                    : "rollback했어요 (활성 artifact 없음/준비 안 됨).",
                ),
              )
              .catch((err: unknown) =>
                toast(err instanceof Error ? err.message : "rollback 실패"),
              );
          }}
        >
          runtime rollback
        </button>
        <button
          disabled={busy}
          onClick={() => {
            void inferenceHealth()
              .then((h) => toast(`inference health: ${JSON.stringify(h)}`))
              .catch((err: unknown) =>
                toast(err instanceof Error ? err.message : "health 실패"),
              );
          }}
        >
          inference health
        </button>
      </div>
    </section>
  );
}
