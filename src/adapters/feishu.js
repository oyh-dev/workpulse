import { postJson } from './http.js';

/** 飞书自定义群机器人：只需要 webhook，不读取群聊。 */
export class FeishuWebhookAdapter {
  constructor({ webhookUrl, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
    if (!webhookUrl) throw new Error('飞书适配器缺少 webhookUrl');
    this.url = webhookUrl;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async send(text) {
    const data = await postJson(this.fetchImpl, this.url,
      { msg_type: 'text', content: { text } }, {}, this.timeoutMs);
    const code = data.code ?? data.StatusCode;
    if (code !== undefined && code !== 0) {
      throw new Error(`飞书返回错误码 ${code}`);
    }
    return { provider: 'feishu', messageId: data.data?.message_id || null };
  }
}
