import { KIND, priorityRank } from './events.js';

function partsOf(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
}

export function formatTime(value, timeZone = 'UTC') {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('无效时间');
  const p = partsOf(date, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** Supports windows inside one day and overnight windows such as 22:00–08:00. */
export function isQuietHours(date, quietHours, timeZone = 'UTC') {
  if (!quietHours || !quietHours.start || !quietHours.end) return false;
  const parse = (text) => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
    if (!m) throw new Error('quietHours 使用 HH:MM 格式');
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const start = parse(quietHours.start);
  const end = parse(quietHours.end);
  if (start === end) return false;
  const p = partsOf(date, timeZone);
  const minute = Number(p.hour) * 60 + Number(p.minute);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

function eventLine(event, timeZone, { overdue = false } = {}) {
  const labels = { low: '低', normal: '普通', high: '高', urgent: '紧急' };
  const scope = event.project ? `[${event.project}] ` : '';
  const owner = event.owner ? `｜负责人：${event.owner}` : '';
  const deadline = event.kind === KIND.TASK && event.dueAt
    ? `｜截止：${formatTime(event.dueAt, timeZone)}${overdue ? '【已逾期】' : ''}` : '';
  return `- ${scope}${event.title}（${labels[event.priority] || event.priority}）${owner}${deadline}`;
}

/** Deterministic daily summary. No LLM is involved and no outcome is invented. */
export function buildDigest({ occurred, completed, open, from, to, now = to, timeZone = 'UTC', maxChars = 3500 }) {
  const counts = { task: 0, alert: 0, notice: 0, decision: 0 };
  for (const e of occurred) counts[e.kind] = (counts[e.kind] || 0) + 1;
  const remaining = open.filter((e) => e.kind === KIND.TASK).sort((a, b) =>
    (priorityRank(b.priority) - priorityRank(a.priority)) ||
    String(a.dueAt).localeCompare(String(b.dueAt)) || a.id.localeCompare(b.id));
  const overdue = remaining.filter((e) => e.dueAt && Date.parse(e.dueAt) < Date.parse(now));
  const lines = [
    `工作日报（${formatTime(from, timeZone)} ~ ${formatTime(to, timeZone)}）`,
    `新增 ${occurred.length}｜完成 ${completed.length}｜未完成任务 ${remaining.length}｜其中逾期 ${overdue.length}`,
    `分类：任务 ${counts.task}，告警 ${counts.alert}，通知 ${counts.notice}，决定 ${counts.decision}`,
    '',
    '【本时段已完成】',
    ...(completed.length ? completed.map((e) => eventLine(e, timeZone)) : ['- 暂无']),
    '',
    '【尚未完成的任务】',
    ...(remaining.length ? remaining.map((e) => eventLine(e, timeZone, { overdue: Date.parse(e.dueAt) < Date.parse(now) })) : ['- 暂无']),
  ];
  const risks = open.filter((e) => e.kind === KIND.ALERT && ['high', 'urgent'].includes(e.priority))
    .sort((a, b) => priorityRank(b.priority) - priorityRank(a.priority) || a.occurredAt.localeCompare(b.occurredAt));
  lines.push('', '【未闭环的重要告警】', ...(risks.length ? risks.map((e) => eventLine(e, timeZone)) : ['- 暂无']));
  lines.push('', '注：本摘要仅按结构化事件统计，未使用生成式改写。');
  const text = lines.join('\n');
  if (text.length <= maxChars) return { text, truncated: false, data: { counts, newEvents: occurred.length, completed: completed.length, openTasks: remaining.length, overdue: overdue.length } };
  const suffix = '\n…（内容过长，已截断；完整列表请查询事件库）';
  return { text: text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix, truncated: true, data: { counts, newEvents: occurred.length, completed: completed.length, openTasks: remaining.length, overdue: overdue.length } };
}
