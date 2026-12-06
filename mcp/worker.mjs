/**
 * drive.ski - Cloudflare Worker Streamable HTTP MCP Endpoint (/mcp)
 *
 * Zero-dependency remote MCP transport wrapping https://drive.ski static JSON
 * feeds. Deploy with `wrangler deploy` on Cloudflare Workers free tier.
 */

import { SERVER_INFO, TOOL_DEFINITIONS, handleMcpRequest } from './tools.mjs';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id',
};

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
        { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS } },
      );
    }

    if (request.method !== 'POST' || (url.pathname !== '/mcp' && url.pathname !== '/')) {
      return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', Allow: 'GET, POST, OPTIONS', ...CORS_HEADERS },
      });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
        { status: 400, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } },
      );
    }

    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((item) => handleMcpRequest(item, { baseUrl })))).filter((r) => r !== null);
      if (replies.length === 0) return new Response(null, { status: 202, headers: CORS_HEADERS });
      return new Response(JSON.stringify(replies), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
      });
    }

    const reply = await handleMcpRequest(body, { baseUrl });
    if (reply === null) return new Response(null, { status: 202, headers: CORS_HEADERS });
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
    });
  },
};
