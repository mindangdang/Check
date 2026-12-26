// 장기기록 비교 UI: 과거 사진 vs 현재 사진.
//
// - 과거 사진은 일일 통계·baseline에 반영되지 않는다 (서버 분리 테이블).
// - 동의 분리: 저장 동의(필수) / 학습 동의(선택, 기본 꺼짐) /
//   VLM 비교 동의(비교 시점). 채점 전송 동의와도 별개다.
// - 질문은 정확히 세 가지. 결과 순서: 핵심답변 → 변화 TOP3 →
//   개선 → 촬영 조건 차이.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { loadImageFileWithInfo } from "./face/imageFile";
import { canvasToJpegBase64 } from "./inferenceClient";
import {
  LONGTERM_QUESTIONS,
  photoDateLabel,
  type DatePrecision,
  type LongTermQuestionId,
  type LongTermResult,
} from "../../server/src/shared/longTerm";

const STORAGE_CONSENT_VERSION = "longterm-photo-storage-v1";
const VLM_CONSENT_VERSION = "longterm-vlm-comparison-v1";

type Photo = Awaited<
  ReturnType<typeof api.listLongTermPhotos>
>["photos"][number];
type Comparison = Awaited<
  ReturnType<typeof api.listLongTermPhotos>
>["comparisons"][number];

interface PendingPhoto {
  key: string;
  kind: "past" | "current";
  canvas: HTMLCanvasElement;
  previewUrl: string;
  exifDateKey: string | null;
  precision: DatePrecision;
  dateKey: string;
  trainingConsent: boolean;
}

function newId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `lt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const ATTRIBUTION_LABEL: Record<string, string> = {
  likely_real: "실제 변화 가능성",
  likely_capture: "촬영 조건 영향 가능성",
  uncertain: "판단 어려움",
};

export function LongTermSection({
  toast,
  guest,
}: {
  toast: (m: string) => void;
  guest: boolean;
}) {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [comparisons, setComparisons] = useState<Comparison[]>([]);
  const [pending, setPending] = useState<PendingPhoto[]>([]);
  const [storageConsent, setStorageConsent] = useState(false);
  const [vlmConsent, setVlmConsent] = useState(false);
  const [pastId, setPastId] = useState<string | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [questionId, setQuestionId] = useState<LongTermQuestionId>("older");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{
    comparison: Comparison;
    cached: boolean;
  } | null>(null);
  const replaceTarget = useRef<Photo | null>(null);
  const pastInput = useRef<HTMLInputElement>(null);
  const currentInput = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    if (guest) return;
    try {
      const r = await api.listLongTermPhotos({});
      setPhotos(r.photos);
      setComparisons(r.comparisons);
    } catch {
      /* 로그인 전/오프라인: 빈 상태로 둔다 */
    }
  }, [guest]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const addFiles = async (files: FileList | null, kind: "past" | "current") => {
    if (!files || files.length === 0) return;
    const items: PendingPhoto[] = [];
    for (const file of Array.from(files).slice(0, 10)) {
      try {
        const { canvas, info } = await loadImageFileWithInfo(
          file,
          "photo-library",
        );
        items.push({
          key: newId(),
          kind,
          canvas,
          previewUrl: canvas.toDataURL("image/jpeg", 0.7),
          exifDateKey: info.capturedDateKey,
          // EXIF가 있으면 날짜 제안, 없으면 미상 (임의 날짜 금지)
          precision: info.capturedDateKey ? "exact" : "unknown",
          dateKey: info.capturedDateKey ?? "",
          trainingConsent: false,
        });
      } catch {
        toast("열 수 없는 사진이 있어 건너뛰었어요.");
      }
    }
    setPending((prev) => [...prev, ...items]);
  };

  const registerPending = async () => {
    if (!storageConsent) {
      toast("사진 저장 동의가 필요해요.");
      return;
    }
    setBusy(true);
    try {
      for (const item of pending) {
        const main = canvasToJpegBase64(item.canvas, 1024, 0.82);
        const thumb = canvasToJpegBase64(item.canvas, 240, 0.7);
        if (!main || !thumb) throw new Error("이미지 변환 실패");
        await api.registerLongTermPhoto({
          id: item.key,
          kind: item.kind,
          datePrecision: item.precision,
          dateKey:
            item.precision === "unknown"
              ? null
              : item.precision === "month"
                ? item.dateKey.slice(0, 7)
                : item.dateKey,
          exifDateKey: item.exifDateKey,
          imageBase64: main.dataBase64,
          thumbBase64: thumb.dataBase64,
          width: main.width,
          height: main.height,
          storageConsent: true,
          storageConsentVersion: STORAGE_CONSENT_VERSION,
          trainingConsent: item.trainingConsent,
        });
      }
      setPending([]);
      toast("장기기록 사진을 등록했어요. 일일 기록·평소 비교에는 반영되지 않아요.");
      await reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : "등록에 실패했어요.");
    } finally {
      setBusy(false);
    }
  };

  const removePhoto = async (photo: Photo) => {
    setBusy(true);
    try {
      const r = await api.deleteLongTermPhoto({ id: photo.id });
      toast(
        r.deletedComparisons > 0
          ? `사진과 비교 결과 ${r.deletedComparisons}개를 함께 삭제했어요.`
          : "사진을 삭제했어요.",
      );
      if (pastId === photo.id) setPastId(null);
      if (currentId === photo.id) setCurrentId(null);
      setResult(null);
      await reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : "삭제에 실패했어요.");
    } finally {
      setBusy(false);
    }
  };

  const replacePhoto = async (files: FileList | null) => {
    const target = replaceTarget.current;
    replaceTarget.current = null;
    if (!target || !files || files.length === 0) return;
    if (!storageConsent) {
      toast("교체하려면 사진 저장 동의가 필요해요.");
      return;
    }
    setBusy(true);
    try {
      const { canvas, info } = await loadImageFileWithInfo(
        files[0]!,
        "photo-library",
      );
      const main = canvasToJpegBase64(canvas, 1024, 0.82);
      const thumb = canvasToJpegBase64(canvas, 240, 0.7);
      if (!main || !thumb) throw new Error("이미지 변환 실패");
      await api.replaceLongTermPhoto({
        id: target.id,
        kind: target.kind,
        datePrecision: info.capturedDateKey ? "exact" : target.datePrecision,
        dateKey: info.capturedDateKey ?? target.dateKey,
        exifDateKey: info.capturedDateKey,
        imageBase64: main.dataBase64,
        thumbBase64: thumb.dataBase64,
        width: main.width,
        height: main.height,
        storageConsent: true,
        storageConsentVersion: STORAGE_CONSENT_VERSION,
        trainingConsent: target.trainingConsent,
        expectedRevision: target.revision,
      });
      toast("사진을 교체했어요. 이전 사진의 비교 결과는 삭제됐어요.");
      setResult(null);
      await reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : "교체에 실패했어요.");
    } finally {
      setBusy(false);
    }
  };

  const updateMeta = async (
    photo: Photo,
    patch: Partial<{
      kind: "past" | "current";
      datePrecision: DatePrecision;
      dateKey: string | null;
      trainingConsent: boolean;
    }>,
  ) => {
    setBusy(true);
    try {
      await api.updateLongTermPhotoMeta({
        id: photo.id,
        kind: patch.kind ?? photo.kind,
        datePrecision: patch.datePrecision ?? photo.datePrecision,
        dateKey:
          patch.dateKey !== undefined ? patch.dateKey : photo.dateKey,
        trainingConsent: patch.trainingConsent ?? photo.trainingConsent,
        expectedRevision: photo.revision,
      });
      setResult(null);
      await reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : "수정에 실패했어요.");
    } finally {
      setBusy(false);
    }
  };

  const compare = async () => {
    if (!pastId || !currentId) {
      toast("과거 사진과 현재 사진을 각각 골라주세요.");
      return;
    }
    if (!vlmConsent) {
      toast("AI 비교 전송 동의가 필요해요.");
      return;
    }
    setBusy(true);
    try {
      const r = await api.compareLongTerm({
        questionId,
        pastPhotoId: pastId,
        currentPhotoId: currentId,
        vlmConsent: true,
        vlmConsentVersion: VLM_CONSENT_VERSION,
      });
      setResult(r);
      await reload();
    } catch (e) {
      toast(
        e instanceof Error
          ? e.message
          : "비교에 실패했어요. 잠시 후 다시 시도해주세요.",
      );
    } finally {
      setBusy(false);
    }
  };

  if (guest) {
    return (
      <section className="section" aria-labelledby="longtermTitle">
        <div className="section-head">
          <h2 id="longtermTitle">예전 사진과 비교하기</h2>
        </div>
        <p className="evidence">예전 사진을 첨부하고 지금 사진과 비교해, 왜 달라 보이는지 질문별로 설명해요.</p>
        <div className="chips lt-questions" role="group" aria-label="비교 질문">
          {LONGTERM_QUESTIONS.map((q) => (
            <button key={q.id} type="button" className="chip" aria-pressed={questionId === q.id} onClick={() => setQuestionId(q.id)}>{q.text}</button>
          ))}
        </div>
        <div className="empty">사진 첨부와 비교는 로그인 후 이용할 수 있어요. 예전 사진 1장과 지금 사진 1장이 필요해요.</div>
      </section>
    );
  }

  const pastPhotos = photos.filter((p) => p.kind === "past");
  const currentPhotos = photos.filter((p) => p.kind === "current");
  const resultData = result?.comparison.result as
    | Partial<LongTermResult>
    | undefined;

  const photoCard = (photo: Photo, selected: boolean, onSelect: () => void) => (
    <li key={photo.id} className={"lt-photo" + (selected ? " selected" : "")}>
      <button type="button" className="lt-photo-main" onClick={onSelect}>
        <img
          src={`data:image/jpeg;base64,${photo.thumbBase64}`}
          alt={`${photo.kind === "past" ? "과거" : "현재"} 사진`}
        />
        <span>
          {photoDateLabel({
            precision: photo.datePrecision,
            dateKey: photo.dateKey,
          })}
        </span>
        {selected && <b>선택됨</b>}
      </button>
      <div className="lt-photo-actions">
        <label>
          날짜
          <select
            value={photo.datePrecision}
            disabled={busy}
            onChange={(e) => {
              const precision = e.target.value as DatePrecision;
              void updateMeta(photo, {
                datePrecision: precision,
                dateKey:
                  precision === "unknown"
                    ? null
                    : precision === "month"
                      ? (photo.dateKey ?? "").slice(0, 7) ||
                        new Date().toISOString().slice(0, 7)
                      : photo.dateKey && photo.dateKey.length === 10
                        ? photo.dateKey
                        : new Date().toISOString().slice(0, 10),
              });
            }}
          >
            <option value="exact">정확한 날짜</option>
            <option value="month">연월만</option>
            <option value="unknown">날짜 미상</option>
          </select>
        </label>
        {photo.datePrecision !== "unknown" && (
          <input
            type={photo.datePrecision === "month" ? "month" : "date"}
            value={photo.dateKey ?? ""}
            disabled={busy}
            onChange={(e) =>
              void updateMeta(photo, { dateKey: e.target.value || null })
            }
          />
        )}
        <label className="eval-consent">
          <input
            type="checkbox"
            checked={photo.trainingConsent}
            disabled={busy}
            onChange={(e) =>
              void updateMeta(photo, { trainingConsent: e.target.checked })
            }
          />
          학습 사용 동의
        </label>
        <div className="row">
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={busy}
            onClick={() => {
              replaceTarget.current = photo;
              replaceInput.current?.click();
            }}
          >
            교체
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={busy}
            onClick={() => void removePhoto(photo)}
          >
            삭제
          </button>
        </div>
      </div>
    </li>
  );

  return (
    <section className="section" aria-labelledby="longtermTitle">
      <div className="section-head">
        <h2 id="longtermTitle">예전 사진과 비교하기</h2>
      </div>
      <p className="evidence">
        과거 사진과 지금 사진을 나란히 보고, 왜 달라 보이는지 질문별로
        설명해요. 과거 사진은 일일 기록·평소 비교(baseline)에 반영되지
        않아요. 사진은 축소본만 내 계정 저장소에 보관되고, 삭제하면 비교
        결과까지 함께 지워져요.
      </p>

      <h3>무엇이 궁금해요?</h3>
      <div className="chips lt-questions" role="group" aria-label="비교 질문">
        {LONGTERM_QUESTIONS.map((q) => (
          <button
            key={q.id}
            type="button"
            className="chip"
            aria-pressed={questionId === q.id}
            onClick={() => setQuestionId(q.id)}
          >
            {q.text}
          </button>
        ))}
      </div>
      <p className="evidence">① 예전 사진 첨부 → ② 지금 사진 첨부 → ③ 아래에서 비교하기</p>

      <label className="eval-consent">
        <input
          type="checkbox"
          checked={storageConsent}
          onChange={(e) => setStorageConsent(e.target.checked)}
        />
        사진 저장 동의 (장기기록 비교용 축소본 보관, 언제든 삭제 가능)
      </label>

      <div className="row">
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => pastInput.current?.click()}
        >
          ① 예전 사진 첨부
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => currentInput.current?.click()}
        >
          ② 지금 사진 첨부·촬영
        </button>
      </div>
      <input
        ref={pastInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          void addFiles(e.target.files, "past");
          e.target.value = "";
        }}
      />
      <input
        ref={currentInput}
        type="file"
        accept="image/*"
        capture="user"
        hidden
        onChange={(e) => {
          void addFiles(e.target.files, "current");
          e.target.value = "";
        }}
      />
      <input
        ref={replaceInput}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          void replacePhoto(e.target.files);
          e.target.value = "";
        }}
      />

      {pending.length > 0 && (
        <div className="lt-pending">
          <h3>등록 대기 {pending.length}장</h3>
          <ul className="lt-photo-list">
            {pending.map((item) => (
              <li key={item.key} className="lt-photo">
                <div className="lt-photo-main">
                  <img src={item.previewUrl} alt="등록 대기 사진" />
                  <span>{item.kind === "past" ? "과거" : "현재"}</span>
                  {item.exifDateKey && (
                    <span>EXIF 날짜 제안: {item.exifDateKey}</span>
                  )}
                </div>
                <div className="lt-photo-actions">
                  <label>
                    날짜
                    <select
                      value={item.precision}
                      onChange={(e) =>
                        setPending((prev) =>
                          prev.map((p) =>
                            p.key === item.key
                              ? {
                                  ...p,
                                  precision: e.target.value as DatePrecision,
                                }
                              : p,
                          ),
                        )
                      }
                    >
                      <option value="exact">정확한 날짜</option>
                      <option value="month">연월만</option>
                      <option value="unknown">날짜 미상</option>
                    </select>
                  </label>
                  {item.precision !== "unknown" && (
                    <input
                      type={item.precision === "month" ? "month" : "date"}
                      value={
                        item.precision === "month"
                          ? item.dateKey.slice(0, 7)
                          : item.dateKey
                      }
                      onChange={(e) =>
                        setPending((prev) =>
                          prev.map((p) =>
                            p.key === item.key
                              ? { ...p, dateKey: e.target.value }
                              : p,
                          ),
                        )
                      }
                    />
                  )}
                  <label className="eval-consent">
                    <input
                      type="checkbox"
                      checked={item.trainingConsent}
                      onChange={(e) =>
                        setPending((prev) =>
                          prev.map((p) =>
                            p.key === item.key
                              ? { ...p, trainingConsent: e.target.checked }
                              : p,
                          ),
                        )
                      }
                    />
                    학습 사용 동의 (선택)
                  </label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-small"
                    onClick={() =>
                      setPending((prev) =>
                        prev.filter((p) => p.key !== item.key),
                      )
                    }
                  >
                    빼기
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={busy || !storageConsent}
            onClick={() => void registerPending()}
          >
            {storageConsent ? "등록하기" : "저장 동의 후 등록할 수 있어요"}
          </button>
        </div>
      )}

      <h3>예전 사진 {pastPhotos.length}장</h3>
      {pastPhotos.length === 0 ? (
        <div className="empty">등록된 과거 사진이 없어요.</div>
      ) : (
        <ul className="lt-photo-list">
          {pastPhotos.map((p) =>
            photoCard(p, pastId === p.id, () => setPastId(p.id)),
          )}
        </ul>
      )}
      <h3>지금 사진 {currentPhotos.length}장</h3>
      {currentPhotos.length === 0 ? (
        <div className="empty">
          현재 사진을 추가하거나, 등록된 사진 중 골라주세요.
        </div>
      ) : (
        <ul className="lt-photo-list">
          {currentPhotos.map((p) =>
            photoCard(p, currentId === p.id, () => setCurrentId(p.id)),
          )}
        </ul>
      )}

      <label className="eval-consent">
        <input
          type="checkbox"
          checked={vlmConsent}
          onChange={(e) => setVlmConsent(e.target.checked)}
        />
        AI 비교 전송 동의 (선택한 두 사진만 분석용으로 전송, 질문당 1회)
      </label>
      <button
        type="button"
        className="btn btn-primary"
        disabled={busy || !pastId || !currentId || !vlmConsent}
        onClick={() => void compare()}
      >
        {busy ? "비교 중이에요…" : "과거와 비교하기"}
      </button>

      {result && resultData && (
        <div className="lt-result glass-card" aria-live="polite">
          {result.cached && (
            <p className="evidence">저장된 비교 결과를 다시 보여드려요.</p>
          )}
          <h3>핵심 답변</h3>
          <p>{resultData.coreAnswer}</p>
          <h3>변화 TOP 3</h3>
          <ol className="lt-changes">
            {(resultData.changesTop3 ?? []).map((c, i) => (
              <li key={`${c.factor}-${i}`}>
                <b>{c.factor}</b>
                <span className="lt-attribution">
                  {ATTRIBUTION_LABEL[c.attribution] ?? c.attribution}
                </span>
                <p>{c.observation}</p>
                <p className="evidence">{c.evidence}</p>
              </li>
            ))}
          </ol>
          <h3>지금 바꿔볼 수 있는 것</h3>
          <ul>
            {(resultData.improvements ?? []).map((im, i) => (
              <li key={`${im.action}-${i}`}>
                <b>{im.action}</b>
                {im.estimatedMinutes != null &&
                  ` (약 ${im.estimatedMinutes}분)`}
                <p className="evidence">{im.reason}</p>
              </li>
            ))}
          </ul>
          <h3>촬영 조건 차이</h3>
          <ul>
            {(resultData.captureDifferences ?? []).map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
          {(resultData.limitations ?? []).length > 0 && (
            <details className="fold">
              <summary>이 비교의 한계</summary>
              <ul>
                {(resultData.limitations ?? []).map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {comparisons.length > 0 && (
        <details className="fold">
          <summary>저장된 비교 {comparisons.length}개</summary>
          <ul className="history-list">
            {comparisons.map((c) => (
              <li key={c.id}>
                <span>
                  {LONGTERM_QUESTIONS.find((q) => q.id === c.questionId)
                    ?.text ?? c.questionId}
                </span>
                <span className="evidence">
                  {new Date(c.createdAt).toLocaleDateString("ko-KR")}
                </span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => setResult({ comparison: c, cached: true })}
                >
                  보기
                </button>
                <button
                  type="button"
                  className="link-btn"
                  disabled={busy}
                  onClick={() => {
                    void api
                      .deleteLongTermComparison({ id: c.id })
                      .then(reload)
                      .catch(() => toast("삭제에 실패했어요."));
                  }}
                >
                  삭제
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
