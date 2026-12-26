CREATE TABLE IF NOT EXISTS viral_challenges (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, owner_score INTEGER NOT NULL,
  owner_tags TEXT NOT NULL DEFAULT '[]', owner_style_id TEXT, owner_self_estimate INTEGER,
  model_version TEXT, calibration_version TEXT, share_consent INTEGER NOT NULL DEFAULT 0,
  challenger_score INTEGER, challenger_tags TEXT, challenger_style_id TEXT,
  challenger_self_estimate INTEGER, challenger_model_version TEXT,
  challenger_calibration_version TEXT, challenger_consent INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS viral_friend_evals (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  photo_share_consent INTEGER NOT NULL DEFAULT 0, scores TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS content_analyses (
  cache_key TEXT PRIMARY KEY, result TEXT NOT NULL, created_at INTEGER NOT NULL
);
