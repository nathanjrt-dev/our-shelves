-- Our shelves: database tables
CREATE TABLE IF NOT EXISTS items (
  kind TEXT NOT NULL,          -- books | journal | current | meta
  id TEXT NOT NULL,
  data TEXT NOT NULL,          -- JSON
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS blobs (
  name TEXT PRIMARY KEY,       -- 'kindle' = the current screensaver image
  data BLOB NOT NULL,
  etag TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rev (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT OR IGNORE INTO rev (k, v) VALUES ('state', 1);
CREATE TABLE IF NOT EXISTS config (
  k TEXT PRIMARY KEY,          -- 'ai' = which AI integration is on; 'key_<provider>' = its API key
  v TEXT NOT NULL
);
