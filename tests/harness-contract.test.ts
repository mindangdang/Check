// 재발 방지 하네스 (2026-12-27 복기: docs/RETROSPECTIVE-2026-12-27.md)
//
// 목적: 이 채팅에서 실제로 반복된 실수를 "사람이 조심"이 아니라 CI가 잡게 한다.
//  1) 중복 key Orphan DOM — 같은 key 식을 서로 다른 컴포넌트 형제가 공유
//  2) 지시한 요소 누락 / 없애라 한 적 없는 요소 삭제 (팩폭 등)
//  3) 삭제 지시한 요소의 부활
//  4) 중복 섹션 (같은 박스/패널 2회 선언)
//  5) 결과 화면 순서·간격 계약 이탈
//
// 규칙 변경 절차: 요소를 추가/삭제/이동할 때는 이 파일의 manifest를 같은
// 커밋에서 갱신하고, PR 본문에 "manifest 변경: <항목> — Owner 지시 근거"를
// 적는다. manifest를 조용히 고쳐서 테스트를 통과시키는 것은 금지(AGENTS.md).
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const read = (p: string) => readFileSync(p, "utf8");
const app = read("client/src/App.tsx");
const viral = read("client/src/Viral.tsx");
const advisor = read("client/src/Advisor.tsx");
const css = read("client/src/theme.css");

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsxFiles(join(dir, e.name))
    : e.name.endsWith(".tsx") ? [join(dir, e.name)] : []);
}

// ── 검사기 (순수 함수 — 위반 케이스 단위 테스트로 검증한다) ──────────────

// ── JSX key 검사 (TypeScript Compiler API / AST 기반, Harness V2) ────────
//
// 보장 범위(정적): 같은 JSX 형제 범위 안에서 정적으로 판별 가능한 key 식이
// 충돌하면 잡는다. 동일/상이 컴포넌트, Fragment, HTML 요소 모두 포함.
// 서로 다른 부모의 동일 key는 정상이라 허용한다. 삼항 연산자의 두 분기는
// 같은 슬롯의 대안이라 서로 충돌로 보지 않는다.
// 보장 범위 밖(런타임): 함수 호출·연산 등 동적 key 식의 실제 값 충돌은
// dynamicKeySites()로 분류만 하고, tests/harness-runtime.test.tsx의 DOM
// 개수 계약이 런타임에서 검증한다.

type KeyedNode = { tag: string; key: string | null; dynamic: boolean; bareMeasurement: boolean };

function parseTsx(source: string): ts.SourceFile {
  return ts.createSourceFile("harness.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function tagName(opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement): string {
  return opening.tagName.getText();
}

function isComponentTag(tag: string): boolean {
  return /^[A-Z]/.test(tag) || tag.includes(".");
}

/** key 식을 정적 판별 가능한 정규형으로. 판별 불가면 null(동적). */
function normalizeKeyExpr(expr: ts.Expression): string | null {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return `str:${expr.text}`;
  if (ts.isNumericLiteral(expr)) return `num:${expr.text}`;
  if (ts.isIdentifier(expr)) return `id:${expr.text}`;
  if (ts.isPropertyAccessExpression(expr)) {
    const base = normalizeKeyExpr(expr.expression);
    return base ? `${base}.${expr.name.text}` : null;
  }
  if (ts.isTemplateExpression(expr)) {
    let out = `tpl:${expr.head.text}`;
    for (const span of expr.templateSpans) {
      const inner = normalizeKeyExpr(span.expression);
      if (!inner) return null;
      out += `\${${inner}}${span.literal.text}`;
    }
    return out;
  }
  if (ts.isParenthesizedExpression(expr)) return normalizeKeyExpr(expr.expression);
  return null; // 호출/연산/조건식 등 — 동적 key, 런타임 검증 대상
}

function keyedNode(opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement): KeyedNode | null {
  for (const attr of opening.attributes.properties) {
    if (!ts.isJsxAttribute(attr) || attr.name.getText() !== "key") continue;
    const tag = tagName(opening);
    const init = attr.initializer;
    if (!init) return { tag, key: null, dynamic: true, bareMeasurement: false };
    if (ts.isStringLiteral(init)) return { tag, key: `str:${init.text}`, dynamic: false, bareMeasurement: false };
    if (ts.isJsxExpression(init) && init.expression) {
      const expr = init.expression;
      const normalized = normalizeKeyExpr(expr);
      const bareMeasurement = isComponentTag(tag) && normalized !== null &&
        (normalized === "id:measurementId" || normalized.endsWith(".measurementId"));
      return { tag, key: normalized, dynamic: normalized === null, bareMeasurement };
    }
    return { tag, key: null, dynamic: true, bareMeasurement: false };
  }
  return null;
}

/** 한 child 슬롯에서 나올 수 있는 JSX 루트들. 삼항 분기는 같은 슬롯의 대안,
 *  &&/|| 좌변 조건은 슬롯을 만들지 않는다. 함수 경계(map 콜백 등)는 넘지 않는다. */
function slotAlternatives(node: ts.Node): (ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment)[] {
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) return [node];
  if (ts.isParenthesizedExpression(node)) return slotAlternatives(node.expression);
  if (ts.isConditionalExpression(node))
    return [...slotAlternatives(node.whenTrue), ...slotAlternatives(node.whenFalse)];
  if (ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
       node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
       node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))
    return slotAlternatives(node.right);
  return []; // 호출/식별자/배열 등 — 정적 슬롯으로 판별 불가
}

function openingOf(node: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment) {
  return ts.isJsxFragment(node) ? null : ts.isJsxElement(node) ? node.openingElement : node;
}

/** 형제 범위 하나(부모의 child 슬롯 목록)에서 key 충돌 검사. */
function checkSiblingScope(slots: (ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment)[][], violations: string[]) {
  const seen = new Map<string, string>(); // normalized key -> first tag
  for (const alternatives of slots) {
    // 같은 슬롯의 대안끼리는 동시 렌더링되지 않으므로 슬롯 단위로 먼저 모은다.
    const slotKeys = new Map<string, string>();
    for (const alt of alternatives) {
      const opening = openingOf(alt);
      if (!opening) continue; // <> fragment는 key를 가질 수 없음
      const kn = keyedNode(opening);
      if (kn?.key) slotKeys.set(kn.key, kn.tag);
    }
    for (const [key, tag] of slotKeys) {
      const prev = seen.get(key);
      if (prev) violations.push(`duplicate sibling key ${key} on <${prev}> and <${tag}>`);
      else seen.set(key, tag);
    }
  }
}

/** 같은 형제 범위에서 정적 key가 충돌하면 위반 목록 반환.
 *  Orphan DOM 사고의 정확한 형태: <ViralPanel key={id}/> + <ChallengeCard key={id}/> */
export function duplicateKeyViolations(source: string): string[] {
  const sf = parseTsx(source);
  const violations: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const slots = node.children
        .filter(ts.isJsxExpression)
        .map((c) => (c.expression ? slotAlternatives(c.expression) : []))
        .filter((s) => s.length > 0);
      // JSX 자식 요소 자체도 각각 하나의 슬롯이다.
      for (const child of node.children)
        if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child))
          slots.push([child]);
      checkSiblingScope(slots, violations);
    }
    if (ts.isArrayLiteralExpression(node)) {
      const slots = node.elements.map(slotAlternatives).filter((s) => s.length > 0);
      if (slots.length > 1) checkSiblingScope(slots, violations);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/** 접두사 없는 bare measurementId 컴포넌트 key 금지 — 형제 충돌의 씨앗.
 *  목록 아이템 key={p.measurementId}(소문자 태그/리스트)는 정상이라 제외. */
export function bareMeasurementKeyViolations(source: string): string[] {
  const sf = parseTsx(source);
  const violations: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const kn = keyedNode(node);
      if (kn?.bareMeasurement) violations.push(`bare measurementId key on <${kn.tag}>`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/** 정적으로 판별 불가한 동적 key 위치 — 런타임 DOM 하네스 검증 대상 분류. */
export function dynamicKeySites(source: string): string[] {
  const sf = parseTsx(source);
  const sites: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const kn = keyedNode(node);
      if (kn?.dynamic) sites.push(`dynamic key on <${kn.tag}>`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

export function countOccurrences(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

// ── Manifest: 필수 요소 (삭제·누락 금지, 정확히 N회) ─────────────────────
// 각 항목은 Owner 지시로 확정된 화면 계약이다. 근거는 복기 문서 참조.
const REQUIRED: { file: string; source: string; needle: string; count: number; why: string }[] = [
  { file: "App.tsx", source: app, needle: '["오류", vlmFailure ? JSON.stringify', count: 1, why: "PR #30 Owner 요청 — 실행 환경 진단에 VLM 실패 원인 표시" },
  { file: "App.tsx", source: app, needle: "AI 맞춤 동의 철회</span>", count: 1, why: "Owner 요청으로 내 데이터에서 AI 맞춤 OFF와 동의 철회를 분리" },
  // 의미 계약 중심: JSX 줄바꿈·클래스 순서·구현 문자열 차이는 실패로 보지 않는다.
  { file: "App.tsx", source: app, needle: "className=\"hr-verdict-photo\"", count: 1, why: "팩폭 사진 슬롯 — Owner 지시 2026-12-27 목업 SoT, 문구 자리 교체" },
  { file: "App.tsx", source: app, needle: 'className="hr-hero-verdict">{verdictOf(display)}', count: 1, why: "Owner A — 점수 바로 아래 밈 문구" },
  { file: "App.tsx", source: app, needle: "얼굴 분석 완료 · 스타일 분석 중", count: 1, why: "Owner W2 확정 전 대기 상태" },
  { file: "App.tsx", source: app, needle: "{display.score}<small>점</small>", count: 1, why: "Owner W2 확정 점수 직접 표시" },
  { file: "Advisor.tsx", source: advisor, needle: "<b>측정</b> {measured}", count: 1, why: "Owner W2 세부 얼굴 분석의 검증된 구간 비교" },
  { file: "Advisor.tsx", source: advisor, needle: "className=\"cause face-relations\"", count: 1, why: "Owner W6 검증된 부위 간 해석은 세부 얼굴 분석에 한 번 표시" },
  { file: "Advisor.tsx", source: advisor, needle: "remaining.map(fact =>", count: 1, why: "Owner W4 추천과 중복되지 않는 관찰" },
  { file: "Advisor.tsx", source: advisor, needle: "impression && <p>인상 ·", count: 1, why: "Owner W6 조언의 단일 또는 교차 해석" },
  { file: "Advisor.tsx", source: advisor, needle: "fact?.impression &&", count: 1, why: "Owner W2 세부 분석의 시각적 인상" },
  { file: "App.tsx", source: app, needle: "rubricLevelTo100(item.level)", count: 1, why: "Owner B — 실제 Luna 항목별 점수" },
  { file: "App.tsx", source: app, needle: "어디서 점수가 오르고 내렸는지", count: 1, why: "박스 1 점수 상세보기" },
  { file: "App.tsx", source: app, needle: "무료 AI 결과 다시 보기", count: 2, why: "Owner 요청에 따라 홈과 새 평가에서 체험 결과 복구" },
  { file: "App.tsx", source: app, needle: "무료 체험 동의 철회 및 임시 결과 삭제", count: 1, why: "Owner 요청으로 회원 기록과 분리된 체험 동의 철회" },
  { file: "App.tsx", source: app, needle: "더 자세히 알고 싶다면?", count: 1, why: "게스트 회원가입 안내 단일 표시" },
  { file: "Viral.tsx", source: viral, needle: "<StyleAdvice", count: 1, why: "Owner 요청으로 박스 3에 이목구비 분석 표시" },
  { file: "Viral.tsx", source: viral, needle: "사진 속 한 끗, 이렇게 살려봐", count: 1, why: "박스 3 숨은 느좋력 찾기 — 중복 선언 금지" },
  { file: "Advisor.tsx", source: advisor, needle: "recommendationsFor(aiAnalysis)", count: 1, why: "Owner W3 통합 추천" },
  { file: "Advisor.tsx", source: advisor, needle: "const { recommendedStyle } = item", count: 1, why: "Owner C-5 — 박스 3 추천 변화 강조" },
  { file: "Advisor.tsx", source: advisor, needle: "item.stylingMethod :", count: 1, why: "Owner C-5 — 추천 변화 아래에 구체적 손질법 표시" },
  { file: "Advisor.tsx", source: advisor, needle: "f.steps.map", count: 1, why: "Owner D-1 — 박스 3 추천 이유 다음에 실행 단계 표시" },
  { file: "App.tsx", source: app, needle: "<ViralPanel", count: 1, why: "ViralPanel 단일 마운트 (key 접두사는 AST·런타임 검사가 담당)" },
  { file: "App.tsx", source: app, needle: "<FaceDetails", count: 1, why: "W2 점수 상세의 세부 얼굴 분석" },
  { file: "App.tsx", source: app, needle: "<TrialEnd", count: 1, why: "W4 게스트 결과 하단 감지" },
  { file: "App.tsx", source: app, needle: "<ChallengeCard", count: 1, why: "친구 대결 단일 마운트 (key 접두사는 AST·런타임 검사가 담당)" },
  { file: "App.tsx", source: app, needle: "오늘 나 이대로 나가도 됨?", count: 1, why: "Owner W3 홈 핵심 카피" },
  { file: "App.tsx", source: app, needle: "외모정병러를 위한 데일리 외모체크 앱.", count: 1, why: "Owner W3 제품 소개" },
  { file: "App.tsx", source: app, needle: "외모 체크하기", count: 1, why: "홈 CTA" },
  { file: "App.tsx", source: app, needle: "갤러리에서 고르기", count: 1, why: "홈 갤러리 CTA" },
];

// ── Manifest: 삭제 확정 요소 (부활 금지) ─────────────────────────────────
const FORBIDDEN: { needle: string; why: string }[] = [
  { needle: 'className="hr-num"', why: "Owner W3-1 카드 번호 삭제" },
  { needle: "hr-advice-time", why: "Owner W3-1 시간 배지 삭제" },
  { needle: "hr-verdict-photo-empty", why: "Owner W1 빈 이미지 영역 삭제" },
  { needle: "hr-today-summary", why: "Owner W1 중복 요약 삭제" },
  { needle: "<AdvisorPanel", why: "Owner W3 단일 추천 카드" },
  { needle: "지금 고칠 것 TOP 3", why: "Owner W3 구 카드 삭제" },
  { needle: "바로 바꿔볼 부분 TOP 3", why: "Owner W3 구 카드 삭제" },
  { needle: "동의 안 하면 직접 재봐", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "반박 시 직접 측정 바람", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "오늘의 키워드", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "밀어서 보기", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "남이 보는 내 얼굴", why: "Owner 무료 AI 체험 개편에서 박스 2 삭제" },
  { needle: "남이 볼땐 어떨까", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "styleRecommendations.map", why: "Owner 요청으로 박스 3에서 추구미 추천 제거" },
  { needle: "해금하기", why: "숨은 느좋력으로 용어 확정" },
  { needle: "expectedScoreGain", why: "근거 없는 예상 상승량 제거 확정" },
  { needle: "함께 분석하는 데 동의해요", why: "Owner 삭제 지시 2026-12-27 — AI 맞춤 토글 하나로만 제어" },
  { needle: "기본 분석의 반영 항목에서 제외돼요", why: "Owner 중복 제거 지시 2026-12-27" },
  // display:contents 같은 일반 CSS 속성은 프로젝트 전체에서 금지하지 않는다.
  // 박스 래퍼 구조는 런타임 DOM 개수 계약이 검증한다.
];

describe("하네스: 중복 key (Orphan DOM 재발 방지)", () => {
  test("client/src 전체 tsx에 중복 key 형제 없음", () => {
    for (const f of tsxFiles("client/src")) {
      expect(duplicateKeyViolations(read(f)), f).toEqual([]);
      expect(bareMeasurementKeyViolations(read(f)), f).toEqual([]);
    }
  });

  test("위반 케이스를 실제로 잡는다 (사고 재현 형태)", () => {
    const bad = `const x = <>{cond && <ViralPanel key={display.measurementId} />}{saved && <ChallengeCard key={display.measurementId} />}</>;`;
    expect(duplicateKeyViolations(bad).length).toBe(1);
    expect(bareMeasurementKeyViolations(bad).length).toBe(2);
    const good = `const x = <><ViralPanel key={\`viral-\${id}\`} /><ChallengeCard key={\`challenge-\${id}\`} /></>;`;
    expect(duplicateKeyViolations(good)).toEqual([]);
    expect(bareMeasurementKeyViolations(good)).toEqual([]);
  });

  test("AST 검사: 동일 타입·HTML·Fragment 형제 충돌도 잡는다", () => {
    expect(duplicateKeyViolations(`const x = <div><span key="a" /><span key="a" /></div>;`).length).toBe(1);
    expect(duplicateKeyViolations(`const x = <div><A key={id} /><A key={id} /></div>;`).length).toBe(1);
    expect(duplicateKeyViolations(
      `import { Fragment } from "react"; const x = <div><Fragment key={id} /><B key={id} /></div>;`).length).toBe(1);
    expect(duplicateKeyViolations(`const x = [<A key={id} />, <B key={id} />];`).length).toBe(1);
  });

  test("AST 검사: 다른 부모의 동일 key와 삼항 대안은 허용", () => {
    expect(duplicateKeyViolations(
      `const x = <><div><A key={id} /></div><div><B key={id} /></div></>;`)).toEqual([]);
    expect(duplicateKeyViolations(
      `const x = <div>{cond ? <A key={id} /> : <B key={id} />}</div>;`)).toEqual([]);
    // 리스트 아이템 key는 bare measurementId 금지 대상이 아니다.
    expect(bareMeasurementKeyViolations(
      `const x = <ul>{items.map(p => <li key={p.measurementId} />)}</ul>;`)).toEqual([]);
  });

  test("동적 key는 정적 충돌로 단정하지 않고 런타임 대상으로 분류", () => {
    const src = `const x = <div><A key={makeKey()} /><B key={makeKey()} /></div>;`;
    expect(duplicateKeyViolations(src)).toEqual([]);
    expect(dynamicKeySites(src).length).toBe(2);
  });
});

describe("하네스: 필수 요소 manifest (누락·무단 삭제·중복 선언 방지)", () => {
  for (const r of REQUIRED) {
    test(`${r.file}: "${r.needle.slice(0, 40)}" 정확히 ${r.count}회 — ${r.why}`, () => {
      expect(countOccurrences(r.source, r.needle)).toBe(r.count);
    });
  }
  test("위반 케이스를 실제로 잡는다 (사진 슬롯 삭제/박스 중복)", () => {
    expect(countOccurrences(app.replace("hr-verdict-photo", ""), "className=\"hr-verdict-photo\"")).toBe(0);
    expect(countOccurrences(viral + viral, "사진 속 한 끗, 이렇게 살려봐")).toBe(2);
  });
});

describe("하네스: 삭제 확정 요소 부활 방지", () => {
  // 삭제 확정 검사는 관련 화면(홈/결과)으로 한정한다. 다른 화면·문서의
  // 언급까지 막지 않는다.
  const scoped = app + viral + advisor;
  for (const f of FORBIDDEN) {
    test(`"${f.needle}" 없음 — ${f.why}`, () => {
      expect(scoped).not.toContain(f.needle);
    });
  }
});

describe("하네스: 결과 화면 순서·간격 계약", () => {
  test("점수/팩폭 사진 → 박스1 → ViralPanel(3) → ChallengeCard 순서", () => {
    const order = [
      'className="hr-hero-verdict"',
      "<VerdictPhoto key={verdictPhoto}",
      "어디서 점수가 오르고 내렸는지",
      "<ViralPanel",
      "<ChallengeCard",
    ];
    const idx = order.map((t) => app.indexOf(t));
    expect(idx.every((v) => v >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  test("박스 간격 16px 단일 규격", () => {
    // 클래스 순서·공백 차이는 허용하고 규격 값만 본다.
    expect(css).toMatch(/\.hr-viral-panel\{[^}]*gap:\s*16px/);
    expect(css).toMatch(/\.hr-verdict-photo\{[^}]*aspect-ratio:\s*4\/3/);
    expect(css).toMatch(/\.hr-verdict-photo\{[^}]*border-radius:\s*26px/);
  });
});
