import { randomUUID } from 'node:crypto';

export const KIND = Object.freeze({
  TASK: 'task',
  ALERT: 'alert',
  NOTICE: 'notice',
  DECISION: 'decision',
});

const KINDS = new Set(Object.values(KIND));
const PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const PRIORITY_RANK = Object.freeze({ low: 1, normal: 2, high: 3, urgent: 4 });

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

function optionalString(value, name, max, { multiline = false } = {}) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ValidationError(`${name} 必须是字符串`);
  const text = value.trim();
  if (text.length > max) throw new ValidationError(`${name} 不能超过 ${max} 个字符`);
  // Keep tabs/newlines only in multi-line body fields. Control bytes have no
  // place in identifiers, names or titles.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new ValidationError(`${name} 含不可见控制字符`);
  }
  if (!multiline && /[\r\n]/.test(text)) throw new ValidationError(`${name} 不能包含换行`);
  return text;
}

function isoTime(value, name) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new ValidationError(`${name} 不是有效的 ISO 时间`);
  return new Date(ms).toISOString();
}

function cleanMetadata(value) {
  if (value === undefined) return {};
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new ValidationError('metadata 必须是普通对象');
  }
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 8192) throw new ValidationError('metadata 不能超过 8 KiB');
  return JSON.parse(json);
}

/**
 * Validate external input and produce the canonical record stored in SQLite.
 * `dedupeKey` is optional; callers that retry should supply a stable key.
 */
export function normalizeEvent(input, now = new Date()) {
  if (!input || Array.isArray(input) || typeof input !== 'object') {
    throw new ValidationError('事件必须是 JSON 对象');
  }
  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : KIND.TASK;
  if (!KINDS.has(kind)) throw new ValidationError('kind 必须是 task、alert、notice 或 decision');
  const title = optionalString(input.title, 'title', 200);
  if (!title) throw new ValidationError('title 必填');
  const summary = optionalString(input.summary, 'summary', 4000, { multiline: true });
  const project = optionalString(input.project, 'project', 80);
  const owner = optionalString(input.owner, 'owner', 80);
  const source = optionalString(input.source, 'source', 80);
  const priority = input.priority === undefined ? 'normal' : String(input.priority).trim().toLowerCase();
  if (!PRIORITIES.has(priority)) throw new ValidationError('priority 必须是 low、normal、high 或 urgent');
  const createdAt = (now instanceof Date ? now : new Date(now));
  if (!Number.isFinite(createdAt.getTime())) throw new ValidationError('now 无效');
  const occurredAt = input.occurredAt === undefined ? createdAt.toISOString() : isoTime(input.occurredAt, 'occurredAt');
  const dueAt = input.dueAt === undefined || input.dueAt === null || input.dueAt === ''
    ? null : isoTime(input.dueAt, 'dueAt');
  if (kind === KIND.TASK && !dueAt) throw new ValidationError('task 类型需要 dueAt');
  const dedupeKey = input.dedupeKey === undefined || input.dedupeKey === null || input.dedupeKey === ''
    ? null : optionalString(String(input.dedupeKey), 'dedupeKey', 128);
  return {
    id: randomUUID(),
    dedupeKey,
    kind,
    title,
    summary,
    project,
    owner,
    priority,
    occurredAt,
    dueAt,
    status: 'open',
    completedAt: null,
    source,
    metadata: cleanMetadata(input.metadata),
    createdAt: createdAt.toISOString(),
  };
}

export function priorityRank(priority) {
  return PRIORITY_RANK[priority] ?? 0;
}
