// 독립 실행용 @hatch/space-sdk/fields 대체 shim (Bun macro).
//
// 플랫폼 빌드는 action 요청 스키마에서 input 속성(maxLength 등)을
// 빌드 타임에 추출한다. 독립 빌드에서는 Evaluation.tsx가 실제로 쓰는
// 필드만 스키마 값(server/src/actions.ts)과 동일하게 명시한다.
// 서버 측 zod 검증이 최종 방어선이므로 이 값은 UX 힌트일 뿐이다.

const FIELDS = {
  saveExperimentMeasurements: {
    sessionId: { maxLength: 80, required: true },
    measurements: {
      conditionLabel: { maxLength: 80 },
    },
  },
  saveExperimentConfig: {
    name: { maxLength: 60, required: true },
  },
};

export function actionFields<TActions = unknown>(): typeof FIELDS & {
  // 플랫폼 매크로와 같은 호출 형태(actionFields<typeof Actions>())를
  // 받기 위한 phantom 타입. 런타임 값에는 없다.
  readonly __actions?: TActions;
} {
  return FIELDS;
}
