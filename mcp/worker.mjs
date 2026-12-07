/**
 * drive.ski - Cloudflare Worker Streamable HTTP MCP Endpoint (/mcp)
 *
 * Zero-dependency remote MCP transport wrapping https://drive.ski static JSON
 * feeds. Deploy with `wrangler deploy` on Cloudflare Workers free tier.
 */

import {
  MAX_MCP_BATCH,
  MAX_MCP_BYTES,
  SERVER_INFO,
  TOOL_DEFINITIONS,
  handleMcpRequest,
} from './tools.mjs';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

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

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const baseUrl = env.DRIVE_SKI_BASE_URL || 'https://drive.ski';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/mcp')) {
      return new Response(
        JSON.stringify({
          server: SERVER_INFO,
          transport: 'streamable-http',
          endpoint: '/mcp',
          tools: TOOL_DEFINITIONS.map((t) => t.name),
          docs: 'https://drive.ski/agents.html',
        }, null, 2),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            ...CORS_HEADERS,
          },
        },
      );
    }

    if (request.method !== 'POST' || (url.pathname !== '/mcp' && url.pathname !== '/')) {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', Allow: 'GET, POST, OPTIONS', ...CORS_HEADERS },
      });
    }

    const rawBody = await readBoundedText(request, MAX_MCP_BYTES);
    if (!rawBody.ok) {
      const msg = rawBody.status === 413 ? 'Payload too large' : 'Failed reading body';
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: msg } }),
        { status: rawBody.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS } },
      );
    }

    let body;
    try {
      body = JSON.parse(rawBody.text);
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
        { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS } },
      );
    }

    if (Array.isArray(body)) {
      if (body.length === 0) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS } },
        );
      }
      if (body.length > MAX_MCP_BATCH) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: `Invalid Request: batch size exceeds limit (${MAX_MCP_BATCH})` },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS } },
        );
      }
      const replies = (
        await Promise.all(
          body.map((item) =>
            handleMcpRequest(item, { baseUrl }).catch(() => ({
              jsonrpc: '2.0',
              id: item?.id ?? null,
              error: { code: -32603, message: 'Internal error' },
            })),
          ),
        )
      ).filter((r) => r !== null);
      if (replies.length === 0) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store', ...CORS_HEADERS } });
      return new Response(JSON.stringify(replies), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS },
      });
    }

    const reply = await handleMcpRequest(body, { baseUrl }).catch(() => ({
      jsonrpc: '2.0',
      id: body?.id ?? null,
      error: { code: -32603, message: 'Internal error' },
    }));
    if (reply === null) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store', ...CORS_HEADERS } });
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS },
    });
  },
};
