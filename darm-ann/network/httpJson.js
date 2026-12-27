'use strict';

/**
 * Minimal JSON-over-HTTP client for node-to-node calls (built-in fetch, no dependencies).
 *
 *   httpJson({ uri, method = 'GET', headers, body, timeoutMs }) → parsed JSON body
 *
 * Rejects on a non-2xx status, a timeout or a network error. Redirects are NOT followed:
 * calls can carry the cluster token, and a peer must not be able to bounce it elsewhere.
 */
async function httpJson({ uri, method = 'GET', headers = {}, body, timeoutMs = 10000 }) {
  const url = new URL(uri);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`unsupported protocol ${url.protocol}`);
  const res = await fetch(url, {
    method,
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`${method} ${url.origin}${url.pathname} → HTTP ${res.status}`), { statusCode: res.status });
  try { return JSON.parse(text); } catch (_e) { return text; }
}

module.exports = httpJson;
