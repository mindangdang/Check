DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date_key TEXT NOT NULL UNIQUE,
  slot TEXT NOT NULL,
  status TEXT NOT NULL,
  score INTEGER NOT NULL,
  visual_score REAL NOT NULL,
  condition_score REAL,
  confidence REAL NOT NULL,
  categories TEXT NOT NULL,
  contributions TEXT,
  baseline_days INTEGER NOT NULL,
  highlights TEXT NOT NULL,
  improvement_points TEXT NOT NULL,
  visual_indicators TEXT NOT NULL,
  features TEXT NOT NULL,
  quality_ok INTEGER NOT NULL,
  algorithm_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE settings (
  id INTEGER PRIMARY KEY,
  alarm_enabled INTEGER NOT NULL DEFAULT 0,
  alarm_slot TEXT NOT NULL DEFAULT 'morning'
);
