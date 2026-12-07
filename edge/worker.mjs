/**
 * drive.ski - Unified First-Party Cloudflare Edge Worker (`drive-ski-edge`)
 *
 * Handles three clean surfaces with zero third-party analytics vendors, zero
 * cookies, and zero raw IP storage:
 *   1. POST /_p      -> First-party human analytics beacon ingest into D1
 *   2. GET/POST /mcp -> Live Streamable HTTP MCP server + D1 tool telemetry
 *   3. Pass-through  -> Non-blocking fail-open AI agent, crawler, and dark-social
 *                       unfurler telemetry on discovery/API/HTML surfaces
 *                       (human HTML browser requests pass straight through with
 *                       zero buffering and zero D1 writes).
 */

import {
  MAX_MCP_BATCH,
  MAX_MCP_BYTES,
  SERVER_INFO,
  TOOL_DEFINITIONS,
  handleMcpRequest,
} from '../mcp/tools.mjs';
import {
  MAX_BEACON_BYTES,
  buildMcpEvents,
  buildPassthroughEvent,
  insertEdgeEvents,
  isAuthenticatedInternalRequest,
  isCanonicalApiPath,
  sanitizeHumanBatch,
  shouldLogPassthrough,
  validateBeaconOrigin,
} from './telemetry.mjs';

const MCP_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
  'X-Frame-Options': 'DENY',
};

const HSTS_VALUE = 'max-age=31536000; includeSubDomains';
const HTML_CSP_VALUE = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'";
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const MAX_MCP_CACHE_ENTRIES = 16;
const DEFAULT_MCP_CACHE_TTL_MS = 60_000;
const STATIC_API_LONG_TTL_PATHS = new Set(['/api/v1/feeders.json', '/api/v1/places.json']);
const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

const PASSTHROUGH_EXACT_PATHS = new Set([
  '/',
  '/index.html',
  '/agents.html',
  '/about.html',
  '/llms.txt',
  '/SKILL.md',
  '/openapi.json',
  '/robots.txt',
  '/sitemap.xml',
  '/server.json',
  '/mcp/manifest.json',
]);

const HTML_PASSTHROUGH_PATHS = new Set(['/', '/index.html', '/agents.html', '/about.html']);

function securityHeaders({ isHttps = true, isHtml = false } = {}) {
  const headers = { ...BASE_SECURITY_HEADERS };
  if (isHttps) headers['Strict-Transport-Security'] = HSTS_VALUE;
  if (isHtml) headers['Content-Security-Policy'] = HTML_CSP_VALUE;
  return headers;
}

function applySecurityHeaders(response, { isHttps = true, isHtml = false } = {}) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(securityHeaders({ isHttps, isHtml }))) {
    if (!headers.has(k)) headers.set(k, v);
  }
  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function resolvePassthroughCacheTtl(pathname) {
  if (STATIC_API_LONG_TTL_PATHS.has(pathname)) return 300;
  if (pathname.startsWith('/api/v1/')) return 120;
  if (pathname.startsWith('/api/')) return 60;
  if (HTML_PASSTHROUGH_PATHS.has(pathname) || pathname === '/blog' || pathname.startsWith('/blog/')) {
    return 60;
  }
  if (pathname.startsWith('/.well-known/') || PASSTHROUGH_EXACT_PATHS.has(pathname)) {
    return 300;
  }
  return 0;
}

function isHtmlPathOrResponse(pathname, response) {
  const ct = String(response?.headers?.get('Content-Type') || '').toLowerCase();
  if (ct.includes('text/html')) return true;
  return HTML_PASSTHROUGH_PATHS.has(pathname) || pathname === '/blog' || (pathname.startsWith('/blog/') && pathname.endsWith('.html'));
}

async function readBoundedText(request, maxBytes) {
  const declaredLen = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return { ok: false, status: 413, text: '' };
  }
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          reader.cancel().catch(() => {});
          return { ok: false, status: 413, text: '' };
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return { ok: true, status: 200, text: TEXT_DECODER.decode(merged) };
    } catch {
      return { ok: false, status: 400, text: '' };
    }
  }
  try {
    const text = await request.text();
    if (TEXT_ENCODER.encode(text).byteLength > maxBytes) {
      return { ok: false, status: 413, text: '' };
    }
    return { ok: true, status: 200, text };
  } catch {
    return { ok: false, status: 400, text: '' };
  }
}

function beaconHeaders(allowedOrigin, isHttps = true) {
  const headers = {
    'Cache-Control': 'no-store',
    Vary: 'Origin',
    ...securityHeaders({ isHttps, isHtml: false }),
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
  }
  return headers;
}

function isAllowedBeaconContentType(ct) {
  const lower = String(ct || '').toLowerCase();
  return lower.startsWith('text/plain') || lower.startsWith('application/json');
}

function shouldSampleBeacon(env) {
  if (String(env?.LOG_BEACONS ?? '1') === '0') return false;
  if (env?.BEACON_SAMPLE_RATE === undefined || env?.BEACON_SAMPLE_RATE === null || env?.BEACON_SAMPLE_RATE === '') {
    return true;
  }
  const rate = Number(env.BEACON_SAMPLE_RATE);
  if (!Number.isFinite(rate)) return true;
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return Math.random() < rate;
}

function scheduleFailOpenWork(env, ctx, buildRowsFn) {
  if (!env?.ANALYTICS_DB) return;
  const work = Promise.resolve()
    .then(buildRowsFn)
    .then((rows) => {
      if (!rows || rows.length === 0) return 0;
      return insertEdgeEvents(env.ANALYTICS_DB, rows);
    })
    .catch(() => 0);
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(work);
  }
}

async function handleBeacon(request, env, ctx, nowMs, isHttps) {
  const originCheck = validateBeaconOrigin(request);
  if (request.method === 'OPTIONS') {
    if (!originCheck.ok) {
      return new Response(null, { status: 403, headers: { Vary: 'Origin', ...securityHeaders({ isHttps }) } });
    }
    return new Response(null, { status: 204, headers: beaconHeaders(originCheck.allowedOrigin, isHttps) });
  }
  if (request.method !== 'POST') {
    return new Response(null, {
      status: 405,
      headers: { Allow: 'POST, OPTIONS', Vary: 'Origin', ...securityHeaders({ isHttps }) },
    });
  }
  if (!originCheck.ok) {
    return new Response(JSON.stringify({ error: 'Forbidden origin' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', Vary: 'Origin', ...securityHeaders({ isHttps }) },
    });
  }
  if (!isAllowedBeaconContentType(request.headers.get('Content-Type'))) {
    return new Response(JSON.stringify({ error: 'Unsupported Content-Type' }), {
      status: 415,
      headers: { 'Content-Type': 'application/json', ...beaconHeaders(originCheck.allowedOrigin, isHttps) },
    });
  }

  const rawBody = await readBoundedText(request, MAX_BEACON_BYTES);
  if (!rawBody.ok) {
    const error = rawBody.status === 413 ? 'Payload too large' : 'Failed reading body';
    return new Response(JSON.stringify({ error }), {
      status: rawBody.status,
      headers: { 'Content-Type': 'application/json', ...beaconHeaders(originCheck.allowedOrigin, isHttps) },
    });
  }

  const sanitized = sanitizeHumanBatch(rawBody.text, request, nowMs);
  if (!sanitized.ok) {
    return new Response(JSON.stringify({ error: sanitized.error }), {
      status: sanitized.status,
      headers: { 'Content-Type': 'application/json', ...beaconHeaders(originCheck.allowedOrigin, isHttps) },
    });
  }

  if (env?.ANALYTICS_DB && shouldSampleBeacon(env)) {
    if (ctx && typeof ctx.waitUntil === 'function') {
      scheduleFailOpenWork(env, ctx, () => sanitized.rows);
    } else {
      try {
        await insertEdgeEvents(env.ANALYTICS_DB, sanitized.rows);
      } catch {
        // Fail open: analytics storage issues must never trigger 503 storms on human browsers.
      }
    }
  }
  return new Response(null, { status: 204, headers: beaconHeaders(originCheck.allowedOrigin, isHttps) });
}

function makeCachedMcpFetch(fetchImpl, internalSecret, mcpCache, mcpCacheTtlMs, nowFn) {
  return async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const cacheKey = typeof url === 'string' ? url : url?.url || '';
    const canCache = method === 'GET' && mcpCache && mcpCacheTtlMs > 0 && Boolean(cacheKey);
    const now = nowFn();

    if (canCache) {
      const hit = mcpCache.get(cacheKey);
      if (hit && hit.expiresAt > now) {
        return new Response(hit.text, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      if (hit) mcpCache.delete(cacheKey);
    }

    const hdrs = new Headers(init.headers || {});
    if (internalSecret) hdrs.set('X-DriveSki-Internal', internalSecret);
    const res = await fetchImpl(url, { ...init, headers: hdrs });

    if (canCache && res && res.ok && res.status === 200) {
      const text = await res.text();
      if (text.length <= 1024 * 1024) {
        try {
          JSON.parse(text);
          if (mcpCache.size >= MAX_MCP_CACHE_ENTRIES) {
            const oldestKey = mcpCache.keys().next().value;
            if (oldestKey !== undefined) mcpCache.delete(oldestKey);
          }
          mcpCache.set(cacheKey, { text, expiresAt: now + mcpCacheTtlMs });
        } catch {
          // Never cache non-JSON 200 responses (e.g. HTML error pages).
        }
      }
      return new Response(text, {
        status: 200,
        headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json; charset=utf-8' },
      });
    }
    return res;
  };
}

async function handleMcp(request, env, ctx, fetchImpl, nowMs, startedAt, { mcpCache, mcpCacheTtlMs, nowFn, isHttps }) {
  const baseUrl = env?.DRIVE_SKI_BASE_URL || 'https://drive.ski';
  const internalSecret = String(env?.INTERNAL_SECRET || '').trim();
  const isInternalProbe = isAuthenticatedInternalRequest(request, internalSecret);
  const internalFetch = makeCachedMcpFetch(fetchImpl, internalSecret, mcpCache, mcpCacheTtlMs, nowFn);
  const baseHeaders = { ...MCP_CORS_HEADERS, ...securityHeaders({ isHttps, isHtml: false }) };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: baseHeaders });
  }

  if (request.method === 'GET') {
    if (!isInternalProbe) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      scheduleFailOpenWork(env, ctx, () => buildMcpEvents(request, null, null, 200, nowMs, { env, durationMs }));
    }
    return new Response(
      JSON.stringify(
        {
          server: SERVER_INFO,
          transport: 'streamable-http',
          endpoint: '/mcp',
          tools: TOOL_DEFINITIONS.map((t) => t.name),
          docs: 'https://drive.ski/agents.html',
        },
        null,
        2,
      ),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          ...baseHeaders,
        },
      },
    );
  }

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json', Allow: 'GET, POST, OPTIONS', 'Cache-Control': 'no-store', ...baseHeaders },
    });
  }

  const rawBody = await readBoundedText(request, MAX_MCP_BYTES);
  if (!rawBody.ok) {
    const msg = rawBody.status === 413 ? 'Payload too large' : 'Failed reading body';
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: msg } }),
      { status: rawBody.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...baseHeaders } },
    );
  }

  let body;
  try {
    body = JSON.parse(rawBody.text);
  } catch {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
      { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...baseHeaders } },
    );
  }

  const safeDispatch = (item) =>
    handleMcpRequest(item, { baseUrl, fetchImpl: internalFetch }).catch(() => ({
      jsonrpc: '2.0',
      id: item?.id ?? null,
      error: { code: -32603, message: 'Internal error' },
    }));

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } }),
        { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...baseHeaders } },
      );
    }
    if (body.length > MAX_MCP_BATCH) {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `Invalid Request: batch size exceeds limit (${MAX_MCP_BATCH})` },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...baseHeaders } },
      );
    }
    const replies = (await Promise.all(body.map(safeDispatch))).filter((r) => r !== null);
    const status = replies.length === 0 ? 202 : 200;
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (!isInternalProbe) {
      scheduleFailOpenWork(env, ctx, () => buildMcpEvents(request, body, replies, status, nowMs, { env, durationMs }));
    }
    if (replies.length === 0) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store', ...baseHeaders } });
    return new Response(JSON.stringify(replies), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...baseHeaders },
    });
  }

  const reply = await safeDispatch(body);
  const status = reply === null ? 202 : 200;
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (!isInternalProbe) {
    scheduleFailOpenWork(env, ctx, () => buildMcpEvents(request, body, reply, status, nowMs, { env, durationMs }));
  }
  if (reply === null) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store', ...baseHeaders } });
  return new Response(JSON.stringify(reply), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...baseHeaders },
  });
}

function shouldSkipScanner404Log(pathname, status) {
  if (status !== 404) return false;
  if (pathname.startsWith('/api/') && !isCanonicalApiPath(pathname)) return true;
  if (pathname.startsWith('/blog/') && !pathname.endsWith('.html') && pathname !== '/blog/rss.xml') return true;
  return false;
}

async function handlePassthrough(pathname, url, request, env, ctx, fetchImpl, nowMs, startedAt) {
  const isHttps = url.protocol === 'https:';
  const isReadMethod = request.method === 'GET' || request.method === 'HEAD';
  const cacheTtl = isReadMethod ? resolvePassthroughCacheTtl(pathname) : 0;

  // GitHub Pages is a pure static host and ignores query strings; stripping
  // query parameters on static origin GET/HEAD fetches collapses viral
  // `?utm_source=...` / `?breck/wb/...` / `?fbclid=...` traffic onto a single
  // Cloudflare PoP cache key without buffering the response body.
  const originRequest =
    isReadMethod && cacheTtl > 0 && url.search
      ? new Request(`${url.origin}${url.pathname}`, { method: request.method, headers: request.headers })
      : request;
  const fetchInit =
    cacheTtl > 0
      ? { cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': cacheTtl, '404': 60 } } }
      : undefined;

  let rawResponse;
  try {
    rawResponse = fetchInit ? await fetchImpl(originRequest, fetchInit) : await fetchImpl(originRequest);
  } catch {
    return new Response(JSON.stringify({ error: 'Upstream origin unavailable' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...securityHeaders({ isHttps }) },
    });
  }

  const response = applySecurityHeaders(rawResponse, {
    isHttps,
    isHtml: isHtmlPathOrResponse(pathname, rawResponse),
  });

  if (String(env?.LOG_PASSTHROUGH ?? '1') === '0') return response;
  if (!isReadMethod) return response;
  if (shouldSkipScanner404Log(pathname, response.status)) return response;

  const decision = shouldLogPassthrough(pathname, request, String(env?.INTERNAL_SECRET || '').trim());
  if (decision.log) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    scheduleFailOpenWork(env, ctx, async () => [
      await buildPassthroughEvent(pathname, request, response.status, decision.isFirstPartyPwa, nowMs, {
        env,
        durationMs,
        eventName: decision.eventName || 'agent_api_fetch',
      }),
    ]);
  }
  return response;
}

export function createEdgeHandler({
  fetchImpl = fetch,
  nowFn = () => Date.now(),
  mcpCacheTtlMs = DEFAULT_MCP_CACHE_TTL_MS,
} = {}) {
  const mcpCache = new Map();
  return {
    async fetch(request, env = {}, ctx = null) {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const nowMs = nowFn();
      const startedAt = Date.now();
      const isHttps = url.protocol === 'https:';

      if (pathname === '/_p') {
        return handleBeacon(request, env, ctx, nowMs, isHttps);
      }
      if (pathname === '/mcp') {
        return handleMcp(request, env, ctx, fetchImpl, nowMs, startedAt, {
          mcpCache,
          mcpCacheTtlMs,
          nowFn,
          isHttps,
        });
      }
      if (
        pathname.startsWith('/api/') ||
        pathname.startsWith('/.well-known/') ||
        pathname === '/blog' ||
        pathname.startsWith('/blog/') ||
        PASSTHROUGH_EXACT_PATHS.has(pathname)
      ) {
        return handlePassthrough(pathname, url, request, env, ctx, fetchImpl, nowMs, startedAt);
      }
      try {
        const res = await fetchImpl(request);
        return applySecurityHeaders(res, { isHttps, isHtml: isHtmlPathOrResponse(pathname, res) });
      } catch {
        return new Response(JSON.stringify({ error: 'Upstream origin unavailable' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...securityHeaders({ isHttps }) },
        });
      }
    },
  };
}

export default createEdgeHandler();
