-- Database schema. The server stores who belongs to which care circle and
-- encrypted blobs it cannot read. No names of medicines, appointments or notes
-- are ever stored in readable form.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  provider      TEXT NOT NULL,             -- 'apple' | 'google' | 'email' | 'dev'
  provider_sub  TEXT NOT NULL,             -- stable id from the provider
  email         TEXT,                      -- may be an Apple private relay address
  display_name  TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  UNIQUE (provider, provider_sub)
);

-- One circle per person being cared for.
CREATE TABLE IF NOT EXISTS circles (
  id          TEXT PRIMARY KEY,
  created_by  TEXT NOT NULL,                 -- may outlive the account that made it
  created_at  INTEGER NOT NULL
);

-- Roles: owner (full control), caregiver (edit), aide (check off doses, read),
-- viewer (read only), recipient (the person cared for: their simple view).
CREATE TABLE IF NOT EXISTS members (
  circle_id     TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role          TEXT NOT NULL,
  display_name  TEXT NOT NULL DEFAULT '',
  joined_at     INTEGER NOT NULL,
  PRIMARY KEY (circle_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_by_user ON members(user_id);

-- The circle's care data, encrypted on the device with the circle key.
-- version increases on every save so two editors can't overwrite each other.
CREATE TABLE IF NOT EXISTS circle_data (
  circle_id   TEXT PRIMARY KEY REFERENCES circles(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  iv          TEXT NOT NULL,
  ciphertext  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT NOT NULL
);

-- Invites. The secret half of an invite link lives only in the link's #fragment,
-- which browsers never send to the server. The server keeps the circle key
-- wrapped with that secret, so it can hand it over but cannot open it.
CREATE TABLE IF NOT EXISTS invites (
  id           TEXT PRIMARY KEY,
  circle_id    TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  role         TEXT NOT NULL,
  wrapped_key  TEXT NOT NULL,
  wrap_iv      TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  used_by      TEXT,
  used_at      INTEGER
);

-- One-time email sign-in links (hashed).
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash  TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- Server settings: schema version and the session-signing key (created on first run).
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- A record of each person's agreement to store the health information they
-- enter (required by Connecticut and Washington consumer health data laws).
CREATE TABLE IF NOT EXISTS consents (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,             -- 'health'
  version     TEXT NOT NULL,             -- which wording they agreed to
  agreed_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
);

-- Document vault: photos and PDFs (insurance card, power of attorney...).
-- Encrypted on the device with the circle's key; the server can't open them.
-- Titles and file types live in the circle's encrypted data, not here.
CREATE TABLE IF NOT EXISTS docs (
  circle_id   TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  id          TEXT NOT NULL,
  iv          TEXT NOT NULL,
  ciphertext  TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (circle_id, id)
);
