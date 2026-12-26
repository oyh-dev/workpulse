import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { SqliteStore } from '../src/store.js';
import { WorkPulse } from '../src/engine.js';
import { MemoryAdapter } from '../src/adapters/index.js';
import { createServer } from '../src/server.js';
import { expandEnv, loadConfig } from '../src/config.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function harness() {
  const store = new SqliteStore();
  const adapter = new MemoryAdapter();
  const engine = new WorkPulse({ store, adapters: { primary: adapter }, config: { timezone: 'UTC', notificationChannels: ['primary'], digest: { channels: ['primary'] } }, logger: {} });
  const server = createServer({ engine, apiToken: 'test-token-placeholder', logger: {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { store, adapter, server, base, close: async () => { await new Promise((r) => server.close(r)); store.close(); } };
}
const auth = { authorization: 'Bearer test-token-placeholder' };

test('health is public; business endpoints require bearer token', async () => {
  const h = await harness();
  try {
    assert.deepEqual(await (await fetch(`${h.base}/healthz`)).json(), { ok: true, service: 'workpulse' });
    const no = await fetch(`${h.base}/api/events`);
    assert.equal(no.status, 401);
    const wrong = await fetch(`${h.base}/api/events`, { headers: { authorization: 'Bearer wrong-token-placeholder' } });
    assert.equal(wrong.status, 401);
    assert.equal((await fetch(`${h.base}/api/events`, { headers: auth })).status, 200);
  } finally { await h.close(); }
});

test('HTTP ingestion validates input and honors Idempotency-Key', async () => {
  const h = await harness();
  try {
    const payload = { kind: 'task', title: '示例接口任务', dueAt: '2026-12-26T12:00:00Z' };
    let r = await fetch(`${h.base}/api/events`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': 'incoming-001' }, body: JSON.stringify(payload) });
    assert.equal(r.status, 201);
    const first = await r.json();
    assert.equal(first.duplicate, false);
    r = await fetch(`${h.base}/api/events`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': 'incoming-001' }, body: JSON.stringify({ ...payload, title: '重复内容' }) });
    assert.equal(r.status, 200);
    const dup = await r.json();
    assert.equal(dup.duplicate, true);
    assert.equal(dup.event.id, first.event.id);
    r = await fetch(`${h.base}/api/events`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{bad' });
    assert.equal(r.status, 400);
    r = await fetch(`${h.base}/api/events`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ title: '坏任务' }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /dueAt/);
  } finally { await h.close(); }
});

test('HTTP complete, digest, tick and stats round trip', async () => {
  const h = await harness();
  try {
    const ingest = await fetch(`${h.base}/api/events`, { method: 'POST', headers: auth, body: JSON.stringify({ kind: 'notice', title: '示例公告' }) });
    const { event } = await ingest.json();
    const done = await fetch(`${h.base}/api/events/${event.id}/complete`, { method: 'POST', headers: auth });
    assert.equal((await done.json()).event.status, 'done');
    const digest = await (await fetch(`${h.base}/api/digest?from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z`, { headers: auth })).json();
    assert.equal(digest.ok, true);
    assert.match(digest.text, /完成 1/);
    const sent = await fetch(`${h.base}/api/digest/send`, { method: 'POST', headers: auth, body: JSON.stringify({ from: '2020-01-01T00:00:00Z', to: '2030-01-01T00:00:00Z' }) });
    assert.equal((await sent.json()).flush.sent, 1);
    assert.equal(h.adapter.sent.length, 1);
    const tick = await fetch(`${h.base}/api/tick`, { method: 'POST', headers: auth });
    assert.equal((await tick.json()).ok, true);
    const stats = await (await fetch(`${h.base}/api/stats`, { headers: auth })).json();
    assert.equal(stats.stats.deliveries.sent, 1);
  } finally { await h.close(); }
});

test('config expands environment placeholders without embedding secrets', () => {
  const expanded = expandEnv({ url: '${DEMO_URL}', nested: [{ token: '${DEMO_TOKEN}' }], untouched: 3 }, { DEMO_URL: 'https://example.invalid', DEMO_TOKEN: 'placeholder' });
  assert.deepEqual(expanded, { url: 'https://example.invalid', nested: [{ token: 'placeholder' }], untouched: 3 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpulse-config-'));
  try {
    const file = path.join(dir, 'cfg.json');
    fs.writeFileSync(file, JSON.stringify({ apiToken: '${DEMO_TOKEN}', databasePath: path.join(dir, 'db.sqlite'), timeZone: 'UTC' }));
    const cfg = loadConfig(file, { DEMO_TOKEN: 'placeholder' });
    assert.equal(cfg.apiToken, 'placeholder');
    assert.equal(cfg.digest.maxChars, 3500);
    fs.writeFileSync(file, JSON.stringify({ apiToken: 'change-me-to-a-long-random-token', databasePath: path.join(dir, 'db.sqlite') }));
    assert.throws(() => loadConfig(file, {}), /apiToken/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
