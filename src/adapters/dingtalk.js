import { createHmac } from 'node:crypto';
import { postJson } from './http.js';

export function signDingTalk(webhookUrl, secret, timestamp = Date.now()) {
  if (!secret) return webhookUrl;
  const stringToSign = `${timestamp}\n${secret}`;
  const digest = createHmac('sha256', secret).update(stringToSign).digest('base64');
  const signed = new URL(webhookUrl);
  signed.searchParams.set('timestamp', String(timestamp));
  signed.searchParams.set('sign', digest);
  return signed.toString();
}

/** 钉钉自定义群机器人：文本消息，配置密钥时按官方规则做 HMAC 签名。 */
export class DingTalkWebhookAdapter {
  constructor({ webhookUrl, signSecret = '', fetchImpl = globalThis.fetch, timeoutMs = 10000, now = () => Date.now() }) {
    if (!webhookUrl) throw new Error('钉钉适配器缺少 webhookUrl');
    this.url = webhookUrl;
    this.signSecret = signSecret;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;
  }

  async send(text) {
    const url = signDingTalk(this.url, this.signSecret, this.now());
    const data = await postJson(this.fetchImpl, url,
      { msgtype: 'text', text: { content: text } }, {}, this.timeoutMs);
    if (data.errcode !== undefined && data.errcode !== 0) {
      throw new Error(`钉钉返回错误码 ${data.errcode}`);
    }
    return { provider: 'dingtalk', messageId: data.result?.processQueryKey || null };
  }
}
