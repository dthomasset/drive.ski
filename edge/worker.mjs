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

import { SERVER_INFO, TOOL_DEFINITIONS, handleMcpRequest } from '../mcp/tools.mjs';
import {
  MAX_BEACON_BYTES,
  buildMcpEvents,
  buildPassthroughEvent,
  insertEdgeEvents,
  isAuthenticatedInternalRequest,
  sanitizeHumanBatch,
  shouldLogPassthrough,
  validateBeaconOrigin,
} from './telemetry.mjs';

const MCP_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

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

function beaconHeaders(allowedOrigin) {
  const headers = {
    'Cache-Control': 'no-store',
    Vary: 'Origin',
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

async function handleBeacon(request, env, nowMs) {
  const originCheck = validateBeaconOrigin(request);
  if (request.method === 'OPTIONS') {
    if (!originCheck.ok) {
      return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
    }
    return new Response(null, { status: 204, headers: beaconHeaders(originCheck.allowedOrigin) });
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST, OPTIONS', Vary: 'Origin' } });
  }
  if (!originCheck.ok) {
    return new Response(JSON.stringify({ error: 'Forbidden origin' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', Vary: 'Origin' },
    });
  }
  if (!isAllowedBeaconContentType(request.headers.get('Content-Type'))) {
    return new Response(JSON.stringify({ error: 'Unsupported Content-Type' }), {
      status: 415,
      headers: { 'Content-Type': 'application/json', ...beaconHeaders(originCheck.allowedOrigin) },
    });
  }
  const declaredLen = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BEACON_BYTES) {
    return new Response(JSON.stringify({ error: 'Payload too large' }), {
      status: 413,
      headers: { 'Content-Type': 'application/json', ...beaconHeaders(originCheck.allowedOrigin) },
    });
  }

  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return new Response(JSON.stringify({ error: 'Failed reading body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...beaconHeaders(originCheck.allowedOrigin) },
    });
  }

  const sanitized = sanitizeHumanBatch(rawText, request, nowMs);
  if (!sanitized.ok) {
    return new Response(JSON.stringify({ error: sanitized.error }), {
      status: sanitized.status,
      headers: { 'Content-Type': 'application/json', ...beaconHeaders(originCheck.allowedOrigin) },
    });
  }

  if (env?.ANALYTICS_DB) {
    try {
      await insertEdgeEvents(env.ANALYTICS_DB, sanitized.rows);
    } catch {
      return new Response(JSON.stringify({ error: 'Storage unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', ...beaconHeaders(originCheck.allowedOrigin) },
      });
    }
  }
  return new Response(null, { status: 204, headers: beaconHeaders(originCheck.allowedOrigin) });
}

async function handleMcp(request, env, ctx, fetchImpl, nowMs, startedAt) {
  const baseUrl = env?.DRIVE_SKI_BASE_URL || 'https://drive.ski';
  const internalSecret = String(env?.INTERNAL_SECRET || '').trim();
  const isInternalProbe = isAuthenticatedInternalRequest(request, internalSecret);
  const internalFetch = internalSecret
    ? (url, init = {}) => {
        const hdrs = new Headers(init.headers || {});
        hdrs.set('X-DriveSki-Internal', internalSecret);
        return fetchImpl(url, { ...init, headers: hdrs });
      }
    : fetchImpl;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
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
      { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...MCP_CORS_HEADERS } },
    );
  }

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json', Allow: 'GET, POST, OPTIONS', ...MCP_CORS_HEADERS },
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
      { status: 400, headers: { 'Content-Type': 'application/json', ...MCP_CORS_HEADERS } },
    );
  }

  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((item) => handleMcpRequest(item, { baseUrl, fetchImpl: internalFetch })))).filter(
      (r) => r !== null,
    );
    const status = replies.length === 0 ? 202 : 200;
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (!isInternalProbe) {
      scheduleFailOpenWork(env, ctx, () => buildMcpEvents(request, body, replies, status, nowMs, { env, durationMs }));
    }
    if (replies.length === 0) return new Response(null, { status: 202, headers: MCP_CORS_HEADERS });
    return new Response(JSON.stringify(replies), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...MCP_CORS_HEADERS },
    });
  }

  const reply = await handleMcpRequest(body, { baseUrl, fetchImpl: internalFetch });
  const status = reply === null ? 202 : 200;
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (!isInternalProbe) {
    scheduleFailOpenWork(env, ctx, () => buildMcpEvents(request, body, reply, status, nowMs, { env, durationMs }));
  }
  if (reply === null) return new Response(null, { status: 202, headers: MCP_CORS_HEADERS });
  return new Response(JSON.stringify(reply), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...MCP_CORS_HEADERS },
  });
}

async function handlePassthrough(pathname, request, env, ctx, fetchImpl, nowMs, startedAt) {
  // Forward untouched to origin with zero HTML/body buffering.
  const response = await fetchImpl(request);
  if (String(env?.LOG_PASSTHROUGH ?? '1') === '0') return response;
  if (request.method !== 'GET' && request.method !== 'HEAD') return response;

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

export function createEdgeHandler({ fetchImpl = fetch, nowFn = () => Date.now() } = {}) {
  return {
    async fetch(request, env = {}, ctx = null) {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const nowMs = nowFn();
      const startedAt = Date.now();

      if (pathname === '/_p') {
        return handleBeacon(request, env, nowMs);
      }
      if (pathname === '/mcp') {
        return handleMcp(request, env, ctx, fetchImpl, nowMs, startedAt);
      }
      if (
        pathname.startsWith('/api/') ||
        pathname.startsWith('/.well-known/') ||
        pathname === '/blog' ||
        pathname.startsWith('/blog/') ||
        PASSTHROUGH_EXACT_PATHS.has(pathname)
      ) {
        return handlePassthrough(pathname, request, env, ctx, fetchImpl, nowMs, startedAt);
      }
      return fetchImpl(request);
    },
  };
}

export default createEdgeHandler();
