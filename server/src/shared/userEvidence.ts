// 내부 측정값과 분리한 표시용 관찰 어휘. 문장 전체가 허용된 관찰이어야 한다.
// 숫자 치환이나 부분 문자열 추출로 원문을 다시 조립하지 않는다.
import { faceFacts } from "./faceFacts";

const observations = [
  "눈썹과 안경 윗선이 나란해 보여.", "눈썹 산이 높고 꼬리가 가늘어.",
  "눈썹과 눈 사이가 좁아 보여.",
  "이마와 눈썹 사이가 넓어 보여.", "코끝과 입술 사이가 짧아 보여.",
  "앞머리가 눈썹을 덮고 있어.", "옆머리가 양쪽 볼에 붙었네.",
  "양 볼의 피부 톤이 고르게 보여.", "볼에 핑크빛이 돌아.", "사진 속 붉은 영역이 넓어.",
  "피부가 푸석해 보여.", "입술 색이 연하게 보여.", "입술 색이 연해.",
  "안경테가 각져 있어.", "눈썹 가림", "밝은 톤", "분위기",
  "전체 분위기가 차분해 보여.", "헤어와 착장이 자연스럽게 이어져.",
  "셔츠와 안경의 색이 잘 어울려.", "얼굴 윤곽이 부드러워 보여.",
  "눈 밑에 그림자가 보여.", "코 옆에 빛이 반사돼.", "볼에 붉은기가 보여.",
  "빛이 한쪽에 몰려 있어.",
  "턱선과 옆머리가 겹쳐 보여.", "앞머리가 이마를 가리고 있어.",
  "볼에 색 차이가 보여.", "오늘은 눈 밑 그림자가 평소보다 진해.", "오늘 볼에 평소보다 컬러가 많이 올라왔네.",
  "빛이 한쪽에 몰려서 반짝임이 꽤 세네.", "오늘은 눈이 평소보다 살짝 덜 떠졌네.",
  "사진에선 볼이 평소보다 넓고 턱선이 흐릿해 보여.", "오늘은 입술색이 살짝 묻혔네.",
  "립 컬러가 진해서 입술이 먼저 보여.", "상의랑 얼굴 밝기 차이가 확 나네.", "상의랑 얼굴 밝기가 비슷해.",
];
const limitations = new Set([
  "정면 사진에서 보이는 인상이야.", "사진에서 일부만 보여.", "조명 약함", "사진이 어두워.",
  "얼굴이 일부 가려져 있어.", "각도에 따라 다르게 보여.",
  "얼굴 배치, 윤곽, 피부 표현을 봤어요. 빛과 자세에 따라 달라져요.",
  "이 사진에선 잘 안 보여요.", "판단 근거가 부족해요.", "제외한 영역의 조언은 생략했어요.",
  "고개 방향에 따라 달라져요.", "그림자와 배경에 영향을 받아요.",
  "빛과 메이크업에 따라 달라져요.", "사진이 흐리거나 압축되면 달라져요.", "빛의 방향에 따라 달라져요.",
]);
const subjects = ["앞머리", "옆머리", "가르마", "이마", "눈썹 산", "눈썹 꼬리", "눈썹 결",
  "눈썹", "눈매", "눈꼬리", "눈 밑", "코끝", "콧대", "광대", "턱선", "얼굴 윤곽",
  "볼", "양 볼", "피부", "피부 톤", "입술", "입술 색", "안경테", "안경 윗선",
  "상의", "목선", "전체 분위기", "스타일", "인상"];
const features = ["길어", "짧아", "넓어", "좁아", "높아", "낮아", "가늘어", "굵어",
  "두꺼워", "얇아", "진해", "연해", "밝아", "어두워", "붉어", "둥글어", "각져",
  "또렷해", "흐릿해", "선명해", "차분해", "부드러워", "고르게", "푸석해", "건조해",
  "매끈해", "반짝여", "번들거려", "가려져", "드러나", "올라가", "내려가", "비대칭으로"];
const observationForm = new RegExp(
  `^(?:사진에서 |사진 속 )?(?:${subjects.join("|")})(?:이|가|은|는) (?:살짝 |조금 |비교적 )?(?:${features.join("|")}) 보여\\.?$`,
  "u",
);
const approved = new Set([...observations, ...Object.values(faceFacts).filter(fact => fact !== faceFacts.middle).map(fact => fact.observation)]);
export const observationGuide = [
  `관찰은 다음 예문 중 사진에서 확인한 것만 그대로 쓰거나, [주어]이/가 [특징] 보여. 형식으로 쓴다.`,
  `주어: ${subjects.join(", ")} / 특징: ${features.join(", ")}`,
  observations.slice(0, 30).join(" "),
  `한계: ${[...limitations].join(" ")}`,
].join("\n");

export function userEvidence(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 100) return undefined;
  return approved.has(value) || observationForm.test(value) ? value : undefined;
}

// 중안부 비교는 일반 어휘와 분리한다. 카드의 측정·사실 대조는 viral.ts에서 수행한다.
export function cardEvidence(value: unknown) {
  return value === faceFacts.middle.observation ? value : userEvidence(value);
}

export function userLimitation(value: unknown): string | undefined {
  return typeof value === "string" && limitations.has(value) ? value : undefined;
}

// 촬영 안내도 자유 문장으로 스타일링 지시를 추가할 수 없게 한다.
export const captureTips = ["자연광에서 찍어봐.", "빛 쪽으로", "정면에서 찍어봐.",
  "창가에서 찍어봐.", "얼굴에 빛이 고르게 닿는 곳에서 찍어봐.", "역광을 피해 찍어봐."];
