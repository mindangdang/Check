# 경량 VLM 평가 엔진 (neujoh-vlm-1.0.0)

feature flag 뒤 실험 엔진. 실측 비교 완료 전까지 production 기본값은
기존 neujoh-4.0.0이며, `VISION_ENGINE=vlm-lite` 설정 시에만 활성화된다.

## 전후 아키텍처

기존: MediaPipe 478 landmark + 피부 픽셀 분석 → 로컬 H·S +
Vision rubric 15 세부기준(0~4) → 결합(H 0.7 local, S 0.8 local,
F·C·V vision) → 0.25H+0.15S+0.20F+0.15C+0.25V.
이미지 최대 3장(Style ROI·Face ROI·참고 사진), 외부 호출 1회
(재시도 최대 3시도), 로컬 feature 요약도 prompt에 포함.

신규: 최소 얼굴 검출·ROI(768px) → 이미지 1장 + 성별·선호·상황만
전송 → VLM 단일 호출 → 카테고리 4개 0~10 rubric + 추천 최대 3개
→ 서버 점수 R=0.25H+0.15S+0.30T+0.30V.
MediaPipe는 검출·초록 가이드·품질·ROI 전용, 기하 특징은 점수에
합산하지 않는다. 개인 기준선은 장기 설명 전용.

## 활성화

```
VISION_ENGINE=vlm-lite        # 기본 legacy
VISION_API_KEY=...            # 필수 (없으면 Vision 비활성, 로컬 유지)
VISION_MODEL=gpt-4o-mini      # 기본값
VISION_MONTHLY_COST_LIMIT_USD=10   # 선택, 월 추정 비용 상한
VISION_PRICE_INPUT_USD_PER_1M / VISION_PRICE_OUTPUT_USD_PER_1M  # 가격 override
```

결과는 기록 snapshot.vlm에 알고리즘·prompt·rubric 버전과 함께
보관되며 기존 대표 점수·기준선은 덮어쓰지 않는다 (rollback =
flag 제거). 부분 평가(일부 카테고리 null)는 완전한 느좋력과
구분해 표시한다.

## 모델 후보 (문서 확인 2026-12-25, 실호출 NOT_VERIFIED)

| 모델 | 입력/출력 $/1M | 이미지 | Structured | 비고 |
|---|---|---|---|---|
| gpt-4o-mini | 0.15 / 0.60 | O | O | Deprecated, 2027-01-14 shutdown 예정, 대체 gpt-6-luna |
| gemini-2.5-flash-lite | 0.10 / 0.40 | O | O | OpenAI 호환 엔드포인트 경유 필요 |
| gemini-3.5-flash-lite | 0.30 / 2.50 | O | O | 출력 단가 높음 |

출처: developers.openai.com/api/docs/models/gpt-4o-mini,
developers.openai.com/api/docs/deprecations, cloud.google.com/model-garden/pricing.
실제 token usage·latency·반복 안정성·한국어 추천 품질은
VISION_API_KEY 설정 후 동일 사진 비교로 측정해야 한다 (NOT_VERIFIED).
호출당 5원 이하·p95 5초 목표도 실측 전에는 미확정이다.
참고 추정: 입력 2,000 + 출력 500 토큰이면 gpt-4o-mini 약 $0.0006.

## 평가 하네스

`server/src/shared/vlmEngine.ts`의 repeatStats(반복 SD·최대 차이),
pairwiseAgreement(선호 일치율)로 실측 데이터를 넣으면 바로 계산된다.
동의받은 실사진 30~50장 확보 전까지 성공률·안정성·일치율은
NOT_VERIFIED로 둔다.
