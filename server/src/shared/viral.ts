// Viral Content & Social Growth — deterministic content layer + registries.
// VLM은 시각 관찰/추천만, 점수·갭·문구·대결·Wrapped는 여기서 결정적으로 계산.
import { z } from "zod";
import { METRIC_IDS } from "./scoringVNext";

export const CONTENT_SCHEMA_VERSION = "content-1.2.0";
export const CONTENT_PROMPT_VERSION = "content-prompt-1.2.0";

/* ---------- Style / Tag Registry ---------- */
export interface StyleDef { styleId: string; displayName: string; description: string; visualCharacteristics: string[]; hairReferences: string[]; makeupReferences: string[]; outfitReferences: string[]; referenceAssetIds: string[]; compatibleTags: string[]; }
const S = (styleId: string, displayName: string, description: string, vc: string[], tags: string[]): StyleDef => ({
  styleId, displayName, description, visualCharacteristics: vc,
  hairReferences: [`${displayName} 헤어 레퍼런스(자체 제작 에셋 필요)`],
  makeupReferences: [`${displayName} 메이크업/그루밍 레퍼런스(자체 제작 에셋 필요)`],
  outfitReferences: [`${displayName} 착장 레퍼런스(자체 제작 에셋 필요)`],
  referenceAssetIds: [], compatibleTags: tags,
});
export const STYLE_REGISTRY: StyleDef[] = [
  S("fresh", "청량미", "맑고 시원한 인상", ["밝은 톤", "깨끗한 헤어라인"], ["cheongryang", "neujoh"]),
  S("nerd", "너드미", "지적이고 단정한 인상", ["안경", "단정한 가르마"], ["nerd", "bunjokka"]),
  S("decadent", "퇴폐미", "짙고 무드 있는 인상", ["질감 헤어", "깊은 음영"], ["mood", "chic"]),
  S("boyish", "소년미", "어리고 가벼운 인상", ["자연스러운 앞머리"], ["cheongryang", "kkuankku"]),
  S("pure", "청순미", "맑고 부드러운 인상", ["자연스러운 피부 표현"], ["pure", "cheongryang"]),
  S("chic", "시크", "차갑고 정돈된 인상", ["눈썹 노출", "미니멀"], ["chic", "modern"]),
  S("kkuankku", "꾸안꾸", "힘 뺀 자연스러움", ["자연 질감", "베이직"], ["kkuankku", "neujoh"]),
  S("clean-girl", "클린걸", "깨끗하고 광나는 인상", ["슬릭 헤어", "글로우"], ["pure", "modern"]),
  S("street", "스트릿", "캐주얼하고 힙한 인상", ["볼륨 헤어", "레이어드"], ["street", "hip"]),
  S("old-money", "올드머니", "고급스럽고 절제된 인상", ["정돈된 헤어", "클래식"], ["modern", "chic"]),
  S("hipster", "힙스터", "개성 있는 빈티지 무드", ["질감", "포인트 아이템"], ["hip", "mood"]),
  S("modern-minimal", "모던미니멀", "군더더기 없는 인상", ["직선 실루엣"], ["modern", "chic"]),
  S("lovely", "러블리", "사랑스럽고 부드러운 인상", ["웨이브", "밝은 톤"], ["pure", "lovely"]),
  S("urban", "도회적", "세련된 도시 무드", ["정돈된 윤곽"], ["modern", "bunjokka"]),
];
export const STYLE_IDS = STYLE_REGISTRY.map((s) => s.styleId);
export const styleById = (id: string) => STYLE_REGISTRY.find((s) => s.styleId === id) ?? null;

export const TAG_REGISTRY: Record<string, string> = {
  neujoh: "#느좋", cheongryang: "#청량", kkuankku: "#꾸안꾸", nerd: "#너드미",
  bunjokka: "#분좋카", modern: "#모던시크", pure: "#청순", hairform: "#헤어폼미침",
  camera: "#카메라억까", mood: "#무드", chic: "#시크", street: "#스트릿",
  hip: "#힙", lovely: "#러블리",
};
export const TAG_IDS = Object.keys(TAG_REGISTRY);

/* ---------- Phrase / Meme Registry (카테고리별 15+) ---------- */
export type PhraseCategory = "score" | "selfGap" | "styleGap" | "potential" | "camera" | "beforeAfter" | "challenge" | "wrapped";
export interface Phrase { phraseId: string; category: PhraseCategory; eligibleConditions: string[]; tone: string; text: string; memeAssetIds: string[]; }
export const MEME_CATEGORIES = ["감탄","황당","의심","자신감","긴급회의","억울함","무혐의","복구성공","전성기갱신","친구대결"] as const;
const P = (category: PhraseCategory, texts: string[]): Phrase[] =>
  texts.map((text, i) => ({ phraseId: `${category}-${i + 1}`, category, eligibleConditions: [], tone: "kingbad-friend", text, memeAssetIds: [] }));
export const PHRASE_REGISTRY: Phrase[] = [
  ...P("score", ["와 오늘 폼 미쳤는데?","일반인인 척 그만하세요.","오늘 프사 안 바꾸면 직무유기.","전성기가 과거형인 줄 알았는데 아니었음.","오늘 폼, 기록 경신 각.","오늘 좀 느좋인데?","거울이 오늘 협조적이네.","이 정도면 외출이 아니라 출격임.","셀카 각 이미 잡혔는데요?","오늘 얼굴 열일 중.","분위기까지 챙겨왔네.","이건 기록해둬야 함.","오늘의 느좋력, 인정합니다.","사진 찍어두세요, 오늘임.","평소랑 다른데 좋은 쪽으로."]),
  ...P("selfGap", ["본인 외모 저평가 이슈 발생.","본인한테만 채점 기준 개빡셈.","자기객관화 상당히 잘 되는 편.","거울이랑 사이가 안 좋으신가요?","자신감 하나는 이미 만점.","본인 매력을 본인만 모르고 있음.","예상보다 잘 나왔죠? 원래 그랬음.","본인 평가가 제일 박하네.","겸손이 과하면 오진임.","자기인식 업데이트 필요함.","생각보다 훨씬 괜찮은데요?","본인만 모르는 느좋.","채점 기준이 본인한테만 엄격함.","이 갭, 친구한테 보내서 확인해봐.","자신감 충전 완료."]),
  ...P("styleGap", ["본인은 느와르 찍고 싶은데 얼굴은 청춘물임.","추구미랑 도달가능미 사이, 생각보다 가까움.","원하는 무드, 방향은 맞게 가고 있음.","지금 분위기도 이미 무기임.","추구미 향해 한 칸 이동 가능.","현재 무드가 추구미를 배신 중.","조금만 틀면 원하는 그 느낌.","도달가능미가 생각보다 세다.","스타일 방향 전환 신호 감지.","본인 무드를 먼저 써먹어보세요.","추구미는 멀지 않음, 헤어부터.","지금 얼굴이 제일 잘하는 무드 발견.","원하는 느낌, 조명으로 절반은 됨.","무드 충돌이 오히려 개성임.","도달가능미 TOP, 확인해봐."]),
  ...P("potential", ["좋은 패를 들고 왜 안 쓰세요?","봉인된 매력 발견.","헤어팀 긴급회의 소집합니다.","이 특징, 왜 숨기고 있었음?","해금하면 분위기 달라짐.","매력 포인트가 대기 중임.","30초면 풀리는 봉인.","지금 상태가 아까운 포인트 있음.","눈매/헤어 중 하나만 풀어도 됨.","잠재력 해금 버튼 눌러보세요.","숨은 무기가 있었네.","조금만 드러내면 바로 느좋.","아껴둔 매력, 오늘 쓰세요.","해금 방법, 생각보다 간단함.","이거 고치면 사진이 달라짐."]),
  ...P("camera", ["카메라 유죄 판결.","카메라랑 조명이 공동 피고인임.","카메라 무혐의. 구도는 꽤 괜찮음.","증거 불충분. 사진 한 장 더 필요함.","오늘 얼굴은 무죄인데 조명이 범인임.","팔 좀 더 뻗으세요. 카메라랑 뽀뽀할 일 있나요?","폰 조금만 내려보세요. CCTV 아닙니다.","각도가 얼굴을 억까 중.","조명 방향만 바꿔도 판결 뒤집힘.","근거리 왜곡 의심 정황 포착.","배경이 주인공인 척함.","그림자가 얼굴에 출석함.","프레이밍이 아쉬운 사건.","카메라 억까 검사 완료.","구도만 고치면 무죄 확정."]),
  ...P("beforeAfter", ["수정 효과 실측 완료.","고치고 다시 찍은 보람 있음.","변화 측정됨, 기분 탓 아님.","해금 성공.","전후 차이, 기록으로 남김.","오늘의 수정, 성공 판정.","점수보다 분위기가 먼저 달라짐.","다시 찍길 잘했음.","작은 수정이 큰 차이.","복구 성공.","전성기 갱신 중.","이 방법, 다음에도 써먹기.","촬영 조건 차이도 같이 확인해봐.","변화는 측정으로 증명.","해금 루틴 확정."]),
  ...P("challenge", ["너는 몇 점인데?","친구도 찍어보면 앎.","대결 결과는 둘만 봄.","친구 대결 신청 도착.","점수 대결, 도망 금지.","누가 오늘 더 느좋인가.","대결 카드 발급 완료.","친구한테 보내고 결과 기다리기.","승패보다 키워드 비교가 재밌음.","대결 수락하면 바로 촬영.","오늘의 느좋력, 비교해봐.","친구 평가까지 받아보면 완성.","대결 링크 복사 완료.","결과는 양쪽 동의한 것만 공개.","다음 대결 상대 모집 중."]),
  ...P("wrapped", ["전성기가 과거형인 줄 알았는데 아니었음.","이번 달 느좋력 결산 도착.","최고점 날짜, 기억해두기.","꾸준히 기록한 사람만 받는 결산.","월간 키워드가 말해주는 무드.","전성기 날짜 확정.","기록이 쌓이니 추이가 보임.","이번 달도 느좋했음.","결산 카드 공유 각.","평균보다 최고점이 말해줌.","자주 나온 키워드 = 본인 무드.","다음 달 전성기 예약.","월말 결산, 스토리 각.","기록 수만큼 신뢰도 상승.","느좋력 연대기 업데이트."]),
];
export function pickPhrase(category: PhraseCategory, seed: string): Phrase {
  const pool = PHRASE_REGISTRY.filter((p) => p.category === category);
  let h = 0; for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return pool[h % pool.length]!;
}

/* ---------- 자기인식 갭 (사용자 입력만) ---------- */
export function selfGap(selfEstimate: number | null, canonicalScore: number, seed: string) {
  if (selfEstimate == null || !Number.isFinite(selfEstimate)) return null;
  const est = Math.max(0, Math.min(100, Math.round(selfEstimate)));
  const gap = canonicalScore - est;
  return { selfEstimate: est, canonicalScore, gap, phrase: pickPhrase("selfGap", seed + gap).text };
}

/* ---------- 카메라 억까 판정 (관찰 근거 기반) ---------- */
export type CameraVerdict = "camera_likely" | "mixed_factors" | "no_major_issue" | "insufficient_evidence";
export interface CameraObservations { faceRatio?: number | null; yawDeg?: number | null; pitchDeg?: number | null; lighting?: number | null; sharpness?: number | null; shadowRatio?: number | null; }
export function cameraVerdict(o: CameraObservations): { verdict: CameraVerdict; observations: string[]; recommendations: string[] } {
  const obs: string[] = []; const rec: string[] = []; let issues = 0; let known = 0;
  if (o.faceRatio != null) { known++; if (o.faceRatio > 0.55) { issues++; obs.push("얼굴이 프레임에 너무 가까워 원근 왜곡 가능성"); rec.push("팔을 더 뻗거나 한 걸음 뒤로"); } }
  if (o.yawDeg != null) { known++; if (Math.abs(o.yawDeg) > 25) { issues++; obs.push("얼굴 방향이 크게 틀어짐"); rec.push("얼굴을 카메라 쪽으로 조금만 돌리기"); } }
  if (o.pitchDeg != null) { known++; if (Math.abs(o.pitchDeg) > 20) { issues++; obs.push("카메라 높이가 얼굴과 어긋남"); rec.push("폰을 눈높이 근처로"); } }
  if (o.lighting != null) { known++; if (o.lighting < 0.4) { issues++; obs.push("조명이 약하거나 역광"); rec.push("빛 쪽으로 얼굴 돌리기"); } }
  if (o.shadowRatio != null) { known++; if (o.shadowRatio > 0.35) { issues++; obs.push("얼굴 그림자 비율이 높음"); rec.push("조명 방향 바꾸기"); } }
  if (o.sharpness != null) { known++; if (o.sharpness < 0.35) { issues++; obs.push("선명도가 낮음"); rec.push("렌즈 닦고 고정해서 촬영"); } }
  if (known < 2) return { verdict: "insufficient_evidence", observations: obs, recommendations: rec };
  const verdict: CameraVerdict = issues >= 2 ? "camera_likely" : issues === 1 ? "mixed_factors" : "no_major_issue";
  return { verdict, observations: obs, recommendations: rec };
}
export const CAMERA_VERDICT_TEXT: Record<CameraVerdict, string> = {
  camera_likely: "카메라 유죄.", mixed_factors: "카메라랑 조명이 공동 피고인임.",
  no_major_issue: "카메라 무혐의. 구도는 꽤 괜찮음.", insufficient_evidence: "증거 불충분. 사진 한 장 더 필요함.",
};

/* ---------- Content Analysis strict schema ---------- */
const conf = z.enum(["low", "medium", "high"]);
export const contentAnalysisSchema = z.object({
  schemaVersion: z.literal(CONTENT_SCHEMA_VERSION),
  status: z.enum(["success", "partial", "unassessable"]),
  currentStyle: z.object({ styleIds: z.array(z.enum(STYLE_IDS as [string, ...string[]])).max(3), evidence: z.array(z.string().max(200)).max(5) }).strict(),
  tags: z.array(z.enum(TAG_IDS as [string, ...string[]])).min(0).max(4),
  styleRecommendations: z.array(z.object({
    styleId: z.enum(STYLE_IDS as [string, ...string[]]), reason: z.string().max(300),
    actions: z.array(z.string().max(200)).max(5), confidence: conf,
  }).strict()).max(3),
  potentialUnlocks: z.array(z.object({
    feature: z.string().max(60), observation: z.string().max(300), action: z.string().max(300),
    expectedVisualEffect: z.string().max(300), estimatedSeconds: z.number().int().min(5).max(3600), confidence: conf,
    region: z.string().max(40).optional(), hiddenPotential: z.string().max(300).optional(),
    limitingFactor: z.string().max(300).nullable().optional(),
    metricRefs: z.array(z.enum(METRIC_IDS as [string, ...string[]])).max(5).optional(),
    featureRefs: z.array(z.string().max(60)).max(5).optional(),
  }).strict()).max(3),
  cameraAnalysis: z.object({
    verdict: z.enum(["camera_likely", "mixed_factors", "no_major_issue", "insufficient_evidence"]),
    observations: z.array(z.string().max(200)).max(6), recommendations: z.array(z.string().max(200)).max(6),
    limitations: z.array(z.string().max(200)).max(4),
  }).strict(),
  topFixes: z.array(z.object({
    title: z.string().min(1).max(80), observation: z.string().min(1).max(300),
    steps: z.array(z.string().min(1).max(200)).min(2).max(4),
    expectedVisualEffect: z.string().min(1).max(300),
    estimatedSeconds: z.number().int().min(5).max(3600),
    expectedScoreGain: z.object({ min: z.number().int().min(0).max(15), max: z.number().int().min(0).max(15) }).strict()
      .refine((g) => g.min <= g.max, "min<=max"),
    confidence: conf,
    region: z.string().max(40).optional(),
    metricRefs: z.array(z.enum(METRIC_IDS as [string, ...string[]])).max(5).optional(),
    featureRefs: z.array(z.string().max(60)).max(5).optional(),
    actionability: z.enum(["low", "medium", "high"]).optional(),
    colorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
    type: z.enum(["styling", "capture"]).optional(),
  }).strict()).length(3),
  totalExpectedScoreGain: z.object({ min: z.number().int().min(0).max(25), max: z.number().int().min(0).max(25) }).strict()
    .refine((g) => g.min <= g.max, "min<=max"),
  limitations: z.array(z.string().max(200)).max(5),
}).strict();
export type ContentAnalysis = z.infer<typeof contentAnalysisSchema>;
export function validateContentAnalysis(raw: unknown): ContentAnalysis | null {
  const r = contentAnalysisSchema.safeParse(raw);
  return r.success ? r.data : null;
}
export function buildContentPrompt(desiredStyleId: string | null, metricContext?: string | null): string {
  return [
    "사진을 보고 구조화 분석만 반환하라. 점수는 만들지 마라.",
    `허용 styleId: ${STYLE_IDS.join(", ")}`,
    `허용 tagId: ${TAG_IDS.join(", ")}`,
    desiredStyleId ? `사용자 추구미: ${desiredStyleId} (불가능하다고 단정 금지, 도달 방법 제시)` : "추구미 미선택: 추천만 제시, 임의 단정 금지",
    "키워드는 실제 관찰 근거가 있는 것만 2~4개. 근거 없으면 tags를 줄이고 status=partial.",
    "잠재력 해금: 가장 인상적인 특징, 가려지는 이유, 즉각 행동, 예상 시각 효과, 소요 시간.",
    "topFixes: 지금 고칠 것 정확히 3개. 각 항목은 관찰 근거, 2~4단계의 세세한 실행 방법, 예상 시각 효과, 소요 시간, 고친 뒤 다시 찍었을 때 점수 상승 예상 범위(expectedScoreGain min/max, 보장 아님, 보수적으로)를 포함. totalExpectedScoreGain은 3개를 다 했을 때 합산 예상 범위(단순 합보다 보수적으로). status=unassessable이면 촬영 조건 개선 3개로 채운다.",
    "카메라 분석: 각도/프레이밍/조명/그림자/선명도 관찰 근거로만 판정. 낮은 점수로 카메라 문제 추론 금지.",
    "타인 평가 생성 금지. 외모 결함 나열·성형 강요·정신건강 진단 금지. 한국어로.",
    metricContext ? `결정론적 측정 컨텍스트(재추정 금지, 해석에만 사용): ${metricContext}` : "측정 컨텍스트 없음: 정량 수치를 지어내지 마라.",
    `metricRefs는 허용 Metric ID만: ${METRIC_IDS.join(", ")}`,
    `schemaVersion은 "${CONTENT_SCHEMA_VERSION}" 고정.`,
  ].join("\n");
}
export function contentCacheKeyMaterial(parts: { photoHash: string; modelIdentity: string; desiredStyleId: string | null }): string {
  return [parts.photoHash, parts.modelIdentity, CONTENT_PROMPT_VERSION, CONTENT_SCHEMA_VERSION, parts.desiredStyleId ?? ""].join("|");
}

/* ---------- 월간 Wrapped (실기록만, 모델버전 분리) ---------- */
export interface WrappedRecord { dateKey: string; score: number; modelVersion?: string | null; tags?: string[]; styleId?: string | null; }
export function monthlyWrapped(records: WrappedRecord[], month: string) {
  const inMonth = records.filter((r) => r.dateKey.startsWith(month));
  if (!inMonth.length) return null;
  // 가장 많은 모델버전 그룹만 집계 (다른 척도 혼합 금지)
  const groups = new Map<string, WrappedRecord[]>();
  for (const r of inMonth) { const k = r.modelVersion ?? "legacy"; groups.set(k, [...(groups.get(k) ?? []), r]); }
  const [modelVersion, rows] = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)[0]!;
  const scores = rows.map((r) => r.score);
  const best = rows.reduce((a, b) => (b.score > a.score ? b : a));
  const freq = (vals: (string | null | undefined)[]) => {
    const m = new Map<string, number>();
    for (const v of vals) if (v) m.set(v, (m.get(v) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  };
  return {
    month, modelVersion, count: rows.length,
    average: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
    bestScore: best.score, bestDate: best.dateKey,
    topTag: freq(rows.flatMap((r) => r.tags ?? [])),
    topStyleId: freq(rows.map((r) => r.styleId)),
    phrase: pickPhrase("wrapped", month + best.dateKey).text,
  };
}

/* ---------- 친구 대결 비교 가능성 ---------- */
export function challengeComparable(a: { modelVersion?: string | null; calibrationVersion?: string | null }, b: typeof a): boolean {
  return (a.modelVersion ?? null) === (b.modelVersion ?? null) && (a.calibrationVersion ?? null) === (b.calibrationVersion ?? null);
}
export const SHARE_CARD_KINDS = ["score", "selfGap", "style", "camera", "challenge", "wrapped"] as const;
export type ShareCardKind = (typeof SHARE_CARD_KINDS)[number];
export const SHARE_CTA = ["대결 결과는 둘만 봄.", "친구도 찍어보면 앎.", "너는 몇 점인데?"] as const;
