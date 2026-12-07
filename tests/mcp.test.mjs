import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../mcp/worker.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeFixtureServer() {
  const fixtures = {
    '/api/v1/index.json': {
      schema_version: '2.0',
      local_time: '2026-12-05 22:15 MST',
      hubs: [{ id: 'denver', label: 'Denver' }, { id: 'boulder', label: 'Boulder' }],
      resorts: [
        { slug: 'breck', name: 'Breckenridge', data_quality: 'high', resort_type: 'destination_town' },
        { slug: 'eldora', name: 'Eldora', data_quality: 'low_unmeasured', resort_type: 'day_area' },
      ],
      corridor_status_summary: { 'I-70': { wb_status: 'SLOW', wb_coverage_pct: 96.0 } },
    },
    '/api/v1/corridor.json': {
      schema_version: '2.0',
      local_time: '2026-12-05 22:15 MST',
      corridors: {
        'I-70': { wb: { status: 'SLOW', mean_mph: 44.0, coverage_pct: 96.0 }, eb: { status: 'FLOWING', mean_mph: 58.0, coverage_pct: 92.0 } },
        'CO-119': { wb: { status: 'NO_DATA', coverage_pct: 0.0 }, eb: { status: 'NO_DATA', coverage_pct: 0.0 } },
      },
      active_alerts: [{ event: 'Winter Storm Warning', headline: 'Warning until 11 AM' }],
    },
    '/api/v1/receipts.json': {
      schema_version: '2.0',
      summary: { graded_count: 2, pending_count: 4, mae_min: 7.5, within_15m_pct: 100.0 },
      pending_calls: [],
      graded_receipts: [],
    },
    '/api/v1/feeders.json': {
      schema_version: '2.0',
      bounds: { lat_min: 39.5, lat_max: 40.1, lon_min: -105.3, lon_max: -104.8, step_deg: 0.6, rows: 2, cols: 2 },
      gateways: [
        { id: 'g_i70_morrison', short: 'I-70 Floyd Hill' },
        { id: 'g_us6_golden', short: 'US-6 Clear Creek' },
      ],
      places: [
        { id: 'boulder', label: 'Boulder', lat: 40.015, lon: -105.2705 },
        { id: 'denver', label: 'Denver', lat: 39.7392, lon: -104.9903 },
      ],
      dur_min: [20, 26, 22, 28, 32, 22, 20, 26],
      dist_km: [24, 30, 26, 32, 36, 24, 24, 30],
    },
    '/api/v1/places.json': {
      schema_version: '2.0',
      count: 3,
      p: [
        ['Arvada', 'City', '9xj4x5'],
        ['Golden', 'City', '9xj4jt'],
        ['80302', 'Boulder ZIP', '9xj5sk'],
      ],
    },
    '/api/v1/resorts/breck.json': {
      schema_version: '2.0',
      local_time: '2026-12-05 22:15 MST',
      resort: {
        slug: 'breck',
        name: 'Breckenridge',
        short: 'Breck',
        corridor_id: 'I-70',
        lift_open: '08:55',
        lift_close: '16:00',
        has_evening_town: true,
        data_provenance: { data_quality: 'high', caveat: '' },
      },
      live_corridor: { wb: { status: 'SLOW', mean_mph: 44.0 } },
      active_alerts: [{ event: 'Winter Storm Warning', headline: 'Warning until 11 AM' }],
      route_days: [
        {
          date: '2026-12-05',
          day_label: 'Sat Dec 05',
          horizon_days: 0,
          day_kind: 'weekend',
          is_holiday: false,
          wb: {
            g_i70_morrison: {
              route: 'I-70 Floyd Hill',
              dist_m: 100000,
              hours: [{ h: 6, m_s: 6000, lo_s: 5700, hi_s: 6400, d_m: 30, st: 'CONGESTED', cl: false, cf: 85, sn: 2, tc: -8, r: 'peak', past: true }],
            },
          },
          eb: {},
        },
        {
          date: '2026-12-06',
          day_label: 'Sun Dec 06',
          horizon_days: 1,
          day_kind: 'weekend',
          is_holiday: false,
          wb: {
            g_i70_morrison: {
              route: 'I-70 Floyd Hill',
              dist_m: 100000,
              hours: [
                { h: 6, m_s: 6000, lo_s: 5600, hi_s: 6600, d_m: 30, st: 'CONGESTED', cl: false, cf: 82, sn: 3, tc: -9, r: 'snow', past: false },
                { h: 7, m_s: 5400, lo_s: 5100, hi_s: 5800, d_m: 15, st: 'SLOW', cl: false, cf: 82, sn: 1, tc: -8, r: 'snow', past: false },
              ],
            },
            g_us6_golden: {
              route: 'US-6 Clear Creek',
              dist_m: 98000,
              hours: [
                { h: 6, m_s: 6060, lo_s: 5660, hi_s: 6660, d_m: 29, st: 'CONGESTED', cl: false, cf: 82, sn: 3, tc: -9, r: 'snow', past: false },
                { h: 7, m_s: 5460, lo_s: 5160, hi_s: 5860, d_m: 14, st: 'SLOW', cl: false, cf: 82, sn: 1, tc: -8, r: 'snow', past: false },
              ],
            },
          },
          eb: {},
        },
      ],
    },
  };

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const payload = fixtures[(req.url || '/').split('?')[0]];
      if (!payload) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(payload));
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('stdio MCP server handles initialize, tools/list, and all 4 tools cleanly', async () => {
  const { server, baseUrl } = await makeFixtureServer();
  try {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
      env: { ...process.env, DRIVE_SKI_BASE_URL: baseUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
    });

    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: '80302' } } });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: 'denver' } } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_corridor_status', arguments: { corridor: 'I-70' } } });
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_resorts', arguments: {} } });
    send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_accuracy_receipts', arguments: {} } });
    child.stdin.end();

    await new Promise((resolve) => child.on('close', resolve));
    const byId = Object.fromEntries(lines.map((r) => [r.id, r]));

    assert.equal(byId[1].result.serverInfo.name, 'drive-ski');
    assert.equal(byId[2].result.tools.length, 4);
    for (const tool of byId[2].result.tools) {
      assert.equal(typeof tool.annotations?.title, 'string');
      assert.ok(tool.annotations.title.length > 0);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.annotations.openWorldHint, true);
    }

    // 80302 resolves to Boulder ZIP (9xj5sk) -> picks US-6 Clear Creek with utm_source=mcp attribution
    const depZip = byId[3].result.structuredContent;
    assert.equal(depZip.origin.zone_geohash, '9xj5sk');
    assert.equal(depZip.recommended_route, 'US-6 Clear Creek');
    assert.equal(depZip.short_url, 'https://drive.ski/?to=breck&dir=wb&at=9xj5sk&utm_source=mcp');

    // "denver" (6 valid Base32 chars!) MUST resolve to Denver (9xj64f), NOT a random geohash!
    const depDenver = byId[4].result.structuredContent;
    assert.equal(depDenver.origin.zone_geohash, '9xj64f');
    assert.equal(depDenver.recommended_route, 'I-70 Floyd Hill');

    assert.deepEqual(Object.keys(byId[5].result.structuredContent.corridors), ['I-70']);
    assert.equal(byId[6].result.structuredContent.resorts.length, 2);
    assert.equal(byId[7].result.structuredContent.summary.mae_min, 7.5);
  } finally {
    server.close();
  }
});

test('Cloudflare Worker Streamable HTTP MCP endpoint handles GET, OPTIONS, POST /mcp, and 405', async () => {
  const { server, baseUrl } = await makeFixtureServer();
  try {
    const env = { DRIVE_SKI_BASE_URL: baseUrl };

    const optRes = await worker.fetch(new Request('https://mcp.drive.ski/mcp', { method: 'OPTIONS' }), env);
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), '*');

    const getRes = await worker.fetch(new Request('https://mcp.drive.ski/mcp', { method: 'GET' }), env);
    assert.equal(getRes.status, 200);
    const meta = await getRes.json();
    assert.equal(meta.transport, 'streamable-http');
    assert.equal(meta.tools.length, 4);

    const postRes = await worker.fetch(
      new Request('https://mcp.drive.ski/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: 'Golden' } },
        }),
      }),
      env,
    );
    assert.equal(postRes.status, 200);
    const rpc = await postRes.json();
    assert.equal(rpc.result.structuredContent.origin.zone_geohash, '9xj4jt');
    assert.equal(rpc.result.structuredContent.adaptive_mode, 'osrm_multi_gateway');

    const badRes = await worker.fetch(new Request('https://mcp.drive.ski/mcp', { method: 'DELETE' }), env);
    assert.equal(badRes.status, 405);
  } finally {
    server.close();
  }
});

test('Official MCP Registry server.json and .well-known/mcp-registry-auth satisfy schema invariants', () => {
  const serverJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf8'));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp', 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp', 'manifest.json'), 'utf8'));
  const authProof = fs.readFileSync(path.join(ROOT, '.well-known', 'mcp-registry-auth'), 'utf8').trim();

  assert.equal(serverJson.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(serverJson.name, 'ski.drive/drive-ski');
  assert.equal(pkgJson.mcpName, serverJson.name);
  assert.equal(serverJson.version, manifest.serverInfo.version);
  assert.ok(serverJson.title.length > 0 && serverJson.title.length <= 100);
  assert.ok(serverJson.description.length > 0 && serverJson.description.length <= 100);
  assert.equal(serverJson.websiteUrl, 'https://drive.ski');
  assert.deepEqual(serverJson.remotes, [{ type: 'streamable-http', url: 'https://drive.ski/mcp' }]);
  assert.match(authProof, /^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/=]{43,44}$/);
});
