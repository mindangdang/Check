CREATE TABLE experiment_measurements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  experiment_type TEXT NOT NULL CHECK (experiment_type IN ('same_image_repeat','same_environment_repeat','lighting_variation','distance_variation','pose_variation','expression_variation','cross_date_comparison','pairwise_preference')),
  measurement_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  date_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('valid','provisional','retake')),
  score INTEGER CHECK (score IS NULL OR (score >= 0 AND score <= 100)),
  legacy_score INTEGER CHECK (legacy_score IS NULL OR (legacy_score >= 0 AND legacy_score <= 100)),
  snapshot TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX experiment_measurements_measurement_id_unique ON experiment_measurements (measurement_id);
--> statement-breakpoint
CREATE INDEX experiment_measurements_session_idx ON experiment_measurements (session_id);
--> statement-breakpoint
CREATE INDEX experiment_measurements_type_idx ON experiment_measurements (experiment_type);
--> statement-breakpoint
CREATE TABLE experiment_pairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  measurement_id_a TEXT NOT NULL,
  measurement_id_b TEXT NOT NULL,
  choice TEXT NOT NULL CHECK (choice IN ('a','b','tie')),
  created_at INTEGER NOT NULL,
  CHECK (measurement_id_a <> measurement_id_b)
);
--> statement-breakpoint
CREATE UNIQUE INDEX experiment_pairs_unique ON experiment_pairs (session_id, measurement_id_a, measurement_id_b);
--> statement-breakpoint
CREATE TABLE experiment_configs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  params TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX experiment_configs_name_unique ON experiment_configs (name);
