import { postJson } from './http.js';

function targetId(raw) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  const text = String(raw ?? '').trim();
  if (!/^\d{1,20}$/.test(text)) throw new Error('OneBot targetId 必须是数字');
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : text;
}

/** OneBot 11 HTTP API 主动发消息；不接收聊天、不依赖个人助手人格。 */
export class OneBotHttpAdapter {
  constructor({ endpoint, accessToken = '', targetType = 'group', targetId: target, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
    if (!endpoint) throw new Error('OneBot 适配器缺少 endpoint');
    if (!['group', 'private'].includes(targetType)) throw new Error('OneBot targetType 必须是 group 或 private');
    this.endpoint = endpoint.replace(/\/+$/, '');
    this.accessToken = accessToken;
    this.targetType = targetType;
    this.target = targetId(target);
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async send(text) {
    const isGroup = this.targetType === 'group';
    const action = isGroup ? 'send_group_msg' : 'send_private_msg';
    const body = isGroup ? { group_id: this.target, message: text } : { user_id: this.target, message: text };
    const headers = this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {};
    const data = await postJson(this.fetchImpl, `${this.endpoint}/${action}`, body, headers, this.timeoutMs);
    if (!(data.status === 'ok' || data.retcode === 0)) {
      throw new Error(`OneBot 返回错误码 ${data.retcode ?? 'unknown'}`);
    }
    return { provider: 'onebot', messageId: data.data?.message_id ?? data.message_id ?? null };
  }
}
