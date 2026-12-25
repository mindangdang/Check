ALTER TABLE checks ADD COLUMN measurement_id TEXT;
--> statement-breakpoint
ALTER TABLE checks ADD COLUMN payload_hash TEXT;
--> statement-breakpoint
ALTER TABLE checks ADD COLUMN model_version TEXT;
--> statement-breakpoint
ALTER TABLE checks ADD COLUMN config_version TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX checks_measurement_id_unique ON checks (measurement_id) WHERE measurement_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE baseline_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO baseline_state (id, revision, updated_at) VALUES (1, 0, 0);
--> statement-breakpoint
CREATE TABLE preference_pairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  choice TEXT NOT NULL CHECK (choice IN ('a', 'b', 'tie')),
  features_a TEXT NOT NULL,
  features_b TEXT NOT NULL,
  algorithm_version TEXT NOT NULL,
  feature_schema_version TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
