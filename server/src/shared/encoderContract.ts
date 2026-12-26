// Encoder 계약 단일 출처 (TS 측). Python 미러는
// training/encoder_contract.py이며, golden 테스트가 두 쪽 일치를 강제한다.
//
// encoder 교체는 파일 교체가 아니다: dim/전처리/crop/head/calibration/
// semantic bank/checksum이 함께 바뀌는 계약 변경이다. OpenAI CLIP은
// 모델카드 deployed-use out-of-scope로 RESEARCH_ONLY이며, production
// 후보 SigLIP2(Apache-2.0)도 실데이터 학습·품질 검증·Owner 승인 전에는
// 활성화하지 않는다.

export const CROP_VERSION = "head-crop-v1";
export const CROP_PAD = { left: 0.55, right: 0.55, top: 0.45, bottom: 0.85 } as const;

export const LOCAL_FEATURE_KEYS = [
  "cheekWidthRatio",
  "lowerFaceWidth",
  "jawSharpness",
  "eyeOpenness",
  "rednessAreaRatio",
  "blemishAreaRatio",
  "skinTexture",
  "glossDeviation",
] as const;

export interface EncoderContract {
  encoderId: string;
  modelId: string;
  revision: string;
  onnxSource: string;
  onnxRevision: string;
  embeddingDim: number;
  preprocessingVersion: string;
  preprocessing: {
    size: number;
    crop: "center" | "none";
    resample: "bicubic" | "bilinear";
    mean: readonly number[];
    std: readonly number[];
  };
  visionFile: string;
  license: string;
  deploymentRestriction: string | null;
  productionCandidate: boolean;
}

export const ENCODERS: Record<string, EncoderContract> = {
  "clip-vit-b-32": {
    encoderId: "clip-vit-b-32",
    modelId: "openai/clip-vit-base-patch32",
    revision: "3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268",
    onnxSource: "onnx-community/clip-vit-base-patch32-ONNX",
    onnxRevision: "b318363e9c2fe791fd691d44862bb4cd4d7accc5",
    embeddingDim: 512,
    preprocessingVersion: "clip-official-224-v1",
    preprocessing: {
      size: 224,
      crop: "center",
      resample: "bicubic",
      mean: [0.48145466, 0.4578275, 0.40821073],
      std: [0.26862954, 0.26130258, 0.27577711],
    },
    visionFile: "clip-vision-fp32.onnx",
    license: "MIT (code); weights repo에 라이선스 파일 없음",
    deploymentRestriction:
      "RESEARCH_ONLY — 모델카드가 deployed use를 out-of-scope로 명시. production 채점 금지, 내부 연구/smoke 전용",
    productionCandidate: false,
  },
  "siglip2-base-patch16-224": {
    encoderId: "siglip2-base-patch16-224",
    modelId: "google/siglip2-base-patch16-224",
    revision: "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2",
    onnxSource: "onnx-community/siglip2-base-patch16-224-ONNX",
    onnxRevision: "dedd1e35000301332db9d8d769b3c0f9d5af72ad",
    embeddingDim: 768,
    preprocessingVersion: "siglip2-official-224-v1",
    preprocessing: {
      size: 224,
      crop: "none",
      resample: "bilinear",
      mean: [0.5, 0.5, 0.5],
      std: [0.5, 0.5, 0.5],
    },
    visionFile: "siglip2-vision-fp32.onnx",
    license: "Apache-2.0 (모델카드 license: apache-2.0)",
    deploymentRestriction: null,
    productionCandidate: true,
  },
};

export const DEFAULT_RESEARCH_ENCODER = "clip-vit-b-32";
export const PRODUCTION_CANDIDATE_ENCODER = "siglip2-base-patch16-224";

/** 목적별 동의 버전. 문구가 바뀌면 버전을 올리고 재동의를 받는다. */
export const CONSENT_VERSIONS = {
  scoringTransmission: "scoring-transmission-v1",
  photoStorage: "longterm-photo-storage-v1",
  vlmComparison: "longterm-vlm-comparison-v1",
  trainingUse: "training-use-v1",
} as const;
export type ConsentPurpose = keyof typeof CONSENT_VERSIONS;

export function getEncoder(encoderId: string): EncoderContract | null {
  return ENCODERS[encoderId] ?? null;
}
