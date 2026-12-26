import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function authorized(req, token) {
  const value = req.headers.authorization || '';
  if (!value.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(value.slice(7));
  const wanted = Buffer.from(token);
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}

async function readJson(req, limit = 262144) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('请求体过大');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!size) throw Object.assign(new Error('请求体不能为空'), { statusCode: 400 });
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求体不是有效 JSON'), { statusCode: 400 });
  }
}

/**
 * HTTP/JSON adapter around WorkPulse. Intended for a private network behind
 * TLS reverse proxy; only /healthz is unauthenticated.
 */
export function createServer({ engine, apiToken, logger = console }) {
  if (!engine) throw new Error('createServer 需要 engine');
  if (!apiToken) throw new Error('createServer 需要 apiToken');
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return json(res, 200, { ok: true, service: 'workpulse' });
      }
      if (!authorized(req, apiToken)) {
        return json(res, 401, { ok: false, error: '需要有效的 Bearer 令牌' });
      }
      if (req.method === 'POST' && url.pathname === '/api/events') {
        const body = await readJson(req);
        if (req.headers['idempotency-key'] && body && typeof body === 'object') {
          if (!body.dedupeKey) body.dedupeKey = req.headers['idempotency-key'];
        }
        const result = engine.ingest(body);
        return json(res, result.duplicate ? 200 : 201, { ok: true, duplicate: result.duplicate, event: result.event });
      }
      const complete = /^\/api\/events\/([0-9a-f-]+)\/complete$/.exec(url.pathname);
      if (req.method === 'POST' && complete) {
        const result = engine.complete(complete[1]);
        if (!result.event) return json(res, 404, { ok: false, error: '事件不存在' });
        return json(res, 200, { ok: true, changed: result.changed, event: result.event });
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        return json(res, 200, { ok: true, events: engine.store.listEvents() });
      }
      if (req.method === 'GET' && url.pathname === '/api/digest') {
        const options = {};
        if (url.searchParams.has('from')) options.from = url.searchParams.get('from');
        if (url.searchParams.has('to')) options.to = url.searchParams.get('to');
        const digest = engine.makeDigest(options);
        return json(res, 200, { ok: true, ...digest });
      }
      if (req.method === 'POST' && url.pathname === '/api/digest/send') {
        const body = await readJson(req);
        const result = await engine.sendDigest({ from: body.from, to: body.to, channels: body.channels });
        return json(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && url.pathname === '/api/tick') {
        return json(res, 200, { ok: true, ...(await engine.runOnce()) });
      }
      if (req.method === 'GET' && url.pathname === '/api/stats') {
        return json(res, 200, { ok: true, stats: engine.stats() });
      }
      return json(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      const status = Number(error.statusCode) || 400;
      if (status >= 500) logger.error?.(`request failed: ${error.message}`);
      return json(res, status, { ok: false, error: status >= 500 ? '服务内部错误' : error.message });
    }
  });
}
