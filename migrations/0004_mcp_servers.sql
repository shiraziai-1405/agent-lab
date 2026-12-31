CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
