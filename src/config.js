import fs from 'node:fs';
import path from 'node:path';

/** Replace ${NAME} using process.env. Unset variables become empty strings. */
export function expandEnv(value, env = process.env) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, key) => env[key] ?? '');
  }
  if (Array.isArray(value)) return value.map((item) => expandEnv(item, env));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v, env)]));
  }
  return value;
}

export function loadConfig(file, env = process.env) {
  const configPath = path.resolve(file);
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const cfg = expandEnv(raw, env);
  cfg.databasePath = path.resolve(process.cwd(), cfg.databasePath || 'data/workpulse.sqlite');
  if (!cfg.apiToken || cfg.apiToken === 'change-me-to-a-long-random-token') {
    throw new Error('apiToken 未配置：请设置 WORKPULSE_API_TOKEN');
  }
  cfg.reminderLeadMinutes = cfg.reminderLeadMinutes ?? 30;
  cfg.retry = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 60000, ...(cfg.retry || {}) };
  cfg.digest = { periodHours: 24, maxChars: 3500, channels: [], ...(cfg.digest || {}) };
  cfg.quietHours = cfg.quietHours || null;
  cfg.timezone = cfg.timezone || 'Asia/Shanghai';
  cfg.notificationChannels = cfg.notificationChannels || [];
  cfg.adapters = cfg.adapters || {};
  return cfg;
}
