CREATE TABLE checks_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date_key TEXT NOT NULL UNIQUE,
  slot TEXT NOT NULL CHECK (slot IN ('morning', 'evening')),
  status TEXT NOT NULL CHECK (status IN ('valid', 'provisional')),
  score INTEGER NOT NULL CHECK (score >= 0 AND score <= 100),
  visual_score REAL NOT NULL CHECK (visual_score >= 0 AND visual_score <= 100),
  condition_score REAL CHECK (condition_score IS NULL OR (condition_score >= 0 AND condition_score <= 100)),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  categories TEXT NOT NULL,
  contributions TEXT,
  baseline_days INTEGER NOT NULL CHECK (baseline_days >= 0 AND baseline_days <= 60),
  highlights TEXT NOT NULL,
  improvement_points TEXT NOT NULL,
  visual_indicators TEXT NOT NULL,
  features TEXT NOT NULL,
  quality_ok INTEGER NOT NULL CHECK (quality_ok IN (0, 1)),
  algorithm_version TEXT NOT NULL,
  feature_schema_version TEXT NOT NULL DEFAULT 'legacy-1.0.0',
  calibration_version TEXT NOT NULL DEFAULT 'legacy-1.0.0',
  captured_at INTEGER,
  timezone TEXT,
  snapshot TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO checks_new (
  id, date_key, slot, status, score, visual_score, condition_score, confidence,
  categories, contributions, baseline_days, highlights, improvement_points,
  visual_indicators, features, quality_ok, algorithm_version,
  feature_schema_version, calibration_version, captured_at, timezone, snapshot,
  revision, created_at, updated_at
)
SELECT
  id, date_key, slot, status, score, visual_score, condition_score, confidence,
  categories, contributions, baseline_days, highlights, improvement_points,
  visual_indicators, features, quality_ok, algorithm_version,
  'legacy-1.0.0', 'legacy-1.0.0', NULL, NULL, NULL,
  1, created_at, updated_at
FROM checks;
--> statement-breakpoint
DROP TABLE checks;
--> statement-breakpoint
ALTER TABLE checks_new RENAME TO checks;
--> statement-breakpoint
CREATE TABLE anchor_baseline (
  id INTEGER PRIMARY KEY,
  snapshot TEXT NOT NULL,
  formed_at INTEGER NOT NULL
);
