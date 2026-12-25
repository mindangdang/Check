# 스타일링 어드바이저 (advisor-1.0.0)

단순 채점에서 "외출 직전 거울 앞에서 무엇을 어떻게 수정하면 더 좋은
인상이 되는지" 알려주는 어드바이저로 확장했다. 기존 Hybrid Scoring
Engine·Dual Baseline·서버 canonical 재계산·백엔드 무결성은 그대로다.
어드바이저는 점수를 바꾸지 않는다.

## 아키텍처 (Hybrid)

1. **로컬 어드바이저** (`server/src/shared/advisor.ts`, 클라이언트 실행):
   정량 feature의 개인 기준선 대비 z-score·reliability와 기기 내 색상
   샘플(입술·피부·상의 HSL, 옆머리 비율)만으로 부위별 관찰과 수정안을
   만든다. 사진은 서버로 나가지 않는다. 기본값이며 동의 없이 동작한다.
2. **Vision 어드바이저** (서버 액션 `analyzeStyleVision`): 사용자가
   명시적으로 동의한 경우에만 Style ROI(머리·목선·어깨·상의 포함 크롭,
   최대 768px JPEG)를 플랫폼 멀티모달 모델(`ctx.inference`)에 전송한다.
   사진은 저장하지 않는다. 출력은 `AppearanceAdvice` zod 스키마로
   검증되고, 클라이언트에서도 `validateAppearanceAdvice`로 재검증한다.
   API key는 클라이언트에 노출되지 않는다 (플랫폼 추론 채널).
   동의하지 않으면 로컬 조언만으로 완결된다.

브라우저 내 경량 Vision Model은 채택하지 않았다: 검증 가능한 모델·
가중치 라이선스·모바일 성능을 이 환경에서 확인할 수 없어, 동작 중인
경로를 검증 안 된 모델로 교체하지 않는다는 기존 원칙을 따랐다.

## Dual ROI

- Face ROI: 기존 정량 채점 (변경 없음).
- Style ROI: 얼굴 박스를 확장한 크롭 + 색상 샘플링
  (`client/src/face/styleContext.ts`). 착장이 프레임에 없으면
  `outfit=null`로 두고 옷 색상을 추정하지 않는다. 피부와 같은 색이면
  목·맨살로 보고 착장으로 단정하지 않는다.

## 선택적 맥락

외출 목적, 메이크업 여부, 원하는 분위기, 평소 잘 나온 참고 사진.
전부 선택이며 기본 촬영만으로 결과가 나온다. 참고 사진은 기기
메모리에만 두고 Vision 동의 시에만 함께 전송된다. 메이크업 안 했다고
알려주면 메이크업·립 수정을 제안하지 않는다.

## 추천 구조와 랭킹

- 부위별 관찰: observation / baselineDifference / visualEffect /
  evidence / confidence(근거 충분성 heuristic, 검증된 확률 아님).
- 추천: category(lip/hair/makeup/outfit/grooming), 실행 단계, 기대
  효과, 소요 시간, 립 스와치 hex.
- priority = benefit × confidence × compatibility × feasibility /
  (1 + timeCost + effort). 검증된 기대 효과가 아닌 heuristic이다.
- 결과 UI: 지금 바로 바꿔볼 것(≤60초, 최대 3개) → 시간이 조금 있다면
  → 부위별 상세 분석(펼쳐보기) → 한계 → 수정 후 다시 체크.

## Before / After

수정 후 재촬영은 스타일링 세션으로 분리해 일일 대표 기록·개인
기준선에 반영하지 않는다. 전후 사진은 기기 메모리에서만 비교하고,
만족도 선택은 파생 feature 쌍으로만 preference 학습에 저장된다
(사진 미저장). 조명·자세 차이의 한계를 함께 표시한다.

## 검증 상태

- 자동화 테스트: 로컬 조언 생성, 메이크업 미강요, 착장 미추정, 립
  팔레트, 랭킹, 스키마 검증, 카메라 오류 분류 (synthetic).
- 미검증: 실제 사진에서의 조언 품질(Specificity/Groundedness/
  Actionability 등), Vision 분석 품질·응답 시간·비용, 사용자
  usefulness 평가. A/B 평가는 개발자 평가 환경의 pairwise 구조를
  재사용할 수 있으나 실제 데이터가 없어 실행하지 않았다.
- 립 팔레트·색상 샘플 임계값은 초기 heuristic이며 조명·화이트밸런스
  영향을 받는다. 단일 사진으로 퍼스널 컬러를 확정하지 않는다.
