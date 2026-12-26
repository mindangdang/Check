import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const app = readFileSync("client/src/App.tsx", "utf8");
const lt = readFileSync("client/src/LongTerm.tsx", "utf8");
const css = readFileSync("client/src/theme.css", "utf8");

describe("기록 탭 장기비교 노출 / MY 토글", () => {
  test("MY에는 AI 맞춤 토글이 없고 홈에는 있다", () => {
    expect(app.match(/\{aiToggle\}/g)?.length).toBe(1);
  });
  test("장기비교가 기록 추이보다 먼저 렌더된다", () => {
    expect(app.indexOf("<LongTermSection")).toBeLessThan(
      app.indexOf('id="historyTitle"'),
    );
  });
  test("세 질문·첨부 흐름이 게스트에게도 보인다", () => {
    expect(lt).toContain("예전 사진과 비교하기");
    expect(lt).toContain("요즘 뭐가 신경 쓰여?");
    expect(lt).toContain('role="radiogroup"');
    expect(lt).toContain('role="radio"');
    expect(lt).toContain("예전 사진 첨부");
    expect(lt).toContain("갤러리에서 예전 사진 고르기");
    expect(lt).toContain("지금 사진 첨부");
    expect(lt).toContain("지금 찍거나, 갤러리에서 고르기");
    expect(lt).toContain("비교해보기");
    // 게스트 분기에서도 질문이 렌더된다 (questions 공용 블록)
    expect(lt.indexOf("if (guest)")).toBeLessThan(lt.indexOf("{questions}"));
  });
  test("첨부 사진 썸네일이 없고 텍스트 상태만 표시한다", () => {
    expect(lt).not.toContain("thumbBase64}</span>");
    expect(lt).not.toMatch(/<img[^>]*thumb/);
    expect(lt).not.toContain("previewUrl} alt");
    expect(lt).toContain("예전 사진 첨부됨");
    expect(lt).toContain("바꾸기");
  });
  test("비교 결과 순서: 핵심 답변 → 달라진 점 → 지금 고칠 것 → 촬영 조건", () => {
    const order = ["핵심 답변", "달라진 점", "지금 고칠 것", "촬영 조건 차이"];
    const base = lt.indexOf("mock-result");
    const idx = order.map((t) => lt.indexOf(t, base));
    expect(idx.every((v) => v >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });
});

describe("기록 탭 목업 구조", () => {
  test("추이는 SVG 라인 차트 + 평균/최고/최근, 버전 분리", () => {
    expect(app).toContain("느좋력 추이");
    expect(app).toContain("mock-chart-line");
    expect(app).toContain("chartSeries");
    expect(app).toContain("산정 방식이 다른 기록은 섞지 않아요");
    for (const label of ["평균", "최고", "최근", "7일", "30일", "전체"]) {
      expect(app).toContain(label);
    }
  });
  test("지난 기록은 초기 5개 + 더보기, 클릭 시 결과로 이동", () => {
    expect(app).toContain("지난 기록");
    expect(app).toContain("useState(5)");
    expect(app).toContain("이전 기록 더 보기");
    expect(app).toContain("mock-row-verdict");
    expect(app).toContain("mock-row-delta");
  });
});

describe("MY 탭 목업 구조", () => {
  test("프로필 → 성별 → 설정 → 내 데이터 → 버전 순서", () => {
    const order = [
      "mock-profile",
      'id="genderTitle"',
      'id="settingsTitle"',
      'id="dataTitle"',
      "mock-version",
    ];
    const idx = order.map((t) => app.indexOf(t));
    expect(idx.every((v) => v >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });
  test("설정에는 알림·학습형 채점 전송 동의만, 삭제는 inline confirm", () => {
    expect(app).toContain("학습형 채점 전송 동의");
    expect(app).toContain("기록 전체 삭제");
    expect(app).toContain("mock-confirm");
    expect(app).toContain("삭제하기");
    expect(app).toContain("기록 내보내기");
  });
});

describe("기록 탭 사진 제거 / 중립 그레이", () => {
  test("기록 목록·빈 상태에 사진 썸네일이 없다", () => {
    expect(app).not.toContain("hist-thumb");
    expect(app).not.toContain("meme-empty");
    expect(css).not.toContain(".hist-thumb");
  });
  test("모래색 팔레트가 없고 중립 그레이를 쓴다", () => {
    for (const sand of ["#faf9f7", "#f3f1ee", "#6f6a66", "#e7e2dc", "#f5f2ef", "#a89f98", "#f3ecdd", "#f1ece2", "#b7791f", "#16130e"]) {
      // 주석의 치환 사유 기록은 제외하고 실제 선언만 검사한다
      const decl = css.replace(/\/\*[\s\S]*?\*\//g, "");
      expect(decl.toLowerCase()).not.toContain(sand);
    }
    expect(css).toContain("--bg: #fafafa");
    expect(css).toContain("--sub: #6b6b6b");
  });
  test("목업 규격: 글래스 카드·질문·step·CTA·스위치·탭바", () => {
    for (const spec of [
      "blur(16px) saturate(1.5)",
      "border-radius:26px",
      "min-height:54px;padding:13px 15px",
      "min-height:62px;padding:12px 15px",
      "1.5px dashed",
      "width:52px;height:44px",
      "translateX(20px)",
      "blur(18px) saturate(1.4)",
      "min-width:56px;min-height:44px",
      "safe-area-inset-bottom",
    ]) {
      expect(css).toContain(spec);
    }
  });
});
