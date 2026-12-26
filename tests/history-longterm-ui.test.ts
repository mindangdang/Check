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
