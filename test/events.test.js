import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeEvent, ValidationError } from '../src/events.js';
import { SqliteStore } from '../src/store.js';

const NOW = new Date('2026-12-26T09:00:00Z');

test('normalizes a task and trims presentation fields', () => {
  const e = normalizeEvent({ title: '  提交周报  ', dueAt: '2026-12-26T10:00:00+01:00', owner: ' 示例甲 ', project: '示例项目', priority: 'HIGH' }, NOW);
  assert.equal(e.title, '提交周报');
  assert.equal(e.dueAt, '2026-12-26T09:00:00.000Z');
  assert.equal(e.priority, 'high');
  assert.equal(e.status, 'open');
  assert.equal(e.occurredAt, NOW.toISOString());
  assert.match(e.id, /^[0-9a-f-]{36}$/);
});

test('notice defaults priority and does not require due date', () => {
  const e = normalizeEvent({ kind: 'notice', title: '周五机房维护' }, NOW);
  assert.equal(e.priority, 'normal');
  assert.equal(e.dueAt, null);
});

test('rejects missing title, bad kind, priority and line breaks', () => {
  assert.throws(() => normalizeEvent({ title: ' ' }, NOW), ValidationError);
  assert.throws(() => normalizeEvent({ title: '甲', kind: 'meeting' }, NOW), /kind/);
  assert.throws(() => normalizeEvent({ title: '甲', priority: 'critical' }, NOW), /priority/);
  assert.throws(() => normalizeEvent({ title: '甲\n乙' }, NOW), /title/);
});

test('task requires valid deadline', () => {
  assert.throws(() => normalizeEvent({ title: '甲' }, NOW), /dueAt/);
  assert.throws(() => normalizeEvent({ title: '甲', dueAt: 'tomorrow-ish' }, NOW), /ISO/);
});

test('metadata must be small and plain JSON', () => {
  assert.throws(() => normalizeEvent({ kind: 'notice', title: '甲', metadata: [] }, NOW), /metadata/);
  assert.throws(() => normalizeEvent({ kind: 'notice', title: '甲', metadata: { huge: 'x'.repeat(9000) } }, NOW), /metadata/);
  const e = normalizeEvent({ kind: 'notice', title: '甲', metadata: { ticket: 42 } }, NOW);
  assert.deepEqual(e.metadata, { ticket: 42 });
});

test('same dedupeKey returns the first record', () => {
  const store = new SqliteStore();
  try {
    const a = store.insertEvent(normalizeEvent({ kind: 'notice', title: '甲', dedupeKey: 'evt-1' }, NOW));
    const b = store.insertEvent(normalizeEvent({ kind: 'notice', title: '乙', dedupeKey: 'evt-1' }, NOW));
    assert.equal(a.duplicate, false);
    assert.equal(b.duplicate, true);
    assert.equal(b.event.title, '甲');
    assert.equal(store.listEvents().length, 1);
  } finally { store.close(); }
});

test('SQLite state survives close and reopen; completion is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpulse-store-'));
  const file = path.join(dir, 'state.sqlite');
  let store = new SqliteStore(file);
  const { event } = store.insertEvent(normalizeEvent({ title: '甲', dueAt: '2026-12-26T10:00:00Z' }, NOW));
  store.close();
  store = new SqliteStore(file);
  try {
    const done = store.completeEvent(event.id, '2026-12-26T09:30:00Z');
    assert.equal(done.changed, true);
    assert.equal(done.event.status, 'done');
    const again = store.completeEvent(event.id, '2026-12-26T11:30:00Z');
    assert.equal(again.changed, false);
    assert.equal(again.event.completedAt, '2026-12-26T09:30:00.000Z');
    assert.deepEqual(store.stats().events, { 'task:done': 1 });
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
