import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { FeishuWebhookAdapter } from '../src/adapters/feishu.js';
import { DingTalkWebhookAdapter, signDingTalk } from '../src/adapters/dingtalk.js';
import { OneBotHttpAdapter } from '../src/adapters/onebot.js';
import { createAdapters, MemoryAdapter } from '../src/adapters/index.js';

function mockFetch(responseBody, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, json: JSON.parse(init.body) });
    return new Response(JSON.stringify(responseBody), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

test('Feishu adapter sends documented text webhook payload and accepts code 0', async () => {
  const m = mockFetch({ code: 0, data: { message_id: 'om_demo' } });
  const a = new FeishuWebhookAdapter({ webhookUrl: 'https://example.invalid/open-apis/bot/v2/hook/placeholder', fetchImpl: m.fetchImpl });
  const r = await a.send('示例通知');
  assert.equal(r.messageId, 'om_demo');
  assert.deepEqual(m.calls[0].json, { msg_type: 'text', content: { text: '示例通知' } });
  assert.equal(m.calls[0].init.method, 'POST');
});

test('Feishu adapter surfaces provider error code', async () => {
  const m = mockFetch({ code: 19024, msg: 'key not found' });
  const a = new FeishuWebhookAdapter({ webhookUrl: 'https://example.invalid/hook', fetchImpl: m.fetchImpl });
  await assert.rejects(() => a.send('x'), /飞书返回错误码 19024/);
});

test('DingTalk signature follows timestamp-newline-secret HMAC and canonical base64', () => {
  const base = 'https://example.invalid/robot/send?access_token=placeholder';
  const signed = new URL(signDingTalk(base, '示例密钥', 1700000000000));
  assert.equal(signed.searchParams.get('timestamp'), '1700000000000');
  const expected = createHmac('sha256', '示例密钥').update('1700000000000\n示例密钥').digest('base64');
  assert.equal(signed.searchParams.get('sign'), expected);
  assert.equal(signed.searchParams.get('access_token'), 'placeholder');
});

test('DingTalk adapter signs request and validates errcode', async () => {
  const m = mockFetch({ errcode: 0, result: { processQueryKey: 'demo-key' } });
  const a = new DingTalkWebhookAdapter({ webhookUrl: 'https://example.invalid/robot/send?access_token=placeholder', signSecret: '示例密钥', fetchImpl: m.fetchImpl, now: () => 1700000000000 });
  const r = await a.send('示例提醒');
  assert.equal(r.messageId, 'demo-key');
  assert.equal(new URL(m.calls[0].url).searchParams.get('timestamp'), '1700000000000');
  assert.deepEqual(m.calls[0].json, { msgtype: 'text', text: { content: '示例提醒' } });
  const bad = new DingTalkWebhookAdapter({ webhookUrl: 'https://example.invalid/robot/send', fetchImpl: mockFetch({ errcode: 310000 }).fetchImpl });
  await assert.rejects(() => bad.send('x'), /钉钉返回错误码 310000/);
});

test('OneBot adapter calls group or private HTTP API and sends optional bearer token', async () => {
  const group = mockFetch({ status: 'ok', retcode: 0, data: { message_id: 101 } });
  const a = new OneBotHttpAdapter({ endpoint: 'http://127.0.0.1:3001/', targetType: 'group', targetId: '1000000001', accessToken: 'placeholder-token', fetchImpl: group.fetchImpl });
  assert.equal((await a.send('群提醒')).messageId, 101);
  assert.equal(group.calls[0].url, 'http://127.0.0.1:3001/send_group_msg');
  assert.equal(group.calls[0].init.headers.authorization, 'Bearer placeholder-token');
  assert.deepEqual(group.calls[0].json, { group_id: 1000000001, message: '群提醒' });
  const priv = mockFetch({ status: 'ok', retcode: 0, data: { message_id: 102 } });
  const b = new OneBotHttpAdapter({ endpoint: 'http://127.0.0.1:3001', targetType: 'private', targetId: '1000000002', fetchImpl: priv.fetchImpl });
  await b.send('私聊提醒');
  assert.equal(priv.calls[0].url, 'http://127.0.0.1:3001/send_private_msg');
  assert.deepEqual(priv.calls[0].json, { user_id: 1000000002, message: '私聊提醒' });
  assert.equal(priv.calls[0].init.headers.authorization, undefined);
});

test('network errors never expose a webhook token in the persisted message', async () => {
  const secretUrl = 'https://example.invalid/hook?token=TOP_SECRET_VALUE';
  const a = new FeishuWebhookAdapter({ webhookUrl: secretUrl, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(() => a.send('x'), (error) => {
    assert.match(error.message, /通道网络请求失败/);
    assert.doesNotMatch(error.message, /TOP_SECRET_VALUE|example\.invalid/);
    return true;
  });
});

test('factory ignores unconfigured placeholders and keeps generic in-memory adapter', async () => {
  const adapters = createAdapters({ feishu: { type: 'feishu', webhookUrl: '' }, dingtalk: { type: 'dingtalk', webhookUrl: '' }, qq: { type: 'onebot', endpoint: '', targetId: '', targetType: '' } });
  assert.deepEqual(Object.keys(adapters), []);
  const mem = new MemoryAdapter('demo');
  await mem.send('甲'); await mem.send('乙');
  assert.deepEqual(mem.sent, ['甲', '乙']);
  assert.throws(() => createAdapters({ x: { type: 'unknown' } }), /未知适配器/);
});
