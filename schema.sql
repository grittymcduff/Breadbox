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
  kind        TEXT NOT NULL,             -- 'health', or 'child' (a parent's consent for a child profile)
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

-- Version 2 encryption: each device has its own key pair, and each section's key
-- is handed to a device by wrapping it for that device's public key.
CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pubkey      TEXT NOT NULL,             -- public half only; the private half never leaves the device
  label       TEXT,
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS keyring (
  circle_id   TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  device_id   TEXT NOT NULL,             -- a device id, 'recovery' (the team recovery key) or 'legacy' (upgrade from version 1)
  section     TEXT NOT NULL,             -- core, care, docs or money
  epoch       INTEGER NOT NULL,          -- goes up each time the section gets a new key
  wrapped     TEXT NOT NULL,             -- the section key, encrypted so only that device can open it
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (circle_id, device_id, section, epoch)
);

-- One row per section key ever made, so two people can't make competing new keys at once.
CREATE TABLE IF NOT EXISTS epochs (
  circle_id   TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  section     TEXT NOT NULL,
  epoch       INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (circle_id, section, epoch)
);

-- Push notifications. The app encrypts each notification for each device itself,
-- so the server only stores and forwards ciphertext it can't read.
CREATE TABLE IF NOT EXISTS push_subs (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    TEXT NOT NULL UNIQUE,      -- the browser's push service address
  p256dh      TEXT NOT NULL,             -- that browser's public key, used by the app to encrypt
  auth        TEXT NOT NULL,
  label       TEXT,
  created_at  INTEGER NOT NULL
);
-- Reminders scheduled ahead of time (already encrypted), sent by the cron trigger.
CREATE TABLE IF NOT EXISTS push_queue (
  circle_id   TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  sub_id      TEXT NOT NULL,
  tag         TEXT NOT NULL,             -- e.g. r:2026-12-08:m1@08:00, so a reminder can be replaced or cancelled
  fire_at     INTEGER NOT NULL,
  body        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (sub_id, tag)
);
