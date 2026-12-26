import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/store.js';
import { WorkPulse } from '../src/engine.js';
import { MemoryAdapter } from '../src/adapters/index.js';

const quietLogger = {};
function setup(adapter = new MemoryAdapter(), config = {}) {
  const store = new SqliteStore();
  const engine = new WorkPulse({ store, adapters: { primary: adapter }, config: { timezone: 'UTC', notificationChannels: ['primary'], digest: { channels: ['primary'] }, ...config }, logger: quietLogger });
  return { store, engine, adapter };
}
const task = (over = {}) => ({ kind: 'task', title: '示例任务', project: '示例项目', owner: '示例甲', dueAt: '2026-12-26T12:00:00Z', ...over });

test('due-soon reminder fires at the lead boundary, exactly once', async () => {
  const { store, engine, adapter } = setup();
  try {
    engine.ingest(task(), { now: '2026-12-26T09:00:00Z' });
    let r = await engine.runOnce({ now: '2026-12-26T11:29:59Z' });
    assert.equal(r.reminders.enqueued, 0);
    r = await engine.runOnce({ now: '2026-12-26T11:30:00Z' });
    assert.equal(r.reminders.enqueued, 1);
    assert.equal(r.delivery.sent, 1);
    r = await engine.runOnce({ now: '2026-12-26T11:31:00Z' });
    assert.equal(r.reminders.enqueued, 0);
    assert.equal(adapter.sent.length, 1);
    assert.match(adapter.sent[0], /【任务将到期】示例任务/);
    assert.match(adapter.sent[0], /截止：2026-12-26 12:00/);
  } finally { store.close(); }
});

test('completed tasks are never reminded', async () => {
  const { store, engine, adapter } = setup();
  try {
    const { event } = engine.ingest(task(), { now: '2026-12-26T09:00:00Z' });
    assert.equal(engine.complete(event.id, { now: '2026-12-26T11:20:00Z' }).changed, true);
    const r = await engine.runOnce({ now: '2026-12-26T11:40:00Z' });
    assert.equal(r.reminders.evaluated, 0);
    assert.equal(adapter.sent.length, 0);
  } finally { store.close(); }
});

test('a task first observed after deadline gets only the overdue stage', async () => {
  const { store, engine, adapter } = setup();
  try {
    engine.ingest(task(), { now: '2026-12-26T09:00:00Z' });
    const r = await engine.runOnce({ now: '2026-12-26T12:01:00Z' });
    assert.equal(r.reminders.enqueued, 1);
    assert.match(adapter.sent[0], /【任务已逾期】/);
    await engine.runOnce({ now: '2026-12-26T12:02:00Z' });
    assert.equal(adapter.sent.length, 1);
  } finally { store.close(); }
});

test('high and urgent alerts notify once; low-priority notices stay passive', async () => {
  const { store, engine, adapter } = setup();
  try {
    engine.ingest({ kind: 'alert', title: '高优先告警', priority: 'high' }, { now: '2026-12-26T09:00:00Z' });
    engine.ingest({ kind: 'alert', title: '普通提示', priority: 'normal' }, { now: '2026-12-26T09:00:00Z' });
    engine.ingest({ kind: 'notice', title: '普通通知', priority: 'urgent' }, { now: '2026-12-26T09:00:00Z' });
    await engine.runOnce({ now: '2026-12-26T09:01:00Z' });
    await engine.runOnce({ now: '2026-12-26T09:02:00Z' });
    assert.equal(adapter.sent.length, 1);
    assert.match(adapter.sent[0], /【重要告警】高优先告警/);
  } finally { store.close(); }
});

test('quiet hours defer the durable queue and release it when the window ends', async () => {
  const { store, engine, adapter } = setup(new MemoryAdapter(), { timezone: 'Asia/Shanghai', quietHours: { start: '22:00', end: '08:00' } });
  try {
    engine.ingest(task({ dueAt: '2026-12-26T14:20:00Z' }), { now: '2026-12-26T13:00:00Z' });
    let r = await engine.runOnce({ now: '2026-12-26T14:00:00Z' });
    assert.equal(r.reminders.enqueued, 1);
    assert.equal(r.delivery.deferred, true);
    assert.equal(adapter.sent.length, 0);
    assert.equal(store.stats().deliveries.pending, 1);
    r = await engine.runOnce({ now: '2026-12-27T00:00:00Z' });
    assert.equal(r.delivery.sent, 1);
    assert.equal(adapter.sent.length, 1);
  } finally { store.close(); }
});

test('failed delivery backs off exponentially and later succeeds without loss', async () => {
  let failures = 2;
  const sent = [];
  const flaky = { async send(text) { if (failures-- > 0) throw new Error('模拟网络失败'); sent.push(text); return { provider: 'flaky' }; } };
  const { store, engine } = setup(flaky, { retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 5000 } });
  try {
    engine.ingest(task(), { now: '2026-12-26T09:00:00Z' });
    let r = await engine.runOnce({ now: '2026-12-26T11:40:00Z' });
    assert.equal(r.delivery.failed, 1);
    let row = store.listDeliveries()[0];
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1);
    assert.equal(row.nextAttemptAt, '2026-12-26T11:40:01.000Z');
    r = await engine.flush({ now: '2026-12-26T11:40:00.500Z' });
    assert.equal(r.processed, 0);
    r = await engine.flush({ now: '2026-12-26T11:40:01.000Z' });
    assert.equal(r.failed, 1);
    row = store.listDeliveries()[0];
    assert.equal(row.attempts, 2);
    assert.equal(row.nextAttemptAt, '2026-12-26T11:40:03.000Z');
    r = await engine.flush({ now: '2026-12-26T11:40:03.000Z' });
    assert.equal(r.sent, 1);
    row = store.listDeliveries()[0];
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 3);
    assert.equal(sent.length, 1);
  } finally { store.close(); }
});

test('permanent failures stop at maxAttempts and become dead letters', async () => {
  const bad = { async send() { throw new Error('持续失败'); } };
  const { store, engine } = setup(bad, { retry: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 100 } });
  try {
    engine.ingest(task(), { now: '2026-12-26T09:00:00Z' });
    await engine.runOnce({ now: '2026-12-26T11:40:00Z' });
    const r = await engine.flush({ now: '2026-12-26T11:40:00.100Z' });
    assert.equal(r.dead, 1);
    const row = store.listDeliveries()[0];
    assert.equal(row.status, 'dead');
    assert.equal(row.lastError, '持续失败');
    assert.equal((await engine.flush({ now: '2030-01-01T00:00:00Z' })).processed, 0);
  } finally { store.close(); }
});

test('missing adapters are skipped during reminder fan-out', async () => {
  const { store, engine, adapter } = setup(new MemoryAdapter(), { notificationChannels: ['primary', 'unconfigured'] });
  try {
    engine.ingest(task(), { now: '2026-12-26T09:00:00Z' });
    await engine.runOnce({ now: '2026-12-26T11:40:00Z' });
    assert.equal(adapter.sent.length, 1);
    assert.equal(store.listDeliveries().length, 1);
  } finally { store.close(); }
});

test('digest end-to-end uses stored state and deduplicates same window/channel', async () => {
  const { store, engine, adapter } = setup();
  try {
    const a = engine.ingest(task({ title: '待办甲' }), { now: '2026-12-26T09:00:00Z' }).event;
    engine.ingest({ kind: 'notice', title: '通知乙' }, { now: '2026-12-26T09:10:00Z' });
    engine.complete(a.id, { now: '2026-12-26T10:30:00Z' });
    engine.ingest(task({ title: '待办丙', dueAt: '2026-12-26T11:00:00Z' }), { now: '2026-12-26T09:30:00Z' });
    const args = { from: '2026-12-26T08:00:00Z', to: '2026-12-26T12:00:00Z', now: '2026-12-26T13:00:00Z' };
    const out = await engine.sendDigest(args);
    assert.equal(out.enqueued, 1);
    assert.equal(out.flush.sent, 1);
    assert.match(out.digest.text, /新增 3｜完成 1｜未完成任务 1｜其中逾期 1/);
    assert.match(out.digest.text, /待办甲/);
    assert.match(out.digest.text, /待办丙.*已逾期/);
    assert.equal(adapter.sent.length, 1);
    const again = await engine.sendDigest(args);
    assert.equal(again.enqueued, 0);
    assert.equal(again.flush, null);
    assert.equal(adapter.sent.length, 1);
  } finally { store.close(); }
});
