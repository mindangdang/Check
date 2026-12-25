-- 학습형 느좋력 엔진 (neujoh-learned-1.0.0) 관리자 학습 데이터.
-- 원본 이미지는 저장하지 않는다: image_ref는 관리자 보관 위치 참조,
-- embedding은 파생 벡터(JSON)만 보관한다. 학습 권한이 확보된 사진만
-- 등록하는 것이 정책이며 usage_permission에 근거를 기록한다.
CREATE TABLE training_samples (
  id TEXT PRIMARY KEY,
  image_ref TEXT NOT NULL,
  subject_group_id TEXT NOT NULL,
  gender TEXT NOT NULL,
  aesthetic_tier TEXT NOT NULL,
  style_tags TEXT NOT NULL DEFAULT '[]',
  source_type TEXT NOT NULL,
  usage_permission TEXT NOT NULL,
  embedding TEXT,
  local_features TEXT,
  embedding_version TEXT,
  feature_version TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE training_pairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sample_a_id TEXT NOT NULL,
  sample_b_id TEXT NOT NULL,
  label REAL NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE learned_models (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model_version TEXT NOT NULL UNIQUE,
  artifact TEXT NOT NULL,
  status TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
