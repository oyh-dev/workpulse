#!/usr/bin/env node
/**
 * Reproducible local pipeline benchmark. It measures real SQLite writes,
 * reminder selection, outbox fan-out and in-memory sends. It is NOT a network
 * latency measurement and must not be presented as production traffic.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { SqliteStore } from '../src/store.js';
import { WorkPulse } from '../src/engine.js';
import { MemoryAdapter } from '../src/adapters/index.js';

const N = Number(process.argv[2] || 2000);
if (!Number.isInteger(N) || N < 1 || N > 100000) throw new Error('事件数量需为 1..100000 的整数');
if (typeof os.availableParallelism !== 'function') throw new Error('需要 Node.js 22.5+');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpulse-bench-'));
const dbPath = path.join(dir, 'bench.sqlite');
const store = new SqliteStore(dbPath);
const adapters = {
  qqMock: new MemoryAdapter('qqMock'),
  feishuMock: new MemoryAdapter('feishuMock'),
  dingtalkMock: new MemoryAdapter('dingtalkMock'),
};
const base = Date.parse('2026-01-01T00:00:00.000Z');
const engine = new WorkPulse({
  store, adapters, logger: {},
  config: {
    timezone: 'UTC', reminderLeadMinutes: 30, quietHours: null,
    notificationChannels: Object.keys(adapters),
    retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 60000 },
  },
});
const inputs = Array.from({ length: N }, (_, i) => ({
  kind: 'task',
  title: `基准任务 ${i + 1}`,
  project: `项目 ${i % 20}`,
  owner: `成员 ${i % 50}`,
  priority: ['low', 'normal', 'high', 'urgent'][i % 4],
  occurredAt: new Date(base).toISOString(),
  dueAt: new Date(base + 2 * 3600000).toISOString(),
  dedupeKey: `benchmark-event-${i + 1}`,
}));
try {
  let t = performance.now();
  for (const input of inputs) engine.ingest(input, { now: base });
  const ingestMs = performance.now() - t;
  const eventCount = store.listEvents().length;

  t = performance.now();
  const firstTick = engine.tick({ now: base + 90 * 60000 });
  const remindersMs = performance.now() - t;
  t = performance.now();
  let sent = 0;
  let batches = 0;
  for (;;) {
    const result = await engine.flush({ now: base + 90 * 60000, limit: 500 });
    sent += result.sent;
    if (!result.processed) break;
    batches++;
  }
  const deliveryMs = performance.now() - t;
  let duplicates = 0;
  t = performance.now();
  for (const input of inputs) if (engine.ingest(input, { now: base }).duplicate) duplicates++;
  const replayMs = performance.now() - t;
  const secondTick = engine.tick({ now: base + 91 * 60000 });
  const repeatedFlush = await engine.flush({ now: base + 91 * 60000 });

  const invariants = {
    eventsExactlyOnce: eventCount === N,
    allDuplicateReplaysSuppressed: duplicates === N,
    reminderFanoutComplete: firstTick.enqueued === N * 3,
    deliveriesComplete: sent === N * 3,
    repeatTickCreatesNothing: secondTick.enqueued === 0,
    repeatFlushSendsNothing: repeatedFlush.processed === 0,
  };
  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${os.platform()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model?.trim() || 'unknown',
    logicalCpus: os.availableParallelism(),
    events: N,
    channels: Object.keys(adapters),
    measurements: {
      ingestMs: +ingestMs.toFixed(2),
      ingestEventsPerSecond: +(N / (ingestMs / 1000)).toFixed(1),
      reminderSelectionAndEnqueueMs: +remindersMs.toFixed(2),
      inMemoryDeliveryMs: +deliveryMs.toFixed(2),
      deliveriesPerSecond: +((N * 3) / (deliveryMs / 1000)).toFixed(1),
      flushBatches: batches,
      duplicateReplayMs: +replayMs.toFixed(2),
    },
    outcomes: {
      eventsStored: eventCount,
      remindersEnqueued: firstTick.enqueued,
      deliveriesSent: sent,
      duplicateReplaysSuppressed: duplicates,
      repeatTickNewDeliveries: secondTick.enqueued,
      repeatFlushProcessed: repeatedFlush.processed,
    },
    invariants,
    scope: '本机 SQLite WAL + 内存适配器；不包含网络、平台限流或真实用户流量。',
  };
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(invariants).some((v) => !v)) process.exitCode = 1;
} finally {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
