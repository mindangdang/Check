import { describe, expect, test } from "bun:test";
import { sha256Hex, validateEmbedding, computeSemanticFeatures, ENCODER_DIM } from "../server/src/shared/learnedEngine";
import { validateAnalysisResult } from "../server/src/shared/analysisContract";
import { buildVisionResponseFormat } from "../standalone/vision";
import { validateInferenceImage } from "../standalone/inference";
import { z } from "zod";

describe("ai hardening", () => {
  test("sha256 known vector", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  test("embedding validation rejects zero/wrong dim", () => {
    expect(validateEmbedding(new Array(ENCODER_DIM).fill(0)).ok).toBe(false);
    expect(validateEmbedding([1,2,3]).ok).toBe(false);
    const v = new Array(ENCODER_DIM).fill(0); v[0]=1;
    expect(validateEmbedding(v).ok).toBe(true);
  });
  test("semantic features dot product", () => {
    const v = new Array(ENCODER_DIM).fill(0); v[0]=1;
    const r = computeSemanticFeatures(v, [{key:"hair", vector:v}]);
    expect(r.ok).toBe(true);
  });
  test("vision strict structured output for openai", () => {
    const fmt = buildVisionResponseFormat({baseUrl:"https://api.openai.com/v1"}, z.object({a:z.string()}));
    expect(fmt.responseFormat.type).toBe("json_schema");
  });
  test("inference image magic mismatch rejected", () => {
    expect(() => validateInferenceImage({dataBase64: Buffer.from("notimage").toString("base64"), mimeType:"image/jpeg"}, {maxBase64Chars:2000000,maxImageBytes:1500000,maxPixels:16777216,maxDimension:4096})).toThrow();
  });
  test("analysis contract rejects inconsistent complete", () => {
    const r = validateAnalysisResult({status:"complete"} as never);
    expect(r.ok).toBe(false);
  });
});
