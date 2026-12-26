import { normalizeEvent, KIND } from './events.js';
import { buildDigest, formatTime, isQuietHours } from './digest.js';

const defaultConfig = {
  timezone: 'UTC',
  reminderLeadMinutes: 30,
  quietHours: null,
  retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 60000 },
  digest: { periodHours: 24, maxChars: 3500, channels: [] },
  notificationChannels: [],
};

function asDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('无效的时间');
  return date;
}

/** Business core: validation, reminder selection, deterministic digest and durable delivery. */
export class WorkPulse {
  constructor({ store, adapters = {}, config = {}, clock = () => new Date(), logger = console }) {
    if (!store) throw new Error('WorkPulse 需要 store');
    this.store = store;
    this.adapters = adapters;
    this.config = {
      ...defaultConfig,
      ...config,
      retry: { ...defaultConfig.retry, ...(config.retry || {}) },
      digest: { ...defaultConfig.digest, ...(config.digest || {}) },
    };
    this.clock = clock;
    this.logger = logger;
  }

  now(override) { return asDate(override ?? this.clock()); }

  ingest(input, { now } = {}) {
    const event = normalizeEvent(input, this.now(now));
    return this.store.insertEvent(event);
  }

  complete(id, { now } = {}) {
    if (typeof id !== 'string' || !id) throw new Error('缺少事件 id');
    return this.store.completeEvent(id, this.now(now));
  }

  _reminder(event, nowMs) {
    if (event.status !== 'open') return null;
    if (event.kind === KIND.ALERT && ['high', 'urgent'].includes(event.priority)) return 'alert';
    if (event.kind !== KIND.TASK || !event.dueAt) return null;
    const dueMs = Date.parse(event.dueAt);
    if (nowMs >= dueMs) return 'overdue';
    const leadMs = Number(this.config.reminderLeadMinutes) * 60000;
    return leadMs > 0 && nowMs >= dueMs - leadMs ? 'dueSoon' : null;
  }

  _reminderText(event, stage) {
    const tz = this.config.timezone;
    const detail = [
      event.project ? `项目：${event.project}` : '',
      event.owner ? `负责人：${event.owner}` : '',
      event.dueAt ? `截止：${formatTime(event.dueAt, tz)}` : '',
    ].filter(Boolean).join('\n');
    if (stage === 'alert') return `【重要告警】${event.title}${detail ? `\n${detail}` : ''}`;
    if (stage === 'dueSoon') return `【任务将到期】${event.title}\n${detail}\n请确认进度，完成后及时登记。`;
    return `【任务已逾期】${event.title}\n${detail}\n请尽快处理或调整截止时间。`;
  }

  /** Materialize reminder deliveries exactly once per event/stage/channel. Idempotent. */
  tick({ now } = {}) {
    const date = this.now(now);
    const iso = date.toISOString();
    const channels = [...new Set(this.config.notificationChannels || [])]
      .filter((name) => typeof this.adapters[name]?.send === 'function');
    let evaluated = 0;
    let enqueued = 0;
    for (const event of this.store.listOpenEvents()) {
      const stage = this._reminder(event, date.getTime());
      if (!stage) continue;
      evaluated++;
      const text = this._reminderText(event, stage);
      for (const channel of channels) {
        // A reminder stuck behind quiet hours or an outage must not arrive
        // before its own deadline as both "due soon" and "overdue".
        if (stage === 'overdue') this.store.supersedePending(`reminder:${event.id}:dueSoon:${channel}`);
        const result = this.store.insertDelivery({
          dedupeKey: `reminder:${event.id}:${stage}:${channel}`,
          channel, text, metadata: { type: 'reminder', eventId: event.id, stage }, now: date,
        });
        if (result.enqueued) enqueued++;
      }
    }
    return { evaluated, enqueued };
  }

  /** Deliver pending outbox rows; failure gets exponential retry until maxAttempts. */
  async flush({ now, limit = 50 } = {}) {
    const date = this.now(now);
    if (isQuietHours(date, this.config.quietHours, this.config.timezone)) {
      return { sent: 0, failed: 0, dead: 0, deferred: true, reason: 'quiet-hours' };
    }
    const rows = this.store.listPending(date.toISOString(), limit);
    const result = { processed: 0, sent: 0, failed: 0, dead: 0, deferred: false };
    const { maxAttempts, baseDelayMs, maxDelayMs } = this.config.retry;
    for (const row of rows) {
      result.processed++;
      const attempts = row.attempts + 1;
      try {
        const adapter = this.adapters[row.channel];
        if (!adapter || typeof adapter.send !== 'function') throw new Error(`未注册通道 ${row.channel}`);
        await adapter.send(row.text, row.metadata);
        this.store.markDeliverySent(row.id, date, attempts);
        result.sent++;
        this.logger.info?.(`delivered ${row.channel} ${row.metadata.type || 'message'} #${row.id}`);
      } catch (error) {
        const dead = attempts >= maxAttempts;
        const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempts - 1)));
        const nextAttemptAt = new Date(date.getTime() + delay).toISOString();
        this.store.markDeliveryRetry(row.id, { attempts, nextAttemptAt, error: error.message, dead });
        result.failed++;
        if (dead) result.dead++;
        this.logger.warn?.(`delivery ${dead ? 'dead' : 'retry'} ${row.channel} attempt=${attempts}: ${error.message}`);
      }
    }
    return result;
  }

  makeDigest({ from, to, now } = {}) {
    const end = this.now(to ?? now);
    const start = from ? asDate(from) : new Date(end.getTime() - Number(this.config.digest.periodHours) * 3600000);
    if (start >= end) throw new Error('摘要起点必须早于终点');
    const fromIso = start.toISOString();
    const toIso = end.toISOString();
    const digest = buildDigest({
      occurred: this.store.listOccurred(fromIso, toIso),
      completed: this.store.listCompleted(fromIso, toIso),
      open: this.store.listOpenEvents(),
      from: fromIso, to: toIso, now: this.now(now ?? to).toISOString(),
      timeZone: this.config.timezone, maxChars: this.config.digest.maxChars,
    });
    return { ...digest, from: fromIso, to: toIso };
  }

  /** Enqueue a digest per channel, then attempt immediate delivery through the outbox. */
  async sendDigest({ from, to, channels = this.config.digest.channels, now } = {}) {
    const date = this.now(now);
    const digest = this.makeDigest({ from, to, now: date });
    let enqueued = 0;
    const available = [...new Set(channels || [])].filter((name) => typeof this.adapters[name]?.send === 'function');
    const skipped = [...new Set(channels || [])].filter((name) => !available.includes(name));
    for (const channel of available) {
      const result = this.store.insertDelivery({
        dedupeKey: `digest:${digest.from}:${digest.to}:${channel}`,
        channel, text: digest.text, metadata: { type: 'digest', from: digest.from, to: digest.to }, now: date,
      });
      if (result.enqueued) enqueued++;
    }
    const flush = enqueued ? await this.flush({ now: date }) : null;
    return { digest, enqueued, skipped, flush };
  }

  async runOnce({ now } = {}) {
    const at = this.now(now);
    const reminders = this.tick({ now: at });
    const delivery = await this.flush({ now: at });
    return { at: at.toISOString(), reminders, delivery };
  }

  stats() { return this.store.stats(); }
}
