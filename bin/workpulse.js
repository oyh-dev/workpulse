#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { SqliteStore } from '../src/store.js';
import { createAdapters } from '../src/adapters/index.js';
import { WorkPulse } from '../src/engine.js';
import { createServer } from '../src/server.js';

function context(configFile) {
  if (!configFile) throw new Error('需要 --config <json 文件>');
  try { process.loadEnvFile(path.resolve('.env')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const config = loadConfig(configFile);
  fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
  const store = new SqliteStore(config.databasePath);
  const engine = new WorkPulse({ store, adapters: createAdapters(config.adapters), config });
  return { config, store, engine };
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: {
      config: { type: 'string' }, file: { type: 'string' }, json: { type: 'string' },
      id: { type: 'string' }, now: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
      channels: { type: 'string' }, send: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command] = positionals;
  if (values.help || !command) {
    console.log('workpulse <serve|tick|ingest|digest|complete|stats> --config <file>');
    console.log('  serve                          启动 HTTP API 与定时调度');
    console.log('  ingest --file event.json       写入事件（或 --json \'{"kind":"notice","title":"..."}\'）');
    console.log('  complete --id <uuid>           标记完成');
    console.log('  digest [--from ISO --to ISO --send]  生成/发送摘要');
    console.log('  tick [--now ISO]               触发提醒并发送待发队列');
    console.log('  stats                          查看数量');
    return;
  }
  const { config, store, engine } = context(values.config);
  try {
    if (command === 'serve') {
      const server = createServer({ engine, apiToken: config.apiToken });
      const intervalMs = Math.max(5, Number(config.pollIntervalSeconds || 30)) * 1000;
      let running = false;
      const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try { await engine.runOnce(); } catch (error) { console.error(`调度失败: ${error.message}`); } finally { running = false; }
      }, intervalMs);
      timer.unref();
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port || 8787, config.host || '127.0.0.1', resolve); });
      console.log(`workpulse listening on http://${config.host || '127.0.0.1'}:${config.port || 8787}`);
      const stop = () => server.close(() => { clearInterval(timer); store.close(); process.exit(0); });
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
    } else if (command === 'ingest') {
      let input;
      if (values.file) input = JSON.parse(fs.readFileSync(path.resolve(values.file), 'utf8'));
      else if (values.json) input = JSON.parse(values.json);
      else if (positionals[0]) input = JSON.parse(positionals[0]);
      else throw new Error('ingest 需要事件 JSON');
      console.log(JSON.stringify(engine.ingest(input, { now: values.now }), null, 2));
    } else if (command === 'complete') {
      console.log(JSON.stringify(engine.complete(values.id, { now: values.now }), null, 2));
    } else if (command === 'digest') {
      if (values.send) {
        const channels = values.channels ? values.channels.split(',').filter(Boolean) : undefined;
        const result = await engine.sendDigest({ from: values.from, to: values.to, channels, now: values.to });
        console.log(result.digest.text);
        console.log(JSON.stringify({ enqueued: result.enqueued, skipped: result.skipped, flush: result.flush }));
      } else {
        console.log(engine.makeDigest({ from: values.from, to: values.to, now: values.to }).text);
      }
    } else if (command === 'tick') {
      console.log(JSON.stringify(await engine.runOnce({ now: values.now }), null, 2));
    } else if (command === 'stats') {
      console.log(JSON.stringify(engine.stats(), null, 2));
    } else throw new Error(`未知命令: ${command}`);
  } finally {
    if (command !== 'serve') store.close();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
