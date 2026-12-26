import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT UNIQUE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  completed_at TEXT,
  source TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_occurred ON events(occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_status ON events(status, kind, due_at);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  text TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_deliveries_pending ON deliveries(status, next_attempt_at, created_at);
`;

function parseEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    project: row.project,
    owner: row.owner,
    priority: row.priority,
    occurredAt: row.occurred_at,
    dueAt: row.due_at,
    status: row.status,
    completedAt: row.completed_at,
    source: row.source,
    metadata: JSON.parse(row.metadata),
    createdAt: row.created_at,
  };
}

function parseDelivery(row) {
  if (!row) return null;
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    channel: row.channel,
    text: row.text,
    metadata: JSON.parse(row.metadata),
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    sentAt: row.sent_at,
  };
}

/** Small synchronous repository around Node's built-in SQLite driver. */
export class SqliteStore {
  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    this.closed = false;
  }

  insertEvent(event) {
    if (event.dedupeKey) {
      const old = this.getEventByDedupe(event.dedupeKey);
      if (old) return { event: old, duplicate: true };
    }
    try {
      this.db.prepare(`
        INSERT INTO events (id, dedupe_key, kind, title, summary, project, owner, priority,
          occurred_at, due_at, status, completed_at, source, metadata, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(event.id, event.dedupeKey, event.kind, event.title, event.summary, event.project,
        event.owner, event.priority, event.occurredAt, event.dueAt, event.status, event.completedAt,
        event.source, JSON.stringify(event.metadata), event.createdAt);
      return { event, duplicate: false };
    } catch (error) {
      if (event.dedupeKey && /UNIQUE constraint failed: events\.dedupe_key/.test(error.message)) {
        return { event: this.getEventByDedupe(event.dedupeKey), duplicate: true };
      }
      throw error;
    }
  }

  getEvent(id) {
    return parseEvent(this.db.prepare('SELECT * FROM events WHERE id = ?').get(id));
  }

  getEventByDedupe(key) {
    return parseEvent(this.db.prepare('SELECT * FROM events WHERE dedupe_key = ?').get(key));
  }

  completeEvent(id, at) {
    const current = this.getEvent(id);
    if (!current) return { event: null, changed: false };
    if (current.status === 'done') return { event: current, changed: false };
    const stamp = (at instanceof Date ? at : new Date(at)).toISOString();
    this.db.prepare("UPDATE events SET status = 'done', completed_at = ? WHERE id = ?").run(stamp, id);
    return { event: this.getEvent(id), changed: true };
  }

  listOpenEvents() {
    return this.db.prepare("SELECT * FROM events WHERE status = 'open' ORDER BY created_at, id").all().map(parseEvent);
  }

  listOccurred(fromIso, untilIso) {
    return this.db.prepare('SELECT * FROM events WHERE occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at, id')
      .all(fromIso, untilIso).map(parseEvent);
  }

  listCompleted(fromIso, untilIso) {
    return this.db.prepare("SELECT * FROM events WHERE status = 'done' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at, id")
      .all(fromIso, untilIso).map(parseEvent);
  }

  listEvents() {
    return this.db.prepare('SELECT * FROM events ORDER BY occurred_at, id').all().map(parseEvent);
  }

  insertDelivery({ dedupeKey, channel, text, metadata = {}, now }) {
    const stamp = (now instanceof Date ? now : new Date(now)).toISOString();
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO deliveries (id, dedupe_key, channel, text, metadata, status, attempts, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)
    `).run(randomUUID(), dedupeKey, channel, text, JSON.stringify(metadata), stamp, stamp);
    return { enqueued: result.changes === 1 };
  }

  supersedePending(dedupeKey) {
    return this.db.prepare("UPDATE deliveries SET status = 'superseded' WHERE dedupe_key = ? AND status = 'pending'")
      .run(dedupeKey).changes;
  }

  getDeliveryByDedupe(key) {
    return parseDelivery(this.db.prepare('SELECT * FROM deliveries WHERE dedupe_key = ?').get(key));
  }

  listDeliveries() {
    return this.db.prepare('SELECT * FROM deliveries ORDER BY created_at, id').all().map(parseDelivery);
  }

  listPending(nowIso, limit = 50) {
    return this.db.prepare(`
      SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ?
      ORDER BY next_attempt_at, created_at, id LIMIT ?
    `).all(nowIso, limit).map(parseDelivery);
  }

  markDeliverySent(id, now, attempts) {
    const stamp = (now instanceof Date ? now : new Date(now)).toISOString();
    this.db.prepare("UPDATE deliveries SET status = 'sent', attempts = ?, sent_at = ?, last_error = NULL WHERE id = ?")
      .run(attempts, stamp, id);
  }

  markDeliveryRetry(id, { attempts, nextAttemptAt, error, dead }) {
    this.db.prepare('UPDATE deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?')
      .run(dead ? 'dead' : 'pending', attempts, nextAttemptAt, String(error).slice(0, 500), id);
  }

  stats() {
    const events = this.db.prepare('SELECT kind, status, COUNT(*) AS n FROM events GROUP BY kind, status').all();
    const deliveries = this.db.prepare('SELECT status, COUNT(*) AS n FROM deliveries GROUP BY status').all();
    return { events: Object.fromEntries(events.map((r) => [`${r.kind}:${r.status}`, r.n])),
      deliveries: Object.fromEntries(deliveries.map((r) => [r.status, r.n])) };
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
