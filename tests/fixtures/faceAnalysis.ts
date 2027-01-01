import { FACE_CONTENT_VERSION } from "../../server/src/shared/viral";

export function faceAnalysis() {
  const facts = ["arch", "middle", "lipFlakes", "cover", "coveredBrow", "eyeUp", "noseWidth", "even", "mood", "wide", "flat", "style"]
    .map(id => ({ id, confidence: "high" }));
  const recommendations = [
    ["coveredBrow", "sweepBangs"], ["arch", "softArch"], ["lipFlakes", "lipBalm"], ["cover", "lowerFrame"],
  ].map(([observationRef, action]) => ({ observationRef, interpretationRef: observationRef === "arch" ? "browEye" : observationRef, action, followUp: null as string | null, colorHex: null as string | null, timing: "now", estimatedSeconds: 30 }));
  const score = (scope: string, observationRef: string) => ({ level: 7, scope, observationRef, limitation: null, improvement: null });
  return {
    analysis: {
      schemaVersion: FACE_CONTENT_VERSION, status: "assessable", facts, recommendations,
      relations: ["browEye", "middleHair", "frameBrow"],
      currentStyle: { styleIds: [], evidence: [] }, styleRecommendations: [], tags: [], limitations: [],
      cameraAnalysis: { verdict: "no_major_issue", observations: [] as { id: string; confidence: string }[], recommendations: [], limitations: [] },
    },
    experimental: { categories: {
      harmony: score("harmony", "arch"), skin: score("skin", "even"),
      styling: score("styling", "style"), vibe: score("vibe", "mood"),
    } },
  };
}
