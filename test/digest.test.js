import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTime, isQuietHours, buildDigest } from '../src/digest.js';

test('formatTime respects configured timezone', () => {
  assert.equal(formatTime('2026-12-26T00:15:00Z', 'Asia/Shanghai'), '2026-12-26 08:15');
  assert.equal(formatTime('2026-12-26T00:15:00Z', 'UTC'), '2026-12-26 00:15');
});

test('quiet hours handle day and overnight windows at boundaries', () => {
  const q = { start: '22:00', end: '08:00' };
  assert.equal(isQuietHours(new Date('2026-12-26T21:59:00+08:00'), q, 'Asia/Shanghai'), false);
  assert.equal(isQuietHours(new Date('2026-12-26T22:00:00+08:00'), q, 'Asia/Shanghai'), true);
  assert.equal(isQuietHours(new Date('2026-12-27T07:59:00+08:00'), q, 'Asia/Shanghai'), true);
  assert.equal(isQuietHours(new Date('2026-12-27T08:00:00+08:00'), q, 'Asia/Shanghai'), false);
  assert.equal(isQuietHours(new Date('2026-12-26T12:30:00Z'), { start: '12:00', end: '13:00' }, 'UTC'), true);
  assert.equal(isQuietHours(new Date(), null, 'UTC'), false);
  assert.throws(() => isQuietHours(new Date(), { start: '25:00', end: '08:00' }, 'UTC'), /HH:MM/);
});

function ev(over = {}) {
  return { id: '1', kind: 'task', title: '示例事项', priority: 'normal', owner: '示例甲', project: '示例项目', status: 'open', occurredAt: '2026-12-26T02:00:00Z', dueAt: '2026-12-26T10:00:00Z', ...over };
}

test('digest reports counts and keeps urgent open work visible', () => {
  const occurred = [ev(), ev({ id: '2', kind: 'notice', title: '公告', dueAt: null }), ev({ id: '3', kind: 'alert', title: '告警', priority: 'urgent', dueAt: null })];
  const completed = [ev({ id: '4', title: '完成项', status: 'done' })];
  const open = occurred.concat([ev({ id: '5', title: '普通告警', kind: 'alert', priority: 'normal', dueAt: null })]);
  const d = buildDigest({ occurred, completed, open, from: '2026-12-26T00:00:00Z', to: '2026-12-26T12:00:00Z', now: '2026-12-26T12:00:00Z', timeZone: 'UTC' });
  assert.match(d.text, /新增 3｜完成 1｜未完成任务 1｜其中逾期 1/);
  assert.match(d.text, /分类：任务 1，告警 1，通知 1，决定 0/);
  assert.match(d.text, /【未闭环的重要告警】\n- \[示例项目\] 告警（紧急）/);
  assert.match(d.text, /示例事项（普通）｜负责人：示例甲｜截止：2026-12-26 10:00【已逾期】/);
  assert.doesNotMatch(d.text, /普通告警/);
  assert.equal(d.truncated, false);
});

test('digest treats pending tasks past reference time as overdue', () => {
  const d = buildDigest({ occurred: [ev()], completed: [], open: [ev()], from: '2026-12-26T00:00:00Z', to: '2026-12-26T12:00:00Z', now: '2026-12-26T12:30:00Z', timeZone: 'UTC' });
  assert.match(d.text, /其中逾期 1/);
  assert.match(d.text, /【已逾期】/);
});

test('digest sorts urgent tasks first and truncates safely', () => {
  const open = [ev({ id: 'a', title: '普通事项', priority: 'normal' }), ev({ id: 'b', title: '紧急事项', priority: 'urgent' })];
  const full = buildDigest({ occurred: open, completed: [], open, from: '2026-12-26T00:00:00Z', to: '2026-12-26T12:00:00Z', timeZone: 'UTC' });
  assert.ok(full.text.indexOf('紧急事项') < full.text.indexOf('普通事项'));
  const short = buildDigest({ occurred: open, completed: [], open, from: '2026-12-26T00:00:00Z', to: '2026-12-26T12:00:00Z', timeZone: 'UTC', maxChars: 80 });
  assert.equal(short.truncated, true);
  assert.ok(short.text.length <= 80);
  assert.match(short.text, /已截断/);
});
