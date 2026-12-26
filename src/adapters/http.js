/** Shared JSON POST. Only one attempt: retry policy deliberately belongs to the durable outbox. */
export async function postJson(fetchImpl, url, body, headers = {}, timeoutMs = 10000) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // Fetch errors may contain the request URL which often embeds a bot token.
    // Persist only the error class, never the webhook URL or Authorization header.
    const code = error?.cause?.code || error?.code || error?.name || 'Error';
    throw new Error(`通道网络请求失败 (${code})`);
  }
  const raw = await response.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); } catch { /* non-JSON gateway response */ }
  }
  if (!response.ok) throw new Error(`通道 HTTP ${response.status}`);
  return data ?? {};
}
