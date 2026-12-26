import { FeishuWebhookAdapter } from './feishu.js';
import { DingTalkWebhookAdapter } from './dingtalk.js';
import { OneBotHttpAdapter } from './onebot.js';

/** Demo/test adapter: records messages in memory without touching a network. */
export class MemoryAdapter {
  constructor(name = 'memory') { this.name = name; this.sent = []; }
  async send(text) { this.sent.push(text); return { provider: this.name, messageId: `mem-${this.sent.length}` }; }
}

export function createAdapters(config = {}, deps = {}) {
  const adapters = {};
  for (const [name, item] of Object.entries(config)) {
    if (!item || !item.type) throw new Error(`适配器 ${name} 缺少 type`);
    if (item.type === 'feishu' && !item.webhookUrl) continue;
    if (item.type === 'dingtalk' && !item.webhookUrl) continue;
    if (item.type === 'onebot' && (!item.endpoint || !item.targetId || !item.targetType)) continue;
    if (item.type === 'feishu') adapters[name] = new FeishuWebhookAdapter({ ...item, ...deps });
    else if (item.type === 'dingtalk') adapters[name] = new DingTalkWebhookAdapter({ ...item, ...deps });
    else if (item.type === 'onebot') adapters[name] = new OneBotHttpAdapter({ ...item, ...deps });
    else throw new Error(`未知适配器类型: ${item.type}`);
  }
  return adapters;
}
