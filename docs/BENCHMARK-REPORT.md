# Benchmark Report — 목표 vs 실측

원칙: **목표와 실측을 섞지 않는다.** 실측이 없는 항목은
`NOT_VERIFIED`로 적고, 합성 데이터 수치는 기능 점검으로만 표기한다.
측정 환경과 날짜를 함께 적지 않은 수치는 이 문서에 올리지 않는다.

상태 (2026-12-26): 실데이터 학습·실기기·실배포 실측은 **전부
NOT_VERIFIED**다. 아래 실측은 합성 smoke와 단위 테스트뿐이다.

## 1. 목표 (확정된 것만)

출처: [EVALUATION.md](EVALUATION.md), [VALIDATION.md](VALIDATION.md),
[SCORING-V3.md](SCORING-V3.md). 전부 목표일 뿐 달성 여부는 미측정이다.

| 지표 | 목표 | 비고 |
|---|---|---|
| 반복 촬영 점수 SD | ≤ 3점 | 동일 조건 반복, 실사진 필요 |
| 점수 분포 중앙값 | 70~75 | calibration 목표 |
| 90점 이상 비율 | 약 5~10% | calibration 목표 |
| 97점 이상 비율 | 약 1% | calibration 목표 |
| 분석 latency p95 | 1.5초 (모바일 실기기) | VALIDATION 기준. SCORING-V3의 "로컬 p95 2초"와 병기 — 어느 쪽을 게이트로 쓸지 소유자 확정 필요 |
| canonical 재계산 p95 | 200ms | 서버 측 |
| preference 데이터 게이트 | usable 쌍 ≥20, 반복 측정 ≥10건·≥2세션, 유효 측정 ≥20건 | 부족하면 최적화 실행 자체를 거부 (구현됨) |

학습형 엔진 지표(pairwise held-out accuracy, tier 구간 적중률,
shortcut 강건성, encoder latency/메모리)는 **확정 목표가 아직 없다.**
실데이터 확보 후 소유자가 기준값을 정하고 이 표에 추가한다.
그 전까지 임의의 합격선을 만들지 않는다.

## 2. 실측 (2026-12-26, 로컬 sandbox)

| 항목 | 결과 | 해석 |
|---|---|---|
| `python3 training/train.py --synthetic-smoke` | prototype/linear/mlp 3종 학습 완료, 총 1.74초 (합성 40샘플·20쌍) | 파이프라인 기능 점검. 품질 지표 아님 |
| 합성 train pairwise accuracy | 3종 모두 1.0 | 합성 신호가 자명해서 나온 값. **품질 근거로 사용 금지** |
| artifact 크기 (합성) | prototype head 약 70KB, linear 약 12KB, mlp 약 769KB | 배포 크기 감각용. 실모델 크기는 arch 구조로 결정됨 |
| `bun test tests/learned-engine.test.ts` | 10 pass / 0 fail, 약 1.2초 | fusion·head·calibration·artifact 무결성 단위 검증 |

이전 sandbox 검증(2026-12-24, [EVALUATION.md](EVALUATION.md)):
자동화 테스트 68/68, 실험 격리·멱등성·동시성 확인. 전부 synthetic
기반이며 실측 검증이 아니다.

## 3. NOT_VERIFIED 목록

아래는 측정 자체가 아직 없는 항목이다. 수치를 추정해 채우지 않는다.

### 점수 품질

- 실제 사진 반복 촬영 SD, 자세/거리/조명 민감도, 표정 간섭
- 피부톤·메이크업 공정성, 얼굴형별 측정 실패율과 체계적 편향
- 점수 분포·calibration 목표(§1) 달성 여부
- preference held-out ranking accuracy / log loss

### 학습형 엔진

- 실데이터 pairwise 정확도 (train/held-out 모두), tier 구간 적중률
- 배경/조명/화질 shortcut 강건성
- encoder embedding 추출 latency·메모리 (CPU/GPU/브라우저 전부)
- CLIP 라이선스·상업 이용 조건 공식 확인
- 성별별 prototype vs shared head 비교, MobileCLIP/SigLIP 비교

### 런타임·배포

- iPhone Safari/Chrome, KakaoTalk 인앱, Android 실기기
  카메라→모델→결과 latency와 실패율
- Railway 실배포, 볼륨 영속성, 백업→복원 리허설
- Supabase 매직링크 왕복, 사용자 격리 실측
- Vision 제공자 실응답 latency·비용·캡 동작

## 4. 측정 방법 (실측 시작 시)

1. 반복성: 동일 인물·조건 반복 촬영 세션을 [VALIDATION.md](VALIDATION.md)
   절차로 수집하고 within-session SD를 낸다. 목표 ≤3점과 비교한다.
2. 분포/calibration: 동의받은 표본의 점수 분포를 §1 목표와 대조한다.
   가중치·calibration 확정은 소유자 승인 사항이다.
3. 학습형: subjectGroupId 단위 train/validation/calibration/test
   split으로 held-out pairwise accuracy를 낸다. train 지표만으로
   활성화하지 않는다. calibration은 학습과 분리된 set으로 fit한다.
4. latency: 실기기에서 p50/p95와 메모리를 기록한다
   ([EVALUATION.md](EVALUATION.md) 운영 지표 정의 재사용).
5. 결과를 이 문서 §2에 환경·날짜·표본 수와 함께 추가하고,
   [RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md) 해당 게이트에 증거로 연결한다.

## 2026-12-26 SigLIP2 실측 (합성 이미지, 이 VM CPU)

품질 지표가 아니다. 상세: [AI-INTEGRATION.md](AI-INTEGRATION.md) §5.

- SigLIP2 vision fp32: 371.8MB, cold load 5.23s, warm mean 273.7ms / p95 335.1ms, 768d
- CLIP fp32: 351.6MB, warm mean 80.0ms / p95 102.3ms (연구용)
- CLIP int8: 89.1MB, warm mean 44.6ms / p95 68.5ms, cosine vs fp32 0.9745
- semantic bank 생성: 32 prompts 총 44.6s (text tower 로딩 포함)
- 목표 warm p95 < 500ms는 이 VM에서 충족, 운영 하드웨어 미검증
