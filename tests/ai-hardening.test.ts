import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../server/src/shared/contentHash";
import { buildVisionResponseFormat } from "../standalone/vision";
import { z } from "zod";

describe("ai hardening", () => {
  test("sha256 known vector", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  test("vision strict structured output for openai", () => {
    const fmt = buildVisionResponseFormat({baseUrl:"https://api.openai.com/v1"}, z.object({a:z.string()}));
    expect(fmt.responseFormat.type).toBe("json_schema");
  });
});
