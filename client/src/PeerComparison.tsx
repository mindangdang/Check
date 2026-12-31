import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { peerBands, peerLabel } from "../../server/src/shared/peer";
import { api } from "./api";

type Target = { measurementId: string; revision: number };

export function usePeerComparison(target: Target | null, enabled: boolean) {
  const query = useQuery({
    queryKey: ["peer", target],
    queryFn: ({ signal }) => api.getPeerComparison({ target }, { signal }),
    enabled, retry: false, gcTime: 0,
  });
  return enabled && !query.isError ? query.data : null;
}

function usePreference() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (choice: Parameters<typeof api.setPeerPreference>[0]) => api.setPeerPreference(choice),
    onSuccess: async () => {
      await client.resetQueries({ queryKey: ["peer"] });
    },
  });
}

export function PeerComparison({ result, history }: {
  result: ReturnType<typeof usePeerComparison>;
  history: boolean;
}) {
  const preference = usePreference();
  const [band, setBand] = useState<keyof typeof peerBands | "">("");
  const [consent, setConsent] = useState(false);
  if (!result) return null;
  const { band: currentBand, comparison } = result;
  return (
    <details className="hr-peer">
      <summary>
        {comparison ? peerLabel(comparison.topPercent) : result.band ? "또래 비교 기준" : "또래와 비교하기"}
        {currentBand && comparison && <small>{peerBands[currentBand]} · {comparison.count.toLocaleString("ko-KR")}명
          {history && " · 현재 분포 기준"}</small>}
      </summary>
      <p>최근 30일간 같은 연령대 회원의 같은 방식으로 평가한 최신 사진 점수를 한 명당 한 건씩 비교해요. 내 점수는 표본에서 빼고, 200명부터 표시해요. 연령대는 서버에 확정되며 30일에 한 번만 바꿀 수 있어요.</p>
      {result.band ? (
        <p>{peerBands[result.band]} · 참여 중이에요. MY의 내 데이터에서 철회할 수 있어요.</p>
      ) : (
        <form onSubmit={e => {
          e.preventDefault();
          if (band && consent) preference.mutate({ band, consent: true });
        }}>
          <select aria-label="성인 연령대" value={band} required
            onChange={e => setBand(e.target.value as typeof band)}>
            <option value="">성인 연령대 선택</option>
            {Object.entries(peerBands).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <label className="eval-consent">
            <input type="checkbox" checked={consent} required onChange={e => setConsent(e.target.checked)} />
            연령대를 서버에 확정해 저장하고 적격 사진 점수를 또래 비교 통계에 쓰는 데 동의해요. 처음 참여할 때만 최근 30일 기록을 포함하고, 철회 후 재참여하거나 연령대를 바꾸면 그 이후 기록부터 포함해요.
          </label>
          <button className="btn btn-small" disabled={!band || !consent || preference.isPending}>참여하기</button>
        </form>
      )}
      {preference.isError && <p role="alert">{(preference.error as { code?: string } | null)?.code === "PEER_BAND_LOCKED"
        ? "연령대는 30일에 한 번만 바꿀 수 있어요. 확정된 연령대로 다시 참여해주세요."
        : "저장하지 못했어요. 다시 시도해주세요."}</p>}
    </details>
  );
}

export function PeerSettings() {
  const result = usePeerComparison(null, true);
  const preference = usePreference();
  if (!result?.band) return null;
  return (
    <div className="mock-set-row">
      <span className="mock-set-txt">
        <span className="mock-set-t1">또래 비교 · {peerBands[result.band]}</span>
        <span className="mock-set-t2">철회하면 통계에서 제외해요. 연령대 변경 제한 확인용 기록은 남아요.</span>
      </span>
      <button type="button" className="btn btn-small" disabled={preference.isPending}
        onClick={() => preference.mutate({ band: null, consent: false })}>철회</button>
      {preference.isError && <span role="alert">다시 시도해주세요.</span>}
    </div>
  );
}
