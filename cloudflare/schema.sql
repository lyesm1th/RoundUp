-- RoundUp Cloudflare D1 schema (run once before starting the Worker).
-- Original local GeoZamir/ZIP database remains untouched.

CREATE TABLE IF NOT EXISTS setup_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1)
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'manager')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS objects (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  title TEXT NOT NULL,
  lat REAL,
  lon REAL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'assigned')),
  created_by TEXT NOT NULL REFERENCES users(id),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_objects_project ON objects(project_id);
CREATE INDEX IF NOT EXISTS idx_objects_author_status ON objects(created_by, status);

-- Server-side ACL. No access to objects assigned to other managers.
CREATE TABLE IF NOT EXISTS object_access (
  object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  can_edit INTEGER NOT NULL DEFAULT 1 CHECK (can_edit IN (0, 1)),
  assigned_by TEXT NOT NULL REFERENCES users(id),
  assigned_at TEXT NOT NULL,
  PRIMARY KEY(object_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_object_access_user ON object_access(user_id, object_id);

CREATE TABLE IF NOT EXISTS visits (
  id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
  manager_id TEXT NOT NULL REFERENCES users(id),
  visit_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_visits_object_day ON visits(object_id, visit_date DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_object_date ON messages(object_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(created_at, id);

-- Append-only change log. Author and date are not editable by managers.
CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_object ON activity(object_id, created_at DESC);

-- Password credentials and expiring sessions, additive migration.
CREATE TABLE IF NOT EXISTS user_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  login TEXT NOT NULL UNIQUE COLLATE NOCASE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  iterations INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS password_sessions (
  token_id TEXT PRIMARY KEY REFERENCES api_tokens(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_limits (
  key TEXT PRIMARY KEY,
  bucket INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);

-- CRM business stage is separate from assignment/access status.
CREATE TABLE IF NOT EXISTS object_crm (
  object_id TEXT PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK(stage IN ('new','in_progress','follow_up','completed')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS planned_visits (
  id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
  manager_id TEXT NOT NULL REFERENCES users(id),
  planned_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','done','cancelled')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_planned_visits_date ON planned_visits(planned_date,manager_id,status);
CREATE INDEX IF NOT EXISTS idx_planned_visits_object ON planned_visits(object_id,planned_date);

-- One primary responsible manager; other object ACL entries remain independent.
CREATE TABLE IF NOT EXISTS object_responsible (
  object_id TEXT PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id),
  assigned_by TEXT NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_object_responsible_user ON object_responsible(user_id);
-- Existing objects with exactly one active assigned manager have an unambiguous owner.
-- Explicitly cleared rows are retained, so future migrations never restore them.
INSERT OR IGNORE INTO object_responsible(object_id,user_id,assigned_by,updated_at)
SELECT a.object_id,MIN(a.user_id),MIN(a.assigned_by),MAX(a.assigned_at)
FROM object_access a JOIN users u ON u.id=a.user_id
WHERE u.active=1 AND u.role='manager'
GROUP BY a.object_id HAVING COUNT(*)=1;

-- Durable identity of each automatic archive record, independent of its local project.
CREATE TABLE IF NOT EXISTS import_receipts (
  id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
  visit_id TEXT NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_import_receipts_object ON import_receipts(object_id);

CREATE TABLE IF NOT EXISTS photo_budget (
  id INTEGER PRIMARY KEY CHECK(id=1),
  ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN(0,1)),
  init_token TEXT NOT NULL,
  started_at TEXT NOT NULL,
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(used_bytes>=0)
);
CREATE TABLE IF NOT EXISTS photo_reservations (
  storage_key TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL CHECK(size_bytes>0),
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS photo_budget_guard BEFORE INSERT ON photo_reservations
WHEN NOT EXISTS(SELECT 1 FROM photo_reservations WHERE storage_key=NEW.storage_key)
 AND NOT EXISTS(SELECT 1 FROM photo_budget WHERE id=1 AND ready=1 AND used_bytes+NEW.size_bytes<=8000000000)
BEGIN SELECT RAISE(ABORT,'ROUNDUP_PHOTO_BUDGET'); END;
CREATE TRIGGER IF NOT EXISTS photo_budget_count AFTER INSERT ON photo_reservations
BEGIN UPDATE photo_budget SET used_bytes=used_bytes+NEW.size_bytes WHERE id=1; END;


-- Web Push opt-in: endpoints and VAPID private keys never leave the server.
CREATE TABLE IF NOT EXISTS push_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  private_jwk TEXT NOT NULL,
  public_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint_hash TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth_secret TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id TEXT NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_reminder_day TEXT
);
CREATE INDEX IF NOT EXISTS idx_push_owner ON push_subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_push_token ON push_subscriptions(token_id);
