import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'bin', 'workpulse.js');
const run = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], {
  cwd: root, encoding: 'utf8', env: { ...process.env, ...env },
});

test('CLI help works without configuration and explains available commands', () => {
  const result = run(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /serve/);
  assert.match(result.stdout, /digest/);
});

test('CLI ingests idempotently, completes, and reports statistics against a temp database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpulse-cli-'));
  const configPath = path.join(dir, 'config.json');
  const config = {
    timezone: 'UTC', databasePath: path.join(dir, 'state.sqlite'),
    apiToken: '${WORKPULSE_TEST_TOKEN}', quietHours: null,
    adapters: {}, notificationChannels: [],
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  const env = { WORKPULSE_TEST_TOKEN: 'fixture-only-token' };
  const payload = JSON.stringify({ kind: 'notice', title: '示例通知', dedupeKey: 'cli-example-1' });
  const args = ['ingest', '--config', configPath, '--json', payload, '--now', '2026-12-26T09:00:00Z'];
  try {
    const first = run(args, env);
    assert.equal(first.status, 0, first.stderr);
    const created = JSON.parse(first.stdout);
    assert.equal(created.duplicate, false);
    assert.equal(created.event.title, '示例通知');

    const replay = run(args, env);
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(JSON.parse(replay.stdout).duplicate, true);

    const completed = run(['complete', '--config', configPath, '--id', created.event.id, '--now', '2026-12-26T09:10:00Z'], env);
    assert.equal(completed.status, 0, completed.stderr);
    assert.equal(JSON.parse(completed.stdout).event.status, 'done');

    const stats = run(['stats', '--config', configPath], env);
    assert.equal(stats.status, 0, stats.stderr);
    assert.deepEqual(JSON.parse(stats.stdout).events, { 'notice:done': 1 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
