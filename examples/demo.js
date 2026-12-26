#!/usr/bin/env node
/** Zero-credential walkthrough: in-memory SQLite + memory adapters + fixed demo dates. */
import { SqliteStore } from '../src/store.js';
import { WorkPulse } from '../src/engine.js';
import { MemoryAdapter } from '../src/adapters/index.js';

const store = new SqliteStore(':memory:');
const adapters = { feishu: new MemoryAdapter('feishu'), dingtalk: new MemoryAdapter('dingtalk'), qq: new MemoryAdapter('qq') };
const engine = new WorkPulse({
  store, adapters, logger: {},
  config: {
    timezone: 'Asia/Shanghai', reminderLeadMinutes: 30,
    quietHours: { start: '22:00', end: '08:00' },
    notificationChannels: ['feishu', 'dingtalk', 'qq'],
    digest: { channels: ['feishu'], periodHours: 24, maxChars: 3500 },
  },
});
try {
  engine.ingest({ kind: 'task', title: '确认发布清单', project: '示例项目', owner: '示例甲', priority: 'high', dueAt: '2026-12-26T18:00:00+08:00', dedupeKey: 'demo-task-1' }, { now: '2026-12-26T09:00:00+08:00' });
  engine.ingest({ kind: 'alert', title: '测试环境队列积压', priority: 'urgent', project: '示例项目' }, { now: '2026-12-26T09:05:00+08:00' });
  engine.ingest({ kind: 'notice', title: '周五 18:00 例行维护', project: '平台组' }, { now: '2026-12-26T09:10:00+08:00' });
  // Dedupe without needing a database reset when an upstream webhook retries.
  engine.ingest({ kind: 'notice', title: '重复投递会被忽略', dedupeKey: 'demo-task-1' }, { now: '2026-12-26T09:10:00+08:00' });
  await engine.runOnce({ now: '2026-12-26T09:20:00+08:00' });
  console.log('--- 模拟送达（每个通道收到紧急告警）---');
  console.log(adapters.feishu.sent.join('\n\n'));
  console.log('\n--- 日报摘要（只生成，不额外发送）---');
  console.log(engine.makeDigest({ from: '2026-12-26T00:00:00+08:00', to: '2026-12-26T18:00:00+08:00', now: '2026-12-26T18:00:00+08:00' }).text);
} finally { store.close(); }
