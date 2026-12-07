import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

import { classifyNetworkClass } from '../edge/asn_classes.mjs';
import {
  AGENT_ROLES,
  MAX_PROPS_BYTES,
  classifyAgentIdentity,
  computeActorHash,
  extractIpPrefix,
  packProps,
  sanitizeNonHumanUa,
} from '../edge/agent_classifier.mjs';
import {
  EDGE_EVENT_COLUMNS,
  MAX_BEACON_BYTES,
  classifyMcpError,
} from '../edge/telemetry.mjs';
import { createEdgeHandler } from '../edge/worker.mjs';
import { MAX_MCP_BATCH, MAX_MCP_BYTES } from '../mcp/tools.mjs';
import { parseRouteUrl } from '../js/geohash.js';
import { extractSafeUtm } from '../js/analytics.js';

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
      if (shouldThrow) throw new Error('Simulated D1 throttle/outage');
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
    waitUntil(p) {
      pending.push(Promise.resolve(p));
    },
    async flush() {
      await Promise.all(pending);
    },
  };
}

function attachCf(req, cf) {
  Object.defineProperty(req, 'cf', { value: cf, configurable: true });
  return req;
}

test('parseRouteUrl preserves positional short links with ChatGPT and MCP UTM query strings', () => {
  const gpt = parseRouteUrl('?breck/wb/9xj62t&utm_source=chatgpt.com');
  assert.deepEqual(gpt, { resort: 'breck', dir: 'wb', geohash: '9xj62t', date: null });
  assert.deepEqual(extractSafeUtm('?breck/wb/9xj62t&utm_source=chatgpt.com'), { utm_source: 'chatgpt.com' });

  const dated = parseRouteUrl('?vail/eb/9xj5sk/2026-12-12&utm_source=chatgpt.com&utm_medium=referral');
  assert.deepEqual(dated, { resort: 'vail', dir: 'eb', geohash: '9xj5sk', date: '2026-12-12' });

  const mcpNamed = parseRouteUrl('?to=breck&dir=wb&at=9xj5sk&date=2026-12-13&utm_source=mcp');
  assert.deepEqual(mcpNamed, { resort: 'breck', dir: 'wb', geohash: '9xj5sk', date: '2026-12-13' });
  assert.deepEqual(extractSafeUtm('?to=breck&dir=wb&at=9xj5sk&utm_source=mcp'), { utm_source: 'mcp' });

  const mixed = parseRouteUrl('?breck/wb/9xj62t&to=abasin&utm_source=perplexity');
  assert.deepEqual(mixed, { resort: 'abasin', dir: 'wb', geohash: '9xj62t', date: null });
});

test('classifyNetworkClass separates cloud hosting ASNs from residential ISPs', () => {
  assert.equal(classifyNetworkClass(16509, 'Amazon.com, Inc.'), 'cloud_hosting');
  assert.equal(classifyNetworkClass(15169, 'Google LLC'), 'cloud_hosting');
  assert.equal(classifyNetworkClass(24940, 'Hetzner Online GmbH'), 'cloud_hosting');
  assert.equal(classifyNetworkClass(999999, 'Acme Cloud Services VPS'), 'cloud_hosting');
  assert.equal(classifyNetworkClass(7922, 'Comcast Cable Communications, LLC'), 'residential_or_isp');
  assert.equal(classifyNetworkClass(209, 'CenturyLink Communications, LLC'), 'residential_or_isp');
  assert.equal(classifyNetworkClass(null, ''), 'unknown');
});

test('computeActorHash enforces key isolation, never hashes unkeyed, and handles compressed IPv6 /48 cleanly', async () => {
  assert.equal(extractIpPrefix('198.51.100.77'), '198.51.100.0/24');
  assert.equal(extractIpPrefix('::ffff:198.51.100.77'), '198.51.100.0/24');
  assert.equal(extractIpPrefix('2001:db8:abcd:1234::5'), '2001:db8:abcd::/48');
  assert.equal(extractIpPrefix('2001:db8::1'), '2001:db8:0::/48');
  assert.equal(extractIpPrefix('2001:db8::9999'), '2001:db8:0::/48');

  const reqA = attachCf(
    new Request('https://drive.ski/mcp', { headers: { 'CF-Connecting-IP': '198.51.100.11' } }),
    { asn: 24940, asOrganization: 'Hetzner Online GmbH' },
  );
  const reqSameSubnet = attachCf(
    new Request('https://drive.ski/mcp', { headers: { 'CF-Connecting-IP': '198.51.100.99' } }),
    { asn: 24940, asOrganization: 'Hetzner Online GmbH' },
  );

  // Unkeyed -> strictly null (never fail-open unkeyed hash)
  const unkeyed = await computeActorHash(reqA, {}, 'glama-inspector');
  assert.deepEqual(unkeyed, { actor_hash: null, actor_hash_key_source: 'none' });

  // Dedicated salt
  const salted1 = await computeActorHash(reqA, { ANALYTICS_SALT: 'salt-secret-xyz' }, 'glama-inspector');
  const salted2 = await computeActorHash(reqSameSubnet, { ANALYTICS_SALT: 'salt-secret-xyz' }, 'glama-inspector');
  assert.equal(salted1.actor_hash_key_source, 'salt');
  assert.match(salted1.actor_hash, /^ag_[0-9a-f]{16}$/);
  assert.equal(salted1.actor_hash, salted2.actor_hash);

  // HKDF from INTERNAL_SECRET produces distinct domain-separated digest
  const hkdf = await computeActorHash(reqA, { INTERNAL_SECRET: 'salt-secret-xyz' }, 'glama-inspector');
  assert.equal(hkdf.actor_hash_key_source, 'hkdf');
  assert.match(hkdf.actor_hash, /^ag_[0-9a-f]{16}$/);
  assert.notEqual(hkdf.actor_hash, salted1.actor_hash);
});

test('classifyAgentIdentity splits training, search index, live user fetch, MCP connectors, security probes, and unfurlers', () => {
  assert.deepEqual(classifyAgentIdentity('Claude-User/1.0'), {
    agent_family: 'claude',
    agent_subfamily: 'claude_user',
    agent_role: 'ai_user_fetch',
  });
  assert.deepEqual(classifyAgentIdentity('Claude-SearchBot/1.0'), {
    agent_family: 'claude',
    agent_subfamily: 'claude_searchbot',
    agent_role: 'ai_search_index',
  });
  assert.deepEqual(classifyAgentIdentity('ClaudeBot/1.0; +claudebot@anthropic.com'), {
    agent_family: 'claude',
    agent_subfamily: 'claudebot',
    agent_role: 'ai_training',
  });
  assert.deepEqual(classifyAgentIdentity('ChatGPT-User/1.0'), {
    agent_family: 'chatgpt',
    agent_subfamily: 'chatgpt_user',
    agent_role: 'ai_user_fetch',
  });
  assert.deepEqual(classifyAgentIdentity('OAI-SearchBot/1.0'), {
    agent_family: 'chatgpt',
    agent_subfamily: 'oai_searchbot',
    agent_role: 'ai_search_index',
  });
  assert.deepEqual(classifyAgentIdentity('GPTBot/1.4'), {
    agent_family: 'chatgpt',
    agent_subfamily: 'gptbot',
    agent_role: 'ai_training',
  });
  assert.deepEqual(classifyAgentIdentity('Perplexity-User/1.0'), {
    agent_family: 'perplexity',
    agent_subfamily: 'perplexity_user',
    agent_role: 'ai_user_fetch',
  });
  assert.deepEqual(classifyAgentIdentity('Go-http-client/2.0', '', '__verifymcp_auth_probe_abc__'), {
    agent_family: 'verifymcp',
    agent_subfamily: 'verifymcp_probe',
    agent_role: 'security_probe',
  });
  assert.deepEqual(classifyAgentIdentity('', '', '', '/.well-known/glama.json'), {
    agent_family: 'glama',
    agent_subfamily: 'glama_scanner',
    agent_role: 'registry_mirror',
  });
  assert.deepEqual(classifyAgentIdentity('Slackbot-LinkExpanding 1.0'), {
    agent_family: 'social_unfurler',
    agent_subfamily: 'slackbot',
    agent_role: 'social_unfurler',
  });
  assert.ok(AGENT_ROLES.includes('ai_user_fetch'));
  assert.equal(sanitizeNonHumanUa('Bot/1.0 contact@example.com Bearer supersecrettoken1234'), 'Bot/1.0 [email] Bearer=[redacted]');
});

test('packProps caps oversized agent payloads cleanly at MAX_PROPS_BYTES with props_truncated=1', () => {
  const huge = {
    page_path: '/mcp',
    agent_role: 'mcp_connector',
    ua_product: 'u'.repeat(600),
    signature_agent: 's'.repeat(600),
    as_org: 'o'.repeat(600),
    referer_host: 'r'.repeat(600),
    extra_blob: 'x'.repeat(1600),
  };
  const packed = packProps(huge);
  assert.equal(packed.truncated, true);
  assert.ok(new TextEncoder().encode(packed.json).byteLength <= MAX_PROPS_BYTES);
  const parsed = JSON.parse(packed.json);
  assert.equal(parsed.props_truncated, 1);
  assert.equal(parsed.agent_role, 'mcp_connector');
});

test('human /_p beacons record ONLY coarse network_class without storing raw IP, ASN, or UA', async () => {
  const db = makeFakeD1();
  const worker = createEdgeHandler({ nowFn: () => Date.parse('2026-12-06T21:05:00Z') });
  const env = { ANALYTICS_DB: db, ANALYTICS_SALT: 'salt-1' };

  const gcpBotReq = attachCf(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: {
        Origin: 'https://drive.ski',
        'Content-Type': 'text/plain',
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/132.0',
        'CF-Connecting-IP': '34.120.1.55',
      },
      body: JSON.stringify({
        batch: [{ event: 'session_start', distinct_id: 'vis_bot_1', properties: { entry_source: 'direct' } }],
      }),
    }),
    { city: 'Council Bluffs', regionCode: 'IA', country: 'US', asn: 15169, asOrganization: 'Google LLC', colo: 'OMA' },
  );

  const resp = await worker.fetch(gcpBotReq, env);
  assert.equal(resp.status, 204);
  assert.equal(db.inserted.length, 1);
  const props = JSON.parse(db.inserted[0].props_json);
  assert.equal(props.network_class, 'cloud_hosting');
  assert.equal('asn' in props, false);
  assert.equal('as_org' in props, false);
  assert.equal('ua_product' in props, false);
  assert.equal('actor_hash' in props, false);
  assert.equal(db.inserted[0].props_json.includes('34.120'), false);

  // Human browser clicking an API JSON link from about.html must ALSO keep zero human ASN/UA/actor_hash
  const originFetch = async () => new Response('{}', { status: 200 });
  const ctx = makeFakeCtx();
  const w2 = createEdgeHandler({ fetchImpl: originFetch, nowFn: () => Date.parse('2026-12-06T21:06:00Z') });
  const docsApiReq = attachCf(
    new Request('https://drive.ski/api/v1/index.json', {
      headers: {
        Referer: 'https://drive.ski/about.html',
        'Sec-Fetch-Site': 'same-origin',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
        'CF-Connecting-IP': '73.153.44.12',
      },
    }),
    { city: 'Boulder', regionCode: 'CO', country: 'US', asn: 7922, asOrganization: 'Comcast Cable', colo: 'DEN' },
  );
  await w2.fetch(docsApiReq, env, ctx);
  await ctx.flush();
  assert.equal(db.inserted.length, 2);
  const apiRow = db.inserted[1];
  assert.equal(apiRow.visitor_id, 'agent:browser_direct');
  const apiProps = JSON.parse(apiRow.props_json);
  assert.equal(apiProps.agent_role, 'browser_direct');
  assert.equal(apiProps.network_class, 'residential_or_isp');
  assert.equal('asn' in apiProps, false);
  assert.equal('as_org' in apiProps, false);
  assert.equal('ua_product' in apiProps, false);
  assert.equal('actor_hash' in apiProps, false);
});

test('HTML routes skip human browsers, log AI user fetches, social unfurlers, markdown agents, and robots.txt', async () => {
  const originFetch = async () => new Response('<html>ok</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const worker = createEdgeHandler({ fetchImpl: originFetch, nowFn: () => Date.parse('2026-12-06T21:10:00Z') });
  const env = { ANALYTICS_DB: db, ANALYTICS_SALT: 'salt-2' };

  // 1. Human browser GET / -> NOT logged at edge (zero D1 writes)
  const humanHtml = attachCf(
    new Request('https://drive.ski/?breck/wb/9xj5sk', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' },
    }),
    { city: 'Boulder', regionCode: 'CO', country: 'US', asn: 7922, asOrganization: 'Comcast' },
  );
  const hRes = await worker.fetch(humanHtml, env, ctx);
  assert.equal(hRes.status, 200);

  // 2. Live ChatGPT-User fetching / with RFC 9421 Signature-Agent -> logged as agent_page_fetch
  const gptHtml = attachCf(
    new Request('https://drive.ski/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 AppleWebKit/537.36 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)',
        'Signature-Agent': '"https://chatgpt.com"',
        Signature: 'sig1=:abc:',
        'Signature-Input': 'sig1=("@authority")',
        'CF-Connecting-IP': '23.98.142.10',
      },
    }),
    { city: 'Des Moines', regionCode: 'IA', country: 'US', asn: 8075, asOrganization: 'Microsoft Corporation', colo: 'MSP' },
  );
  await worker.fetch(gptHtml, env, ctx);

  // 3. Dark-social Slackbot unfurling / -> logged as social_unfurl
  const slackUnfurl = attachCf(
    new Request('https://drive.ski/?breck/wb/9xj5sk', {
      headers: { 'User-Agent': 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'CF-Connecting-IP': '54.236.1.10' },
    }),
    { city: 'Ashburn', regionCode: 'VA', country: 'US', asn: 16509, asOrganization: 'Amazon.com, Inc.' },
  );
  await worker.fetch(slackUnfurl, env, ctx);

  // 4. Markdown agent hitting /agents.html with Accept: text/markdown -> logged as agent_page_fetch
  const mdAgent = attachCf(
    new Request('https://drive.ski/agents.html', {
      headers: { 'User-Agent': 'Mozilla/5.0 CustomAgent', Accept: 'text/markdown', 'CF-Connecting-IP': '104.21.1.5' },
    }),
    { city: 'San Jose', regionCode: 'CA', country: 'US', asn: 13335, asOrganization: 'Cloudflare, Inc.' },
  );
  await worker.fetch(mdAgent, env, ctx);

  // 5. robots.txt hit by OAI-SearchBot -> logged as agent_api_fetch
  const robotsReq = attachCf(
    new Request('https://drive.ski/robots.txt', {
      headers: { 'User-Agent': 'OAI-SearchBot/1.0', 'CF-Connecting-IP': '23.98.142.20' },
    }),
    { city: 'Des Moines', regionCode: 'IA', country: 'US', asn: 8075, asOrganization: 'Microsoft Corporation' },
  );
  await worker.fetch(robotsReq, env, ctx);

  await ctx.flush();
  assert.equal(db.inserted.length, 4);
  const gptRow = db.inserted.find((r) => r.agent_family === 'chatgpt' && r.endpoint === '/');
  assert.ok(gptRow);
  assert.equal(gptRow.event_name, 'agent_page_fetch');
  const p0 = JSON.parse(gptRow.props_json);
  assert.equal(p0.agent_subfamily, 'chatgpt_user');
  assert.equal(p0.agent_role, 'ai_user_fetch');
  assert.equal(p0.has_web_bot_auth, true);
  assert.equal(p0.signature_agent, 'chatgpt.com');
  assert.equal(p0.asn, 8075);
  assert.match(p0.actor_hash, /^ag_[0-9a-f]{16}$/);

  const slackRow = db.inserted.find((r) => r.event_name === 'social_unfurl');
  assert.ok(slackRow);
  assert.equal(JSON.parse(slackRow.props_json).agent_subfamily, 'slackbot');

  const mdRow = db.inserted.find((r) => r.endpoint === '/agents.html');
  assert.ok(mdRow);
  assert.equal(mdRow.event_name, 'agent_page_fetch');
  assert.equal(JSON.parse(mdRow.props_json).accept_kind, 'markdown');

  const robotsRow = db.inserted.find((r) => r.endpoint === '/robots.txt');
  assert.ok(robotsRow);
  assert.equal(robotsRow.event_name, 'agent_api_fetch');
  assert.equal(JSON.parse(robotsRow.props_json).agent_role, 'ai_search_index');
});

test('MCP batch preserves clientInfo, logs notifications/resources, and matches replies strictly by JSON-RPC id', async () => {
  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const fixtures = {
    '/api/v1/index.json': { local_time: '2026-12-06 14:00 MST', resorts: [{ slug: 'breck' }], hubs: [], corridor_status_summary: {} },
  };
  const worker = createEdgeHandler({
    fetchImpl: async (input) => {
      const u = new URL(input instanceof Request ? input.url : input);
      return new Response(JSON.stringify(fixtures[u.pathname] || {}), { status: 200 });
    },
    nowFn: () => Date.parse('2026-12-06T21:15:00Z'),
  });

  const batchReq = attachCf(
    new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'mcp-inspector/0.14',
        Referer: 'https://glama.ai/mcp/servers/drive-ski',
        'CF-Connecting-IP': '138.201.10.5',
      },
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', clientInfo: { name: 'glama-inspector', version: '2.4.1' } },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 11, method: 'resources/list' },
        { jsonrpc: '2.0', id: 12, method: 'server/discover' },
        { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'list_resorts', arguments: {} } },
      ]),
    }),
    { city: 'Falkenstein', regionCode: 'SN', country: 'DE', asn: 24940, asOrganization: 'Hetzner Online GmbH', colo: 'FRA' },
  );

  const res = await worker.fetch(batchReq, { ANALYTICS_DB: db, INTERNAL_SECRET: 'sec-hkdf' }, ctx);
  await ctx.flush();
  assert.equal(res.status, 200);
  assert.equal(db.inserted.length, 5);

  const initProps = JSON.parse(db.inserted[0].props_json);
  assert.equal(db.inserted[0].agent_family, 'glama');
  assert.equal(initProps.mcp_client_name, 'glama-inspector');
  assert.equal(initProps.mcp_client_version, '2.4.1');
  assert.equal(initProps.mcp_protocol_version, '2025-11-25');
  assert.equal(initProps.referer_host, 'glama.ai');
  assert.equal(initProps.asn, 24940);
  assert.equal(initProps.actor_hash_key_source, 'hkdf');
  assert.equal(db.inserted[0].visitor_id, initProps.actor_hash);
  // Every step in the same client's MCP session shares the exact same actor_hash
  assert.equal(JSON.parse(db.inserted[1].props_json).actor_hash, initProps.actor_hash);
  assert.equal(JSON.parse(db.inserted[2].props_json).actor_hash, initProps.actor_hash);
  assert.equal(JSON.parse(db.inserted[3].props_json).actor_hash, initProps.actor_hash);
  assert.equal(JSON.parse(db.inserted[4].props_json).actor_hash, initProps.actor_hash);

  // Notification logged cleanly
  assert.equal(db.inserted[1].tool_name, 'mcp_notifications_initialized');
  // resources/list now returns clean 200 empty list (no spurious 400 from MCP inspectors)
  assert.equal(db.inserted[2].tool_name, 'mcp_resources_list');
  assert.equal(db.inserted[2].http_status, 200);
  // Genuine unknown method server/discover gets 400 method_not_found matched by id=12 (NOT shifted by notification!)
  assert.equal(db.inserted[3].tool_name, 'mcp_server_discover');
  assert.equal(db.inserted[3].http_status, 400);
  assert.equal(JSON.parse(db.inserted[3].props_json).error_name, 'method_not_found');
  // list_resorts gets 200 matched by id=13
  assert.equal(db.inserted[4].event_name, 'agent_mcp_call');
  assert.equal(db.inserted[4].tool_name, 'list_resorts');
  assert.equal(db.inserted[4].http_status, 200);
});

test('blog routes skip human browsers, log AI fetchers, LinkedIn unfurlers, RSS, and enforce HTML editorial hygiene', async () => {
  const originFetch = async () => new Response('<html>blog</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const worker = createEdgeHandler({ fetchImpl: originFetch, nowFn: () => Date.parse('2026-12-07T02:50:00Z') });
  const env = { ANALYTICS_DB: db, ANALYTICS_SALT: 'salt-blog' };

  // Human Chrome on /blog/launch-day-zero.html -> NOT logged at edge
  await worker.fetch(
    attachCf(
      new Request('https://drive.ski/blog/launch-day-zero.html?utm_source=linkedin', {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0 Safari/537.36' },
      }),
      { city: 'Denver', regionCode: 'CO', country: 'US', asn: 7922, asOrganization: 'Comcast' },
    ),
    env,
    ctx,
  );
  // LinkedInBot unfurling post -> logged as social_unfurl
  await worker.fetch(
    attachCf(
      new Request('https://drive.ski/blog/launch-day-zero.html', {
        headers: { 'User-Agent': 'LinkedInBot/1.0 (compatible; Mozilla/5.0)', 'CF-Connecting-IP': '108.174.10.20' },
      }),
      { city: 'Sunnyvale', regionCode: 'CA', country: 'US', asn: 14413, asOrganization: 'LinkedIn Corporation' },
    ),
    env,
    ctx,
  );
  // Perplexity-User reading blog post -> logged as agent_page_fetch
  await worker.fetch(
    attachCf(
      new Request('https://drive.ski/blog/agent-first-synthesized-data.html', {
        headers: { 'User-Agent': 'Perplexity-User/1.0', 'CF-Connecting-IP': '54.236.10.10' },
      }),
      { city: 'Ashburn', regionCode: 'VA', country: 'US', asn: 16509, asOrganization: 'Amazon.com, Inc.' },
    ),
    env,
    ctx,
  );
  // RSS feed fetch -> logged as agent_api_fetch
  await worker.fetch(
    attachCf(
      new Request('https://drive.ski/blog/rss.xml', {
        headers: { 'User-Agent': 'Feedly/1.0', 'CF-Connecting-IP': '52.10.10.10' },
      }),
      { city: 'Ashburn', regionCode: 'VA', country: 'US', asn: 16509, asOrganization: 'Amazon.com, Inc.' },
    ),
    env,
    ctx,
  );
  await ctx.flush();

  assert.equal(db.inserted.length, 3);
  const liRow = db.inserted.find((r) => r.event_name === 'social_unfurl');
  assert.ok(liRow);
  assert.equal(liRow.endpoint, '/blog/launch-day-zero.html');
  assert.equal(JSON.parse(liRow.props_json).agent_subfamily, 'linkedinbot');

  const pxRow = db.inserted.find((r) => r.event_name === 'agent_page_fetch');
  assert.ok(pxRow);
  assert.equal(pxRow.agent_family, 'perplexity');

  const rssRow = db.inserted.find((r) => r.endpoint === '/blog/rss.xml');
  assert.ok(rssRow);
  assert.equal(rssRow.event_name, 'agent_api_fetch');

  // Editorial hygiene: whenever blog/ is published, verify zero em-dashes, text-scale meta, and page_viewed beacon
  const blogDir = path.join(ROOT, 'blog');
  if (fs.existsSync(blogDir)) {
    const htmlFiles = fs.readdirSync(blogDir).filter((name) => name.endsWith('.html'));
    for (const name of htmlFiles) {
      const rel = path.join('blog', name);
      const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.equal(html.includes('\u2014'), false, `${rel} contains em-dash`);
      assert.equal(html.includes('&mdash;'), false, `${rel} contains &mdash;`);
      assert.ok(html.includes('<meta name="text-scale" content="scale" />'), `${rel} missing text-scale meta`);
      assert.ok(html.includes("analytics.track('page_viewed'"), `${rel} missing first-party page_viewed beacon`);
    }
    const rssPath = path.join(blogDir, 'rss.xml');
    if (fs.existsSync(rssPath)) {
      const rssXml = fs.readFileSync(rssPath, 'utf8');
      assert.ok(rssXml.includes('<rss version="2.0"'));
    }
  }
});

test('MCP edge worker never emits 500s on live scanner probes, missing args, prompts/resources, or unknown methods', async () => {
  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const worker = createEdgeHandler({
    fetchImpl: async () => new Response(JSON.stringify({ local_time: '2026-12-07 00:00 MST', resorts: [], hubs: [], corridor_status_summary: {} }), { status: 200 }),
    nowFn: () => Date.parse('2026-12-07T03:15:00Z'),
  });
  const env = { ANALYTICS_DB: db, ANALYTICS_SALT: 'salt-mcp' };

  const postMcp = (payload, ua = 'TestScanner/1.0') =>
    worker.fetch(
      attachCf(
        new Request('https://drive.ski/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': ua, 'CF-Connecting-IP': '198.51.100.20' },
          body: JSON.stringify(payload),
        }),
        { city: 'Ashburn', regionCode: 'VA', country: 'US', asn: 16509, asOrganization: 'Amazon.com, Inc.', colo: 'IAD' },
      ),
      env,
      ctx,
    );

  // 1. Reproduce live Ashburn scanner: get_ski_departure with empty {} args -> 200 JSON-RPC isError, D1 logs 400 invalid_resort (zero 500!)
  const rEmpty = await postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_ski_departure', arguments: {} } });
  assert.equal(rEmpty.status, 200);
  assert.equal((await rEmpty.json()).result.isError, true);

  // 2. Reproduce live VerifyMCP auth probe -> 200 JSON-RPC -32602, D1 logs 400 unknown_tool (zero 500!)
  const rVerify = await postMcp(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: '__verifymcp_auth_probe_b68a0b1283cb6aa1__', arguments: {} } },
    'Go-http-client/2.0',
  );
  assert.equal(rVerify.status, 200);
  assert.equal((await rVerify.json()).error.code, -32602);

  // 3. Reproduce RoninForgeObservatory prompts/list & resources/list -> 200 empty arrays, zero 400s
  const rPrompts = await postMcp({ jsonrpc: '2.0', id: 3, method: 'prompts/list' }, 'RoninForgeObservatory/1.0');
  assert.equal(rPrompts.status, 200);
  assert.deepEqual((await rPrompts.json()).result, { prompts: [] });

  const rResources = await postMcp({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, 'RoninForgeObservatory/1.0');
  assert.equal(rResources.status, 200);
  assert.deepEqual((await rResources.json()).result, { resources: [] });

  // 4. Reproduce Boternity unknown method -> 200 JSON-RPC -32601, D1 logs 400 method_not_found
  const rUnknown = await postMcp({ jsonrpc: '2.0', id: 5, method: 'boternity/index-unknown-method' }, 'BOTERNITY-MCP-Index/1.0');
  assert.equal(rUnknown.status, 200);
  assert.equal((await rUnknown.json()).error.code, -32601);

  await ctx.flush();
  assert.equal(db.inserted.length, 5);
  assert.equal(db.inserted[0].http_status, 400);
  assert.equal(JSON.parse(db.inserted[0].props_json).error_name, 'invalid_resort');

  assert.equal(db.inserted[1].agent_family, 'verifymcp');
  assert.equal(db.inserted[1].http_status, 400);
  assert.equal(JSON.parse(db.inserted[1].props_json).error_name, 'unknown_tool');

  assert.equal(db.inserted[2].http_status, 200);
  assert.equal(db.inserted[3].http_status, 200);

  assert.equal(db.inserted[4].http_status, 400);
  assert.equal(JSON.parse(db.inserted[4].props_json).error_name, 'method_not_found');

  // Verify upstream timeout & fetch error classification
  assert.deepEqual(
    classifyMcpError({ result: { isError: true, content: [{ text: 'Upstream timeout for api/v1/resorts/breck.json' }] } }),
    { httpStatus: 504, errorKind: 'mcp_upstream_error', errorName: 'upstream_timeout' },
  );
  assert.deepEqual(
    classifyMcpError({ result: { isError: true, content: [{ text: 'Upstream invalid JSON for api/v1/index.json' }] } }),
    { httpStatus: 502, errorKind: 'mcp_upstream_error', errorName: 'upstream_fetch' },
  );
});

test('viral-spike edge resilience: fail-open /_p 204, streaming byte caps, MCP batch/cache limits, PoP caching, security headers, and 404 scanner shedding', async () => {
  let nowMs = Date.parse('2026-12-07T03:20:00Z');
  const originCalls = [];
  const originFetch = async (input, init = {}) => {
    const reqUrl = input instanceof Request ? input.url : String(input);
    originCalls.push({ url: reqUrl, cf: init?.cf || null });
    const p = new URL(reqUrl).pathname;
    if (p === '/api/env' || p === '/api/v1/credentials' || p === '/api/v1/resorts/breck.json') {
      if (p === '/api/v1/resorts/breck.json') {
        return new Response('missing', { status: 404 });
      }
      return new Response('not found', { status: 404 });
    }
    if (p === '/api/v1/index.json') {
      return new Response(JSON.stringify({ local_time: '2026-12-07 00:00 MST', resorts: [{ slug: 'breck' }], hubs: [], corridor_status_summary: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('<html><body>drive.ski</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  };

  const worker = createEdgeHandler({ fetchImpl: originFetch, nowFn: () => nowMs, mcpCacheTtlMs: 30_000 });

  // 1. /_p fails open with HTTP 204 under D1 outage (both with ctx.waitUntil and without ctx)
  const brokenDb = makeFakeD1({ shouldThrow: true });
  const ctxBroken = makeFakeCtx();
  const makeBeaconReq = (body, extraHeaders = {}) =>
    attachCf(
      new Request('https://drive.ski/_p', {
        method: 'POST',
        headers: { Origin: 'https://drive.ski', 'Content-Type': 'text/plain', ...extraHeaders },
        body,
      }),
      { city: 'Denver', regionCode: 'CO', country: 'US', asn: 7922, asOrganization: 'Comcast' },
    );
  const validBeaconBody = JSON.stringify({
    batch: [{ event: 'session_start', distinct_id: 'vis_viral_1', properties: {} }],
  });
  const resWithCtx = await worker.fetch(makeBeaconReq(validBeaconBody), { ANALYTICS_DB: brokenDb }, ctxBroken);
  await ctxBroken.flush();
  assert.equal(resWithCtx.status, 204);
  assert.equal(resWithCtx.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(resWithCtx.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');

  const resNoCtx = await worker.fetch(makeBeaconReq(validBeaconBody), { ANALYTICS_DB: brokenDb });
  assert.equal(resNoCtx.status, 204);

  // 2. /_p kill-switch (LOG_BEACONS=0) and viral sampling (BEACON_SAMPLE_RATE=0) accept 204 with zero D1 writes
  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const resKilled = await worker.fetch(makeBeaconReq(validBeaconBody), { ANALYTICS_DB: db, LOG_BEACONS: '0' }, ctx);
  const resSampled = await worker.fetch(makeBeaconReq(validBeaconBody), { ANALYTICS_DB: db, BEACON_SAMPLE_RATE: '0' }, ctx);
  await ctx.flush();
  assert.equal(resKilled.status, 204);
  assert.equal(resSampled.status, 204);
  assert.equal(db.inserted.length, 0);

  // 3. /_p enforces streaming byte limit without Content-Length, blocks __proto__, caps prop keys, and clamps forged timestamps
  const overBeaconStream = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(8 * 1024).fill(120);
      for (let i = 0; i < Math.ceil((MAX_BEACON_BYTES + 1024) / chunk.byteLength); i += 1) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  const overBeacon = await worker.fetch(
    new Request('https://drive.ski/_p', {
      method: 'POST',
      headers: { Origin: 'https://drive.ski', 'Content-Type': 'text/plain' },
      body: overBeaconStream,
      duplex: 'half',
    }),
    { ANALYTICS_DB: db },
    ctx,
  );
  assert.equal(overBeacon.status, 413);

  const manyProps = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, i]));
  const forgedBody = `{"batch":[{"event":"trip_viewed","distinct_id":"vis_clamp","timestamp":"1970-01-01T00:00:00Z","properties":{"__proto__":"bad","constructor":"bad","prototype":"bad",${JSON.stringify(manyProps).slice(1)}}]}`;
  const clampRes = await worker.fetch(makeBeaconReq(forgedBody), { ANALYTICS_DB: db }, ctx);
  await ctx.flush();
  assert.equal(clampRes.status, 204);
  assert.equal(db.inserted.length, 1);
  assert.equal(db.inserted[0].occurred_at_utc, new Date(nowMs).toISOString());
  const clampedProps = JSON.parse(db.inserted[0].props_json);
  assert.equal(Object.hasOwn(clampedProps, '__proto__'), false);
  assert.equal(Object.hasOwn(clampedProps, 'constructor'), false);
  assert.equal(Object.hasOwn(clampedProps, 'prototype'), false);
  assert.ok(Object.keys(clampedProps).length <= 49);

  // 4. /mcp caps batch size, rejects empty batch & oversize streaming body, and caches GET JSON subrequests within TTL
  const emptyBatch = await worker.fetch(
    new Request('https://drive.ski/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]' }),
    { ANALYTICS_DB: db },
    ctx,
  );
  assert.equal(emptyBatch.status, 400);
  assert.equal((await emptyBatch.json()).error.code, -32600);

  const overBatch = await worker.fetch(
    new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Array.from({ length: MAX_MCP_BATCH + 1 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }))),
    }),
    { ANALYTICS_DB: db },
    ctx,
  );
  assert.equal(overBatch.status, 400);
  assert.equal((await overBatch.json()).error.code, -32600);

  const overMcpStream = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(16 * 1024).fill(97);
      for (let i = 0; i < Math.ceil((MAX_MCP_BYTES + 1024) / chunk.byteLength); i += 1) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  const overMcp = await worker.fetch(
    new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: overMcpStream,
      duplex: 'half',
    }),
    { ANALYTICS_DB: db },
    ctx,
  );
  assert.equal(overMcp.status, 413);

  const listCall = () =>
    worker.fetch(
      new Request('https://drive.ski/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DriveSki-Internal': 'sec-cache' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_resorts', arguments: {} } }),
      }),
      { ANALYTICS_DB: db, INTERNAL_SECRET: 'sec-cache' },
      ctx,
    );
  await listCall();
  await listCall();
  const indexHitsBeforeExpiry = originCalls.filter((c) => c.url.endsWith('/api/v1/index.json')).length;
  assert.equal(indexHitsBeforeExpiry, 1);
  nowMs += 35_000;
  await listCall();
  const indexHitsAfterExpiry = originCalls.filter((c) => c.url.endsWith('/api/v1/index.json')).length;
  assert.equal(indexHitsAfterExpiry, 2);

  // 5. Passthrough strips viral query strings for PoP edge cache consolidation, adds security headers, and sheds non-canonical /api/* 404 scanner floods
  const htmlRes = await worker.fetch(
    attachCf(
      new Request('https://drive.ski/?breck/wb/9xj5sk&utm_source=hn&fbclid=xyz', {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0 Safari/537.36' },
      }),
      { city: 'Boulder', regionCode: 'CO', country: 'US', asn: 7922, asOrganization: 'Comcast' },
    ),
    { ANALYTICS_DB: db },
    ctx,
  );
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');
  assert.equal(htmlRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(htmlRes.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
  assert.equal(htmlRes.headers.get('Permissions-Policy'), 'geolocation=(self), camera=(), microphone=()');
  assert.equal(htmlRes.headers.get('X-Frame-Options'), 'DENY');
  assert.match(htmlRes.headers.get('Content-Security-Policy') || '', /frame-ancestors 'none'/);
  const htmlOriginCall = originCalls[originCalls.length - 1];
  assert.equal(htmlOriginCall.url, 'https://drive.ski/');
  assert.equal(htmlOriginCall.cf?.cacheEverything, true);
  assert.equal(htmlOriginCall.cf?.cacheTtlByStatus?.['200-299'], 60);

  // Non-canonical 404 probes (/api/env, /api/v1/credentials) MUST NOT write D1; canonical 404 (/api/v1/resorts/breck.json) MUST log!
  const beforeScanRows = db.inserted.length;
  await worker.fetch(new Request('https://drive.ski/api/env', { headers: { 'User-Agent': 'Scanner/1.0' } }), { ANALYTICS_DB: db }, ctx);
  await worker.fetch(new Request('https://drive.ski/api/v1/credentials', { headers: { 'User-Agent': 'Scanner/1.0' } }), { ANALYTICS_DB: db }, ctx);
  await worker.fetch(new Request('https://drive.ski/api/v1/resorts/breck.json', { headers: { 'User-Agent': 'Claude-User/1.0' } }), { ANALYTICS_DB: db }, ctx);
  await ctx.flush();
  assert.equal(db.inserted.length, beforeScanRows + 1);
  assert.equal(db.inserted[db.inserted.length - 1].endpoint, '/api/v1/resorts/breck.json');
  assert.equal(db.inserted[db.inserted.length - 1].http_status, 404);

  // 6. Origin network failure returns graceful 502 with security headers (never unhandled Worker crash)
  const failingWorker = createEdgeHandler({
    fetchImpl: async () => {
      throw new Error('origin down');
    },
  });
  const r502 = await failingWorker.fetch(new Request('https://drive.ski/api/v1/index.json'), {});
  assert.equal(r502.status, 502);
  assert.equal(r502.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('POST /_p suppresses D1 writes for authenticated X-DriveSki-Internal monitors while logging unauthenticated beacons', async () => {
  const db = makeFakeD1();
  const ctx = makeFakeCtx();
  const worker = createEdgeHandler({ fetchImpl: async () => new Response('ok'), nowFn: () => Date.parse('2026-12-07T14:50:00Z') });
  const env = { ANALYTICS_DB: db, INTERNAL_SECRET: 'internal-monitor-sec' };
  const body = JSON.stringify({
    batch: [{ event: 'session_start', distinct_id: 'vis_monitor1234', properties: { entry_source: 'direct' } }],
  });

  // Authenticated monitor request -> 204, 0 D1 inserts
  const resAuth = await worker.fetch(
    attachCf(
      new Request('https://drive.ski/_p', {
        method: 'POST',
        headers: {
          Origin: 'https://drive.ski',
          'Content-Type': 'application/json',
          'X-DriveSki-Internal': 'internal-monitor-sec',
        },
        body,
      }),
      { city: 'Boulder', regionCode: 'CO', country: 'US', asn: 7922, asOrganization: 'Comcast' },
    ),
    env,
    ctx,
  );
  assert.equal(resAuth.status, 204);
  await ctx.flush();
  assert.equal(db.inserted.length, 0);

  // Wrong/spoofed secret -> still logs normally
  const resSpoof = await worker.fetch(
    attachCf(
      new Request('https://drive.ski/_p', {
        method: 'POST',
        headers: {
          Origin: 'https://drive.ski',
          'Content-Type': 'application/json',
          'X-DriveSki-Internal': 'wrong-secret',
        },
        body,
      }),
      { city: 'Denver', regionCode: 'CO', country: 'US', asn: 7922, asOrganization: 'Comcast' },
    ),
    env,
    ctx,
  );
  assert.equal(resSpoof.status, 204);
  await ctx.flush();
  assert.equal(db.inserted.length, 1);
});
