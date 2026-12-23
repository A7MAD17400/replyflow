-- Cloudflare D1 Schema for ReplyFlow (24/7 Serverless State + Queue)
CREATE TABLE IF NOT EXISTS app_state (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
