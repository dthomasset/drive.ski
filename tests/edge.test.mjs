import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EDGE_EVENT_COLUMNS,
  MAX_BEACON_BYTES,
  classifyAgentFamily,
  classifyMcpError,
  isCanonicalApiPath,
  parseCoarseClientUa,
} from '../edge/telemetry.mjs';
import { createEdgeHandler } from '../edge/worker.mjs';
import { normalizeResortSlug } from '../js/geohash.js';

function makeFakeD1({ shouldThrow = false } = {}) {
  const inserted = [];
  return {
    inserted,
    prepare(sql) {
      return {
        bind(...args) {
          return { sql, args };
        },
      };
    },
    async batch(stmts) {
      if (shouldThrow) throw new Error('Simulated D1 outage');
      for (const s of stmts) {
        const row = {};
        EDGE_EVENT_COLUMNS.forEach((col, i) => {
          row[col] = s.args[i];
        });
        inserted.push(row);
      }
      return stmts.map(() => ({ success: true }));
    },
  };
}

function makeFakeCtx() {
  const pending = [];
  return {
    waitUntil(promise) {
      pending.push(Promise.resolve(promise));
    },
    async flush() {
      await Promise.all(pending);
    },
  };
}

function attachCf(req, cf = { city: 'Boulder', regionCode: 'CO', country: 'US' }) {
  Object.defineProperty(req, 'cf', { value: cf, configurable: true });
  return req;
}

test('beacon /_p enforces origin, content-type, size cap, batch limit, allowlist, and PII stripping', async () => {
  const db = makeFakeD1();
  const worker = createEdgeHandler({ nowFn: () => Date.parse('2026-12-06T14:00:00Z') });
  const env = { ANALYTICS_DB: db };

  // Missing origin/referer -> 403
  const noOrig = await worker.fetch(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ batch: [{ event: 'session_start', distinct_id: 'vis_1', properties: {} }] }),
    }),
    env,
  );
  assert.equal(noOrig.status, 403);

  // Evil origin -> 403
  const badOrig = await worker.fetch(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ batch: [{ event: 'session_start', distinct_id: 'vis_1', properties: {} }] }),
    }),
    env,
  );
  assert.equal(badOrig.status, 403);

  // Bad Content-Type -> 415
  const badCt = await worker.fetch(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: { Origin: 'https://drive.ski', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    }),
    env,
  );
  assert.equal(badCt.status, 415);

  // Oversize body -> 413
  const huge = await worker.fetch(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: { Origin: 'https://drive.ski', 'Content-Type': 'text/plain' },
      body: 'x'.repeat(MAX_BEACON_BYTES + 10),
    }),
    env,
  );
  assert.equal(huge.status, 413);

  // Batch of 31 events -> 400
  const batch31 = Array.from({ length: 31 }, (_, i) => ({
    event: 'trip_viewed',
    distinct_id: `vis_${i}`,
    properties: {},
  }));
  const tooMany = await worker.fetch(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: { Origin: 'https://drive.ski', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ batch: batch31 }),
    }),
    env,
  );
  assert.equal(tooMany.status, 400);

  // Disallowed event name -> 400
  const badEv = await worker.fetch(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: { Origin: 'https://drive.ski', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ batch: [{ event: 'arbitrary_spam', distinct_id: 'vis_1', properties: {} }] }),
    }),
    env,
  );
  assert.equal(badEv.status, 400);
  assert.equal(db.inserted.length, 0);

  // Valid batch strips $ip, $current_url, $referrer, truncates 6-char geohash -> 4-char, reflects origin (never *)
  const validReq = attachCf(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: {
        Origin: 'https://drive.ski',
        'Content-Type': 'text/plain',
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
        'CF-Connecting-IP': '203.0.113.42',
      },
      body: JSON.stringify({
        batch: [{
          event: 'trip_viewed',
          distinct_id: 'vis_abc',
          timestamp: '2026-12-06T14:00:00Z',
          properties: {
            $insert_id: 'ev_123',
            $session_id: 'ses_99',
            $ip: '203.0.113.42',
            $current_url: 'https://drive.ski/?breck/wb/9xj5ss',
            $referrer: 'https://evil.com/secret',
            page_path: '/?breck/wb/9xj5ss',
            origin_zone: '9xj5ss',
            resort: 'breck',
            dir: 'wb',
          },
        }],
      }),
    }),
  );
  const okResp = await worker.fetch(validReq, env);
  assert.equal(okResp.status, 204);
  assert.equal(okResp.headers.get('Access-Control-Allow-Origin'), 'https://drive.ski');
  assert.equal(okResp.headers.get('Vary'), 'Origin');
  assert.equal(db.inserted.length, 1);

  const row = db.inserted[0];
  assert.equal(row.event_uuid, 'ev_123');
  assert.equal(row.event_name, 'trip_viewed');
  assert.equal(row.visitor_id, 'vis_abc');
  assert.equal(row.session_id, 'ses_99');
  assert.equal(row.geo_city, 'Boulder');
  assert.equal(row.geo_region, 'CO');
  assert.equal(row.geo_country, 'US');
  assert.equal(row.device_type, 'mobile');
  assert.equal(row.os_name, 'iOS');
  assert.equal(row.browser_name, 'Safari');
  assert.equal(row.props_json.includes('203.0.113.42'), false);
  assert.equal(row.props_json.includes('9xj5ss'), false);
  assert.equal(row.props_json.includes('$current_url'), false);
  const props = JSON.parse(row.props_json);
  assert.equal(props.origin_zone, '9xj5');
  assert.equal(props.page_path, '/');
});

test('pass-through skips PWA same-origin /api/* hydration, logs LLM fetches, respects kill-switch, and fails open on D1 outage', async () => {
  const originFetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  // 1. Same-origin PWA fetch to /api/v1/resorts/breck.json is skipped
  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const worker = createEdgeHandler({ fetchImpl: originFetch, nowFn: () => Date.parse('2026-12-06T14:00:00Z') });
  const pwaReq = attachCf(
    new Request('https://drive.ski/api/v1/resorts/breck.json', {
      headers: { 'Sec-Fetch-Site': 'same-origin', Referer: 'https://drive.ski/', 'User-Agent': 'Mozilla/5.0 Safari' },
    }),
  );
  const r1 = await worker.fetch(pwaReq, { ANALYTICS_DB: db }, ctx);
  await ctx.flush();
  assert.equal(r1.status, 200);
  assert.equal(db.inserted.length, 0);

  // 2. External Claude fetch to /api/v1/resorts/breck.json & ChatGPT fetch to /llms.txt are logged
  const claudeReq = attachCf(
    new Request('https://drive.ski/api/v1/resorts/breck.json', {
      headers: { 'User-Agent': 'Claude-User/1.0' },
    }),
  );
  const gptReq = attachCf(
    new Request('https://drive.ski/llms.txt', {
      headers: { 'User-Agent': 'ChatGPT-User/1.0' },
    }),
  );
  await worker.fetch(claudeReq, { ANALYTICS_DB: db }, ctx);
  await worker.fetch(gptReq, { ANALYTICS_DB: db }, ctx);
  await ctx.flush();
  assert.equal(db.inserted.length, 2);
  assert.equal(db.inserted[0].event_name, 'agent_api_fetch');
  assert.equal(db.inserted[0].agent_family, 'claude');
  assert.equal(db.inserted[0].endpoint, '/api/v1/resorts/breck.json');
  assert.equal(JSON.parse(db.inserted[0].props_json).resort, 'breck');
  assert.equal(db.inserted[1].agent_family, 'chatgpt');
  assert.equal(db.inserted[1].endpoint, '/llms.txt');

  // 3. Spoofed X-DriveSki-Internal header must NOT suppress logging
  const spoofReq = attachCf(
    new Request('https://drive.ski/api/v1/resorts/vail.json', {
      headers: { 'User-Agent': 'Claude-User/1.0', 'X-DriveSki-Internal': 'mcp-subrequest' },
    }),
  );
  await worker.fetch(spoofReq, { ANALYTICS_DB: db }, ctx);
  await worker.fetch(spoofReq, { ANALYTICS_DB: db, INTERNAL_SECRET: 'real-secret' }, ctx);
  await ctx.flush();
  assert.equal(db.inserted.length, 4);

  // 4. Kill-switch LOG_PASSTHROUGH=0 disables pass-through writes
  await worker.fetch(claudeReq, { ANALYTICS_DB: db, LOG_PASSTHROUGH: '0' }, ctx);
  await ctx.flush();
  assert.equal(db.inserted.length, 4);

  // 5. D1 outage fails open (origin response still 200 with intact body)
  const brokenDb = makeFakeD1({ shouldThrow: true });
  const ctx2 = makeFakeCtx();
  const rOutage = await worker.fetch(claudeReq, { ANALYTICS_DB: brokenDb }, ctx2);
  await ctx2.flush();
  assert.equal(rOutage.status, 200);
  assert.deepEqual(await rOutage.json(), { ok: true });
});

test('MCP endpoint logs agent_mcp_call once with zero internal subrequest double-logging and zero raw origin leak', async () => {
  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const internalHeadersSeen = [];

  // Simulate routing subrequests back through the same edge worker to prove X-DriveSki-Internal suppresses double-logging
  const fixtures = {
    '/api/v1/index.json': { local_time: '2026-12-06 07:00 MST', resorts: [], hubs: [], corridor_status_summary: {} },
    '/api/v1/corridor.json': { local_time: '2026-12-06 07:00 MST', corridors: { 'I-70': {} }, active_alerts: [] },
  };
  let worker;
  const loopbackFetch = async (input, init = {}) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const hdr = req.headers.get('X-DriveSki-Internal');
    if (hdr) internalHeadersSeen.push(hdr);
    // Pass through the edge handler's passthrough path; it must NOT log an agent_api_fetch!
    const innerWorker = createEdgeHandler({
      fetchImpl: async (r) => {
        const u = new URL(r.url);
        return new Response(JSON.stringify(fixtures[u.pathname] || {}), { status: 200 });
      },
    });
    return innerWorker.fetch(req, { ANALYTICS_DB: db, INTERNAL_SECRET: 'sec-123' }, ctx);
  };
  worker = createEdgeHandler({ fetchImpl: loopbackFetch, nowFn: () => Date.parse('2026-12-06T14:00:00Z') });

  // Call list_resorts via MCP POST
  const rpcReq = attachCf(
    new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Anthropic-Claude-Desktop/1.2', 'Mcp-Session-Id': 'mses_1' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_resorts', arguments: {} },
      }),
    }),
  );
  const resp = await worker.fetch(rpcReq, { ANALYTICS_DB: db, INTERNAL_SECRET: 'sec-123' }, ctx);
  await ctx.flush();

  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get('Access-Control-Expose-Headers'), 'Mcp-Session-Id, MCP-Protocol-Version');
  assert.deepEqual(internalHeadersSeen, ['sec-123']);
  // Exactly ONE row logged (agent_mcp_call), zero duplicate agent_api_fetch rows!
  assert.equal(db.inserted.length, 1);
  assert.equal(db.inserted[0].event_name, 'agent_mcp_call');
  assert.equal(db.inserted[0].agent_family, 'claude');
  assert.equal(db.inserted[0].tool_name, 'list_resorts');
  assert.equal(db.inserted[0].session_id, 'mses_1');

  // Verify raw street / lat-lon origin in get_ski_departure args is NEVER logged
  const depReq = attachCf(
    new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Cursor/0.45' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'get_ski_departure',
          arguments: { resort: 'breck', direction: 'wb', origin: '1234 Secret St, 39.75,-105.01' },
        },
      }),
    }),
  );
  await worker.fetch(depReq, { ANALYTICS_DB: db, INTERNAL_SECRET: 'sec-123' }, ctx);
  await ctx.flush();
  const depRow = db.inserted[1];
  assert.equal(depRow.event_name, 'agent_mcp_call');
  assert.equal(depRow.agent_family, 'cursor');
  assert.equal(depRow.props_json.includes('1234'), false);
  assert.equal(depRow.props_json.includes('Secret'), false);
  assert.equal(depRow.props_json.includes('39.75'), false);
});

test('agent family and coarse client UA classifiers cover key ecosystems cleanly', () => {
  assert.equal(classifyAgentFamily('PerplexityBot/1.0'), 'perplexity');
  assert.equal(classifyAgentFamily('curl/8.5.0'), 'curl');
  assert.equal(classifyAgentFamily('python-requests/2.32.3'), 'python');
  assert.equal(classifyAgentFamily('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'browser_direct');
  assert.equal(classifyAgentFamily('', 'claude-desktop'), 'claude');
  assert.equal(classifyAgentFamily(''), 'unknown');
  assert.deepEqual(parseCoarseClientUa('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131.0 Mobile Safari/537.36'), {
    device_type: 'mobile',
    os_name: 'Android',
    browser_name: 'Chrome',
  });
});

test('normalizeResortSlug handles spaced names cleanly and MCP error classifier separates 400 client input from 502/500 server faults', async () => {
  assert.equal(normalizeResortSlug('Winter Park'), 'wp');
  assert.equal(normalizeResortSlug('Beaver Creek'), 'bc');
  assert.equal(normalizeResortSlug('Arapahoe Basin'), 'abasin');
  assert.equal(normalizeResortSlug('A Basin'), 'abasin');
  assert.equal(normalizeResortSlug('Copper Mountain'), 'copper');
  assert.equal(normalizeResortSlug('Steamboat Springs'), 'steamboat');
  assert.equal(normalizeResortSlug('Loveland Ski Area'), 'loveland');
  assert.equal(normalizeResortSlug('Eldora Mountain'), 'eldora');
  assert.equal(normalizeResortSlug(''), null);
  assert.equal(normalizeResortSlug('🏔️'), null);

  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Unknown resort. Valid slugs: breck' }] } }), {
    httpStatus: 400,
    errorKind: 'mcp_client_error',
    errorName: 'invalid_resort',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Upstream HTTP 503 for api/v1/resorts/breck.json' }] } }), {
    httpStatus: 502,
    errorKind: 'mcp_upstream_error',
    errorName: 'upstream_http',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Unexpected boom' }] } }), {
    httpStatus: 500,
    errorKind: 'mcp_server_error',
    errorName: 'unclassified',
  });

  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const failingOrigin = async () => new Response('missing', { status: 404 });
  const worker = createEdgeHandler({ fetchImpl: failingOrigin, nowFn: () => Date.parse('2026-12-06T22:00:00Z') });

  // 1. Unknown resort from external registry scanner -> logged as 400 mcp_client_error / invalid_resort (NOT 500!)
  await worker.fetch(
    attachCf(new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'not-a-resort' } } }),
    })),
    { ANALYTICS_DB: db, INTERNAL_SECRET: 'probe-sec' },
    ctx,
  );
  // 2. Real upstream 404 on valid resort -> logged as 502 mcp_upstream_error / upstream_http
  await worker.fetch(
    attachCf(new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'Winter Park' } } }),
    })),
    { ANALYTICS_DB: db, INTERNAL_SECRET: 'probe-sec' },
    ctx,
  );
  // 3. Authenticated internal health probe -> ZERO rows logged (zero probe self-pollution)
  await worker.fetch(
    attachCf(new Request('https://drive.ski/mcp', {
      method: 'GET',
      headers: { 'X-DriveSki-Internal': 'probe-sec' },
    })),
    { ANALYTICS_DB: db, INTERNAL_SECRET: 'probe-sec' },
    ctx,
  );
  await worker.fetch(
    attachCf(new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DriveSki-Internal': 'probe-sec' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_resorts', arguments: {} } }),
    })),
    { ANALYTICS_DB: db, INTERNAL_SECRET: 'probe-sec' },
    ctx,
  );
  await ctx.flush();

  assert.equal(db.inserted.length, 2);
  assert.equal(db.inserted[0].http_status, 400);
  assert.equal(JSON.parse(db.inserted[0].props_json).error_kind, 'mcp_client_error');
  assert.equal(JSON.parse(db.inserted[0].props_json).error_name, 'invalid_resort');
  assert.equal(db.inserted[1].http_status, 502);
  assert.equal(JSON.parse(db.inserted[1].props_json).error_kind, 'mcp_upstream_error');
  assert.equal(JSON.parse(db.inserted[1].props_json).error_name, 'upstream_http');
  assert.equal(JSON.parse(db.inserted[1].props_json).resort, 'wp');
});

test('edge worker v2.1 MCP protocol header, new validation error classes, canonical paths, and compare_resorts telemetry', async () => {
  assert.equal(isCanonicalApiPath('/api/v1/live.json'), true);
  assert.equal(isCanonicalApiPath('/api/v1/compare.json'), true);

  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Unknown corridor. Valid corridors: I-70' }] } }), {
    httpStatus: 400,
    errorKind: 'mcp_client_error',
    errorName: 'invalid_corridor',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Invalid arrive_by: expected HH:MM' }] } }), {
    httpStatus: 400,
    errorKind: 'mcp_client_error',
    errorName: 'invalid_arrive_by',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Invalid pass: expected one of epic, ikon, independent.' }] } }), {
    httpStatus: 400,
    errorKind: 'mcp_client_error',
    errorName: 'invalid_pass',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Invalid detail: expected one of summary, full.' }] } }), {
    httpStatus: 400,
    errorKind: 'mcp_client_error',
    errorName: 'invalid_detail',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Invalid time_of_day: expected one of ski_day, afternoon_evening, all.' }] } }), {
    httpStatus: 400,
    errorKind: 'mcp_client_error',
    errorName: 'invalid_param',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Invalid confidence_level: expected one of typical, conservative.' }] } }), {
    httpStatus: 400,
    errorKind: 'mcp_client_error',
    errorName: 'invalid_param',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Invalid sort_by: expected one of duration, delay, confidence.' }] } }), {
    httpStatus: 400,
    errorKind: 'mcp_client_error',
    errorName: 'invalid_param',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Unable to build resort comparison from compare feed.' }] } }), {
    httpStatus: 500,
    errorKind: 'mcp_server_error',
    errorName: 'model_unavailable',
  });
  assert.deepEqual(classifyMcpError({ result: { isError: true, content: [{ text: 'Unable to interpolate Front Range feeder grid.' }] } }), {
    httpStatus: 500,
    errorKind: 'mcp_server_error',
    errorName: 'model_unavailable',
  });

  const fixtures = {
    '/api/v1/compare.json': {
      schema_version: '2.1',
      generated_at_utc: '2026-12-06T14:00:00Z',
      local_time: '2026-12-06 07:00 MST',
      pass_season: '2026-27',
      valid_dates: ['2026-12-06', '2026-12-07'],
      resorts: {
        breck: {
          slug: 'breck',
          name: 'Breckenridge',
          passes: ['epic'],
          has_evening_town: true,
          lift_open: '08:55',
          lift_close: '16:00',
          data_quality: 'high',
          caveat: '',
          routes: { g_i70_morrison: 'I-70 Floyd Hill' },
        },
      },
      days: [
        {
          date: '2026-12-06',
          day_label: 'Sun Dec 06',
          day_kind: 'weekend',
          horizon_days: 0,
          is_holiday: false,
          resorts: {
            breck: {
              wb: { g_i70_morrison: [[8, 5400, 5000, 5900, 14, 0, 84, 0]] },
            },
          },
        },
        {
          date: '2026-12-07',
          day_label: 'Mon Dec 07',
          day_kind: 'weekday',
          horizon_days: 1,
          is_holiday: false,
          resorts: {
            breck: {
              wb: { g_i70_morrison: [[7, 4800, 4500, 5200, 8, 0, 86, 0]] },
            },
          },
        },
      ],
    },
    '/api/v1/feeders.json': {
      schema_version: '2.0',
      bounds: { lat_min: 39.5, lat_max: 40.1, lon_min: -105.3, lon_max: -104.8, step_deg: 0.6, rows: 2, cols: 2 },
      gateways: [{ id: 'g_i70_morrison', short: 'I-70 Floyd Hill' }],
      places: [{ id: 'boulder', label: 'Boulder', lat: 40.015, lon: -105.2705 }],
      dur_min: [20, 22, 30, 20],
      dist_km: [24, 26, 34, 24],
    },
  };

  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const worker = createEdgeHandler({
    fetchImpl: async (u) => {
      const pathname = new URL(typeof u === 'string' ? u : u.url).pathname;
      const body = fixtures[pathname];
      return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('Not Found', { status: 404 });
    },
    nowFn: () => Date.parse('2026-12-06T14:00:00Z'),
  });

  // 1. Initialize echoes negotiated MCP-Protocol-Version
  const initResp = await worker.fetch(
    attachCf(new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Claude-Desktop/2.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    })),
    { ANALYTICS_DB: db },
    ctx,
  );
  assert.equal(initResp.status, 200);
  assert.equal(initResp.headers.get('MCP-Protocol-Version'), '2025-06-18');

  // 2. compare_resorts logs anonymized origin_hub_id, origin_zone, and target_date (resolved from "tomorrow")
  const cmpResp = await worker.fetch(
    attachCf(new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Cursor/0.50', 'MCP-Protocol-Version': '2025-06-18' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'compare_resorts', arguments: { origin: 'Boulder', date: 'tomorrow', pass: 'epic' } },
      }),
    })),
    { ANALYTICS_DB: db },
    ctx,
  );
  assert.equal(cmpResp.status, 200);
  assert.equal(cmpResp.headers.get('MCP-Protocol-Version'), '2025-06-18');

  // 3. Invalid corridor logs http_status 400 mcp_client_error / invalid_corridor (HTTP transport still 200)
  const badCorrResp = await worker.fetch(
    attachCf(new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Cursor/0.50' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_corridor_status', arguments: { corridor: 'I-99' } },
      }),
    })),
    { ANALYTICS_DB: db },
    ctx,
  );
  assert.equal(badCorrResp.status, 200);
  await ctx.flush();

  const cmpRow = db.inserted.find((r) => r.tool_name === 'compare_resorts');
  assert.ok(cmpRow);
  const cmpProps = JSON.parse(cmpRow.props_json);
  assert.equal(cmpProps.origin_hub_id, 'boulder');
  assert.equal(cmpProps.origin_zone, '9xj5');
  assert.equal(cmpProps.target_date, '2026-12-07');

  const errRow = db.inserted.find((r) => r.tool_name === 'get_corridor_status');
  assert.equal(errRow.http_status, 400);
  const errProps = JSON.parse(errRow.props_json);
  assert.equal(errProps.error_kind, 'mcp_client_error');
  assert.equal(errProps.error_name, 'invalid_corridor');
});
