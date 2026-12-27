# AGENTS.md — Check 작업 규칙 (2026-12-27 복기에서 확정)

근거: `docs/RETROSPECTIVE-2026-12-27.md`. 이 규칙은 권고가 아니라
과거 실수의 재발 방지 장치다. 어기려면 PR 본문에 이유를 적는다.

## 증거 규칙

1. **정적 소스는 런타임 증거가 아니다.** "선언이 한 곳" "문자열이 있다"
   "테스트 통과"로 화면 상태를 단정하지 않는다. UI 완료 보고에는 렌더링
   확인(스크린샷/DOM 개수/픽셀 측정 중 하나)이 붙어야 한다.
2. **가설과 사실을 분리해서 보고한다.** 원인을 측정으로 확정하기 전에는
   "추정"이라고 쓰고, 처방(특히 디자인 제거 같은 파괴적 수정)은 확정 후에 한다.
   층위부터 구분한다: DOM 중복인가, 페인트 문제인가, 데이터 문제인가.
3. **CI 상태는 check-runs로 확인한다.** commit status만 보고 pending/성공을
   말하지 않는다.
4. **간격·크기는 측정해서 보고한다.** "고쳤다"가 아니라 "16/16/16px 측정".

## 화면 계약 규칙

5. **삭제/유지/순서/개수는 manifest가 계약이다.**
   `tests/harness-contract.test.ts`의 REQUIRED/FORBIDDEN이 화면 계약의
   단일 출처다. 요소를 추가·삭제·이동하면 같은 커밋에서 manifest를 갱신하고
   PR 본문에 Owner 지시 근거를 적는다. 테스트를 통과시키려고 manifest를
   조용히 고치는 것은 금지.
6. **목업은 Source of Truth다.** 승인된 목업은 DOM/CSS를 직접 이식한다.
   "비슷하게" 재해석하지 않는다. 제출 전 목업과 요소 단위로 대조한다
   (순서, 간격, 문구, 상태: 빈/게스트/로딩/에러).
7. **새 섹션을 얹기 전에 기존 요소 개수를 센다.** 같은 역할의 요소가 이미
   있으면 교체이지 추가가 아니다. "정확히 1회"가 기본값이다.
8. **key는 형제 안에서 유일해야 한다.** 측정 단위 리마운트 key에는 컴포넌트
   접두사를 붙인다 (`viral-`, `challenge-`). 하네스가 정적 검사한다.

## 하네스 보장 범위 (V2)

- **정적 (tests/harness-contract.test.ts)**: TypeScript AST로 같은 JSX 형제
  범위의 정적 key 충돌(동일/상이 타입·Fragment·HTML 포함), bare
  measurementId 컴포넌트 key, manifest 필수/삭제 요소, 순서·CSS 간격 규격.
  다른 부모의 동일 key와 삼항 대안은 허용. 동적 key 식은 분류만 한다.
- **런타임 (tests/harness-runtime.test.tsx)**: 실제 ViralPanel/AdvisorPanel/
  ChallengeCard를 happy-dom에 마운트해 상태 전환(저장 완료·SharedAdvice
  갱신·카드 열기/닫기·재진입·게스트·에러)별 DOM 개수·순서·가시성 계약.
  중복 key Orphan 누적은 여기서 실제로 잡힌다 (고의 위반 검증 완료).
- **NOT_VERIFIED**: 픽셀 간격(bounding box)은 레이아웃 엔진이 없어 하네스
  밖이다. CSS 규격 검사 + 스크린샷/실기기 확인으로 검증한다.

## 보고 전 체크리스트

- [ ] `bun run harness` 통과 (중복 key / manifest / 순서·간격)
- [ ] 전체 테스트 + typecheck 통과, CI check-runs 실측
- [ ] UI 변경이면 렌더링 스크린샷을 직접 눈으로 확인 (요소 개수·순서·간격)
- [ ] 삭제/유지 목록과 대조 — 지시한 것 다 있고, 없애라 한 것 없고,
      없애라 한 적 없는 것 그대로
- [ ] 원인 보고에 측정 근거 첨부, 가설은 가설이라고 표기
- [ ] NOT_VERIFIED 항목 명시 (실기기, 실 VLM 등)
- [ ] 최신 Preview 주소 포함
