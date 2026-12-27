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

/** 같은 key 식을 서로 다른 컴포넌트(대문자 태그)가 공유하면 위반 목록 반환.
 *  Orphan DOM 사고의 정확한 형태: <ViralPanel key={id}/> + <ChallengeCard key={id}/> */
export function duplicateKeyViolations(source: string): string[] {
  const byExpr = new Map<string, Set<string>>();
  for (const m of source.matchAll(/<([A-Z][A-Za-z0-9]*)\b[^>]*?\bkey=\{([^}]*)\}/gs)) {
    const expr = m[2]!.trim();
    if (!byExpr.has(expr)) byExpr.set(expr, new Set());
    byExpr.get(expr)!.add(m[1]!);
  }
  return [...byExpr.entries()]
    .filter(([, tags]) => tags.size > 1)
    .map(([expr, tags]) => `key={${expr}} shared by ${[...tags].join(", ")}`);
}

/** 접두사 없는 bare measurementId key 금지 — 형제 충돌의 씨앗. */
export function bareMeasurementKeyViolations(source: string): string[] {
  // 컴포넌트(대문자 태그) 리마운트 key만 대상. 목록 아이템 key={p.measurementId}는
  // 정상적인 리스트 key라 제외한다 (Evaluation.tsx 실측).
  return [...source.matchAll(/<([A-Z][A-Za-z0-9]*)\b[^>]*?\bkey=\{\s*[\w.]*measurementId\s*\}/gs)]
    .map((m) => `bare measurementId key on <${m[1]}>`);
}

export function countOccurrences(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

// ── Manifest: 필수 요소 (삭제·누락 금지, 정확히 N회) ─────────────────────
// 각 항목은 Owner 지시로 확정된 화면 계약이다. 근거는 복기 문서 참조.
const REQUIRED: { file: string; source: string; needle: string; count: number; why: string }[] = [
  { file: "App.tsx", source: app, needle: 'className="verdict hr-verdict-big">{verdictOf(display)}', count: 1, why: "팩폭 중심문장 — 2회 사라진 전례" },
  { file: "App.tsx", source: app, needle: 'className="hr-today-summary">오늘 상태:', count: 1, why: "오늘 상태 요약" },
  { file: "App.tsx", source: app, needle: "<b>점수 상세보기</b>", count: 1, why: "박스 1" },
  { file: "Viral.tsx", source: viral, needle: '<NumCard num={2} title="남이 보는 내 얼굴"', count: 1, why: "박스 2 — 중복 선언 금지" },
  { file: "Viral.tsx", source: viral, needle: '<NumCard num={3} title="숨은 느좋력 찾기"', count: 1, why: "박스 3 — 중복 선언 금지" },
  { file: "Advisor.tsx", source: advisor, needle: "<b>지금 고칠 것 TOP 3</b>", count: 1, why: "박스 4" },
  { file: "App.tsx", source: app, needle: "<ViralPanel key={`viral-${display.measurementId}`}", count: 1, why: "ViralPanel 단일 마운트 + key 접두사" },
  { file: "App.tsx", source: app, needle: "<ChallengeCard key={`challenge-${display.measurementId}`}", count: 1, why: "친구 대결 단일 마운트 + key 접두사" },
  { file: "App.tsx", source: app, needle: "외모정병러를 위한", count: 1, why: "홈 카피" },
  { file: "App.tsx", source: app, needle: "외모 체크하기", count: 1, why: "홈 CTA" },
  { file: "App.tsx", source: app, needle: "갤러리에서 고르기", count: 1, why: "홈 갤러리 CTA" },
];

// ── Manifest: 삭제 확정 요소 (부활 금지) ─────────────────────────────────
const FORBIDDEN: { needle: string; why: string }[] = [
  { needle: "동의 안 하면 직접 재봐", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "반박 시 직접 측정 바람", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "오늘의 키워드", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "밀어서 보기", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "남이 볼땐 어떨까", why: "Owner 삭제 지시 2026-12-26" },
  { needle: "해금하기", why: "숨은 느좋력으로 용어 확정" },
  { needle: "expectedScoreGain", why: "근거 없는 예상 상승량 제거 확정" },
  { needle: "display:contents", why: "박스 래퍼는 실제 flex 컨테이너 유지" },
];

describe("하네스: 중복 key (Orphan DOM 재발 방지)", () => {
  test("client/src 전체 tsx에 중복 key 형제 없음", () => {
    for (const f of tsxFiles("client/src")) {
      expect(duplicateKeyViolations(read(f)), f).toEqual([]);
      expect(bareMeasurementKeyViolations(read(f)), f).toEqual([]);
    }
  });

  test("위반 케이스를 실제로 잡는다 (사고 재현 형태)", () => {
    const bad = `<ViralPanel key={display.measurementId} /><ChallengeCard key={display.measurementId} />`;
    expect(duplicateKeyViolations(bad).length).toBe(1);
    expect(bareMeasurementKeyViolations(bad).length).toBe(2);
    const good = `<ViralPanel key={\`viral-\${id}\`} /><ChallengeCard key={\`challenge-\${id}\`} />`;
    expect(duplicateKeyViolations(good)).toEqual([]);
  });
});

describe("하네스: 필수 요소 manifest (누락·무단 삭제·중복 선언 방지)", () => {
  for (const r of REQUIRED) {
    test(`${r.file}: "${r.needle.slice(0, 40)}" 정확히 ${r.count}회 — ${r.why}`, () => {
      expect(countOccurrences(r.source, r.needle)).toBe(r.count);
    });
  }
  test("위반 케이스를 실제로 잡는다 (팩폭 삭제/박스 중복)", () => {
    expect(countOccurrences(app.replace('className="verdict hr-verdict-big">{verdictOf(display)}', ""), 'className="verdict hr-verdict-big">{verdictOf(display)}')).toBe(0);
    expect(countOccurrences(viral + viral, '<NumCard num={2} title="남이 보는 내 얼굴"')).toBe(2);
  });
});

describe("하네스: 삭제 확정 요소 부활 방지", () => {
  const allClient = tsxFiles("client/src").map(read).join("\n") + css;
  for (const f of FORBIDDEN) {
    test(`"${f.needle}" 없음 — ${f.why}`, () => {
      expect(allClient).not.toContain(f.needle);
    });
  }
});

describe("하네스: 결과 화면 순서·간격 계약", () => {
  test("점수/팩폭 → 박스1 → ViralPanel(2·3) → AdvisorPanel(4) → ChallengeCard 순서", () => {
    const order = [
      'className="verdict hr-verdict-big"',
      "<b>점수 상세보기</b>",
      "<ViralPanel key=",
      "<AdvisorPanel",
      "<ChallengeCard key=",
    ];
    const idx = order.map((t) => app.indexOf(t));
    expect(idx.every((v) => v >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  test("박스 2 → 박스 3 순서 (Viral.tsx)", () => {
    expect(viral.indexOf('title="남이 보는 내 얼굴"'))
      .toBeLessThan(viral.indexOf('title="숨은 느좋력 찾기"'));
  });

  test("박스 간격 16px 단일 규격", () => {
    expect(css).toContain(".hr-viral-panel{display:flex;flex-direction:column;gap:16px");
    expect(css).toContain(".hr-verdict-big{font-size:26px;font-weight:800");
  });
});
