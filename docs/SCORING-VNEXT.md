# Scoring VNext & VLM Integration — 감사/설계

기준 main `7678c5f` (PR #18 병합 이후).

## 실행 경로 감사 분류

| 경로 | 분류 | 비고 |
|---|---|---|
| Capture → MediaPipe extract (roll/pose/reliability) | KEEP | `client/src/face/extract.ts` 재사용 |
| Feature → Local Score (neujoh-4.0.0) | KEEP (Canonical) | 검증 전 VNext로 교체 금지 |
| SigLIP2 → Learned Score → Canonical | KEEP | Activation Gate 유지, 미활성 |
| Vision → Advisor/TOP3 | CONSOLIDATE | `analyzeContent` 통합 VLM 1회로 수렴 |
| Viral 숨은 느좋력 + TOP3 | CONSOLIDATE | 동일 통합 분석 결과 재사용 |
| 규칙 기반 Advisor | KEEP (Fallback/후보) | VLM 실패 시 |
| 셀카 예측 (규칙 기반) | KEEP | VLM 미사용 |
| Legacy visual mapping | MIGRATION_ONLY | 비교용, 신규 노출 금지 |
| Metric Registry VNext | MODIFY (신규 SoT) | `server/src/shared/scoringVNext.ts` |

AI 라우팅: 기본 채점 VLM 0회. 심화(숨은 느좋력/TOP3) 명시 요청+동의 시
통합 VLM 1회, 사진해시+모델+프롬프트/스키마+추구미+metricContext 캐시.
VLM은 총점/Category/Metric/Calibration을 변경하지 않는다.

## 점수 60~80 집중 원인 (합성 계측, 실사용자 분포 아님)

합성 z~N(0,0.79) 2,000건, 기존 `featureScoreFromZ`(a=0.8, b=ln3):

- z=0 → 75점 (중심이 75로 고정)
- Metric 점수: 평균 72.9, SD 11.8, 60~80 비중 53.7%
- 8개 평균화 후: 평균 72.9, **SD 4.1, 60~80 비중 97.0%** ← 평균화에 의한 분산 감소가 주원인
- Calibration identity라 분산을 되돌리지 않음
- VNext piecewise calibration 적용 시 SD 5.6, 60~80 비중 90.9% (실험값)

결론: 보수적 sigmoid 중심(75) + 다항목 평균화 + identity calibration.
랜덤/강제 균등분포 없이, 실데이터 Calibration Set 확보 후 empirical
monotonic calibration으로 교체해야 한다. 현재 VNext calibration은
experimental이며 Production Canonical에 적용하지 않는다.

## VNext 계약

- 5 Category(25/15/25/15/20) × 15 Metric, 가중치 합 1.0 (테스트 고정)
- 미검증 Metric은 experimental/unavailable, 임의 점수 생성 금지, missing은
  0/70 대체 없이 제외 + coverage/partial 표시
- 기여도 = effectiveWeight × (metricScore − 70), 합이 가중 편차와 일치
- 설명은 결정론적 템플릿, 정량 측정과 학습형 추정 구분
- Semantic feature = cosine 차분, 검증 없이 0~100 변환 금지
- Roll 정규화 canonical 좌표 헬퍼 + ±20° 불변성 테스트

## NOT_VERIFIED

실사용자 점수 분포, Category/Metric 실라벨 품질, Semantic Bank 실성능,
VLM 실응답 품질(키 없음), 실기기, 원근 보정 실사진 검증.
학습형 모델 Production Activation은 Owner 승인 + 품질 검증 전까지 차단.
