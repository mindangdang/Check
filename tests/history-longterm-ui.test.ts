import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const app = readFileSync("client/src/App.tsx", "utf8");
const lt = readFileSync("client/src/LongTerm.tsx", "utf8");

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
    expect(lt.match(/LONGTERM_QUESTIONS\.map/g)?.length).toBe(2);
    expect(lt).toContain("① 예전 사진 첨부");
    expect(lt).toContain("② 지금 사진 첨부·촬영");
  });
});

describe("기록 탭 사진 제거 / 중립 그레이", () => {
  const css = readFileSync("client/src/theme.css", "utf8");
  test("기록 목록·빈 상태에 사진 썸네일이 없다", () => {
    expect(app).not.toContain("hist-thumb");
    expect(app).not.toContain("meme-empty");
    expect(css).not.toContain(".hist-thumb");
  });
  test("모래색 팔레트가 없고 중립 그레이를 쓴다", () => {
    for (const sand of ["#faf9f7", "#f3f1ee", "#6f6a66", "#e7e2dc", "#f5f2ef", "#a89f98"]) {
      expect(css.toLowerCase()).not.toContain(sand);
    }
    expect(css).toContain("--bg: #fafafa");
    expect(css).toContain("--sub: #6b6b6b");
  });
});
