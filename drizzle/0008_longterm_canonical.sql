-- 장기기록(과거/현재 사진 + VLM 비교 cache)과 canonical inference
-- 결과 저장. checks/baseline과 분리 — 과거 사진은 일일 통계·기준선에
-- 반영하지 않는다. 기존 migration은 수정하지 않는다.
CREATE TABLE longterm_photos (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  date_precision TEXT NOT NULL,
  date_key TEXT,
  exif_date_key TEXT,
  image_base64 TEXT NOT NULL,
  thumb_base64 TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
  sha256 TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  storage_consent_version TEXT NOT NULL,
  training_consent INTEGER NOT NULL DEFAULT 0,
  training_consent_version TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE longterm_comparisons (
  id TEXT PRIMARY KEY,
  cache_key TEXT NOT NULL UNIQUE,
  question_id TEXT NOT NULL,
  past_photo_id TEXT NOT NULL,
  current_photo_id TEXT NOT NULL,
  past_sha256 TEXT NOT NULL,
  current_sha256 TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model_version TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX longterm_comparisons_past_idx ON longterm_comparisons (past_photo_id);
--> statement-breakpoint
CREATE INDEX longterm_comparisons_current_idx ON longterm_comparisons (current_photo_id);
--> statement-breakpoint
CREATE TABLE canonical_inference_results (
  measurement_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  score INTEGER,
  result TEXT NOT NULL,
  model_sha256 TEXT,
  artifact_sha256 TEXT,
  created_at INTEGER NOT NULL
);
