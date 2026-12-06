/**
 * drive.ski - First-Party Edge Analytics Sanitizer, Agent Classifier & D1 Writer
 *
 * Pure zero-dependency telemetry core shared by edge/worker.mjs and hermetic
 * Node unit tests. Enforces zero-raw-IP, zero-cookie, zero-6-char-geohash,
 * strict event allowlists, and fail-open D1 persistence.
 */

import { decodeGeohash, isValidGeohash, normalizeDirection, normalizeResortSlug } from '../js/geohash.js';
import { CANONICAL_HUBS } from '../js/view_model.js';

export const MAX_BEACON_BYTES = 32 * 1024;
export const MAX_BEACON_BATCH = 30;
export const MAX_PROPS_BYTES = 2048;

export const ALLOWED_BEACON_ORIGINS = new Set([
  'https://drive.ski',
  'https://www.drive.ski',
]);

export const ALLOWED_HUMAN_EVENTS = new Set([
  'session_start',
  'trip_viewed',
  'resort_switched',
  'direction_toggled',
  'date_changed',
  'curve_scrubbed',
  'origin_selected',
  'origin_search_miss',
  'why_opened',
  'why_hour_jumped',
  'receipts_opened',
  'link_shared',
  'outbound_clicked',
  'pwa_installed',
  'client_error',
  'page_viewed',
]);

const FORBIDDEN_PROP_KEYS = new Set([
  '$ip',
  'ip',
  '$current_url',
  '$initial_current_url',
  '$referrer',
  '$initial_referrer',
  '$set_once',
  'user_agent',
  'raw_ua',
]);

const AGENT_UA_PATTERNS = [
  ['claude', /claude|anthropic/i],
  ['chatgpt', /chatgpt-user|oai-searchbot|gptbot|openai/i],
  ['perplexity', /perplexity/i],
  ['gemini', /google-extended|gemini|googleother/i],
  ['cursor', /\bcursor\b/i],
  ['copilot', /copilot|githubcopilot/i],
  ['apple_ai', /applebot-extended/i],
  ['meta_ai', /meta-external/i],
  ['mcp_client', /driveskimcp|\bmcp\b|modelcontextprotocol/i],
  ['curl', /\bcurl\//i],
  ['python', /python-requests|python-urllib|httpx|aiohttp|urllib/i],
  ['node_js', /\bnode\b|undici|axios|node-fetch/i],
  ['go_http', /go-http-client/i],
  ['search_bot', /googlebot|bingbot|duckduckbot|yandexbot|baiduspider|ahrefsbot|semrushbot|applebot/i],
  ['social_unfurler', /slackbot|discordbot|twitterbot|whatsapp|facebookexternalhit|telegrambot|linkedinbot|imessagelinkpreview/i],
  ['bot_other', /bot|crawl|spider|slurp|scraper|headless|lighthouse|playwright|puppeteer|wget\//i],
];

const RESORT_PATH_RE = /^\/api\/v1\/resorts\/([a-z0-9_-]+)\.json$/i;
const GEOHASH_RE = /^[0-9b-hjkmnp-z]+$/i;
const CORRIDOR_TZ = 'America/Denver';

export const EDGE_EVENT_COLUMNS = [
  'event_uuid',
  'event_name',
  'visitor_id',
  'session_id',
  'occurred_at_utc',
  'geo_city',
  'geo_region',
  'geo_country',
  'device_type',
  'os_name',
  'browser_name',
  'agent_family',
  'endpoint',
  'tool_name',
  'http_status',
  'is_first_party_pwa',
  'props_json',
];

export const EDGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS edge_events (
  seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_uuid TEXT NOT NULL UNIQUE,
  event_name TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  session_id TEXT,
  occurred_at_utc TEXT NOT NULL,
  geo_city TEXT,
  geo_region TEXT,
  geo_country TEXT,
  device_type TEXT,
  os_name TEXT,
  browser_name TEXT,
  agent_family TEXT,
  endpoint TEXT,
  tool_name TEXT,
  http_status INTEGER,
  is_first_party_pwa INTEGER,
  props_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_edge_events_ts ON edge_events (occurred_at_utc);
CREATE INDEX IF NOT EXISTS idx_edge_events_name ON edge_events (event_name, occurred_at_utc);
`;

function clipStr(val, maxLen = 64) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  return s.length <= maxLen ? s : s.slice(0, maxLen);
}

function makeUuid(prefix = 'ed') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
  }
  const r = Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now().toString(36)}_${r}`;
}

export function normalizeUtcIso(raw, fallbackMs = Date.now()) {
  if (raw && typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export function getMountainClock(nowMs = Date.now()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: CORRIDOR_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date(nowMs))) parts[p.type] = p.value;
  const dowMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  return {
    used_date_mt: `${parts.year}-${parts.month}-${parts.day}`,
    used_dow_mt: dowMap[parts.weekday] ?? 0,
    used_hour_mt: Number(parts.hour) % 24,
  };
}

export function toCoarseZone(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean.length < 4 || !GEOHASH_RE.test(clean)) return null;
  return clean.slice(0, 4);
}

export function sanitizePath(rawPath) {
  const clean = String(rawPath || '/').split(/[?#]/, 1)[0].trim();
  if (!clean) return '/';
  const normalized = clean.startsWith('/') ? clean : `/${clean}`;
  return normalized.length <= 96 ? normalized : '/';
}

export function extractResortFromPath(pathname) {
  const m = sanitizePath(pathname).match(RESORT_PATH_RE);
  if (!m) return null;
  return normalizeResortSlug(m[1]) || clipStr(m[1].toLowerCase(), 24);
}

export function extractEdgeGeo(request) {
  const cf = request?.cf || {};
  return {
    geo_city: clipStr(cf.city, 64),
    geo_region: clipStr(cf.regionCode || cf.region, 32),
    geo_country: clipStr(cf.country, 8),
  };
}

export function parseCoarseClientUa(ua = '') {
  const s = String(ua || '');
  if (!s) return { device_type: 'unknown', os_name: 'unknown', browser_name: 'unknown' };

  let deviceType = 'desktop';
  if (/ipad|tablet|playbook|silk/i.test(s) || (/android/i.test(s) && !/mobile/i.test(s))) {
    deviceType = 'tablet';
  } else if (/iphone|ipod|android.*mobile|mobile/i.test(s)) {
    deviceType = 'mobile';
  }

  let osName = 'Other';
  if (/iphone|ipad|ipod|cpu os|iphone os/i.test(s)) osName = 'iOS';
  else if (/android/i.test(s)) osName = 'Android';
  else if (/mac os x|macintosh/i.test(s)) osName = 'macOS';
  else if (/windows/i.test(s)) osName = 'Windows';
  else if (/linux/i.test(s)) osName = 'Linux';

  let browserName = 'Other';
  if (/edg\//i.test(s)) browserName = 'Edge';
  else if (/firefox|fxios/i.test(s)) browserName = 'Firefox';
  else if (/chrome|crios/i.test(s)) browserName = 'Chrome';
  else if (/safari/i.test(s)) browserName = 'Safari';

  return { device_type: deviceType, os_name: osName, browser_name: browserName };
}

export function classifyAgentFamily(userAgent = '', mcpClientName = '') {
  const combined = `${mcpClientName || ''} ${userAgent || ''}`.trim();
  if (!combined) return 'unknown';
  for (const [family, re] of AGENT_UA_PATTERNS) {
    if (re.test(combined)) return family;
  }
  if (/mozilla\/5\.0/i.test(combined)) return 'browser_direct';
  return 'unknown';
}

export function validateBeaconOrigin(request) {
  const origin = String(request.headers.get('Origin') || '').trim();
  if (origin) {
    if (ALLOWED_BEACON_ORIGINS.has(origin)) {
      return { ok: true, allowedOrigin: origin };
    }
    return { ok: false, allowedOrigin: null };
  }
  const secFetchSite = String(request.headers.get('Sec-Fetch-Site') || '').toLowerCase();
  const referer = String(request.headers.get('Referer') || '').trim();
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (ALLOWED_BEACON_ORIGINS.has(refOrigin)) {
        return { ok: true, allowedOrigin: refOrigin };
      }
      return { ok: false, allowedOrigin: null };
    } catch {
      return { ok: false, allowedOrigin: null };
    }
  }
  if (secFetchSite === 'same-origin') {
    return { ok: true, allowedOrigin: 'https://drive.ski' };
  }
  return { ok: false, allowedOrigin: null };
}

function sanitizeEventProps(rawProps) {
  const out = {};
  if (!rawProps || typeof rawProps !== 'object' || Array.isArray(rawProps)) return out;
  for (const [key, val] of Object.entries(rawProps)) {
    if (val === undefined || val === null) continue;
    if (FORBIDDEN_PROP_KEYS.has(key) || key.length > 48) continue;
    if (key === 'origin_zone') {
      const z = toCoarseZone(val);
      if (z) out.origin_zone = z;
      continue;
    }
    if (key === 'page_path') {
      out.page_path = sanitizePath(val);
      continue;
    }
    if (typeof val === 'string') {
      const clipped = clipStr(val, 96);
      if (clipped !== null) out[key] = clipped;
    } else if (typeof val === 'number') {
      if (Number.isFinite(val)) out[key] = val;
    } else if (typeof val === 'boolean') {
      out[key] = val;
    }
  }
  return out;
}

export function sanitizeHumanBatch(rawText, request, nowMs = Date.now()) {
  const byteLen = new TextEncoder().encode(rawText || '').byteLength;
  if (byteLen === 0) return { ok: false, status: 400, error: 'Empty payload', rows: [] };
  if (byteLen > MAX_BEACON_BYTES) return { ok: false, status: 413, error: 'Payload too large', rows: [] };

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON', rows: [] };
  }

  const batch = Array.isArray(parsed?.batch) ? parsed.batch : null;
  if (!batch || batch.length === 0 || batch.length > MAX_BEACON_BATCH) {
    return { ok: false, status: 400, error: 'Invalid batch size', rows: [] };
  }

  const geo = extractEdgeGeo(request);
  const uaMeta = parseCoarseClientUa(request.headers.get('User-Agent') || '');
  const rows = [];

  for (const item of batch) {
    if (!item || typeof item !== 'object') {
      return { ok: false, status: 400, error: 'Malformed event record', rows: [] };
    }
    const eventName = clipStr(item.event, 48);
    if (!eventName || !ALLOWED_HUMAN_EVENTS.has(eventName)) {
      return { ok: false, status: 400, error: `Disallowed event: ${eventName || 'empty'}`, rows: [] };
    }
    const visitorId = clipStr(item.distinct_id || item.visitor_id, 80);
    if (!visitorId) {
      return { ok: false, status: 400, error: 'Missing visitor_id', rows: [] };
    }
    const safeProps = sanitizeEventProps(item.properties);
    const eventUuid = clipStr(safeProps.$insert_id || item.uuid, 80) || makeUuid('ev');
    const sessionId = clipStr(safeProps.$session_id || item.session_id, 80);
    delete safeProps.$insert_id;
    delete safeProps.$session_id;
    delete safeProps.$lib;

    const propsJson = JSON.stringify(safeProps);
    if (new TextEncoder().encode(propsJson).byteLength > MAX_PROPS_BYTES) {
      return { ok: false, status: 400, error: 'Event properties exceed size cap', rows: [] };
    }

    rows.push({
      event_uuid: eventUuid,
      event_name: eventName,
      visitor_id: visitorId,
      session_id: sessionId,
      occurred_at_utc: normalizeUtcIso(item.timestamp, nowMs),
      ...geo,
      ...uaMeta,
      agent_family: null,
      endpoint: safeProps.page_path || '/',
      tool_name: null,
      http_status: 204,
      is_first_party_pwa: safeProps.is_pwa ? 1 : 0,
      props_json: propsJson,
    });
  }

  return { ok: true, status: 204, error: null, rows };
}

export function isAuthenticatedInternalRequest(request, internalSecret = '') {
  const secret = String(internalSecret || '').trim();
  if (!secret) return false;
  const hdr = String(request?.headers?.get('X-DriveSki-Internal') || '').trim();
  return Boolean(hdr && hdr === secret);
}

export function classifyMcpError(reply) {
  if (!reply || typeof reply !== 'object') return null;
  if (reply.error && typeof reply.error === 'object') {
    const code = Number(reply.error.code);
    if (code === -32600 || code === -32601 || code === -32602 || code === -32700) {
      return { httpStatus: 400, errorKind: 'mcp_client_error', errorName: 'invalid_params' };
    }
    return { httpStatus: 500, errorKind: 'mcp_server_error', errorName: 'unclassified' };
  }
  if (!reply.result?.isError) return null;
  const msg = String(reply.result?.content?.[0]?.text || '');
  if (/^Unknown resort\b/i.test(msg)) {
    return { httpStatus: 400, errorKind: 'mcp_client_error', errorName: 'invalid_resort' };
  }
  if (/^Unknown tool:/i.test(msg)) {
    return { httpStatus: 400, errorKind: 'mcp_client_error', errorName: 'unknown_tool' };
  }
  if (/^Upstream HTTP \d+/i.test(msg)) {
    return { httpStatus: 502, errorKind: 'mcp_upstream_error', errorName: 'upstream_http' };
  }
  if (/^Unable to build departure model\b/i.test(msg)) {
    return { httpStatus: 500, errorKind: 'mcp_server_error', errorName: 'model_unavailable' };
  }
  return { httpStatus: 500, errorKind: 'mcp_server_error', errorName: 'unclassified' };
}

export function shouldLogPassthrough(pathname, request, internalSecret = '') {
  if (isAuthenticatedInternalRequest(request, internalSecret)) {
    return { log: false, isFirstPartyPwa: 0 };
  }

  const cleanPath = sanitizePath(pathname);
  const secFetchSite = String(request.headers.get('Sec-Fetch-Site') || '').toLowerCase();
  const referer = String(request.headers.get('Referer') || '');
  let refIsOwn = false;
  let refPath = '';
  if (referer) {
    try {
      const u = new URL(referer);
      refIsOwn = ALLOWED_BEACON_ORIGINS.has(u.origin);
      refPath = u.pathname;
    } catch { /* ignore malformed referer */ }
  }
  const isFirstPartyPwa = secFetchSite === 'same-origin' || refIsOwn ? 1 : 0;

  if (cleanPath.startsWith('/api/')) {
    const fromDocs = refPath === '/agents.html' || refPath === '/about.html';
    if (isFirstPartyPwa && !fromDocs) {
      return { log: false, isFirstPartyPwa: 1 };
    }
    return { log: true, isFirstPartyPwa };
  }

  return { log: true, isFirstPartyPwa };
}

export function buildPassthroughEvent(pathname, request, httpStatus, isFirstPartyPwa, nowMs = Date.now()) {
  const cleanPath = sanitizePath(pathname);
  const family = classifyAgentFamily(request.headers.get('User-Agent') || '');
  const geo = extractEdgeGeo(request);
  const clock = getMountainClock(nowMs);
  const resort = extractResortFromPath(cleanPath);
  const props = {
    page_path: cleanPath,
    used_date_mt: clock.used_date_mt,
    used_dow_mt: clock.used_dow_mt,
    used_hour_mt: clock.used_hour_mt,
  };
  if (resort) props.resort = resort;

  return {
    event_uuid: makeUuid('ag'),
    event_name: 'agent_api_fetch',
    visitor_id: `agent:${family}`,
    session_id: null,
    occurred_at_utc: new Date(nowMs).toISOString(),
    ...geo,
    device_type: null,
    os_name: null,
    browser_name: null,
    agent_family: family,
    endpoint: cleanPath,
    tool_name: null,
    http_status: Number.isFinite(httpStatus) ? Math.round(httpStatus) : null,
    is_first_party_pwa: isFirstPartyPwa ? 1 : 0,
    props_json: JSON.stringify(props),
  };
}

function classifySafeMcpOrigin(rawOrigin) {
  const q = String(rawOrigin || '').trim();
  if (!q) return { origin_hub_id: 'denver', origin_zone: null };
  const lower = q.toLowerCase();
  const hubHit = CANONICAL_HUBS.find(
    (h) => h.id === lower || h.short.toLowerCase() === lower || h.label.toLowerCase() === lower,
  );
  if (hubHit) {
    return { origin_hub_id: hubHit.id, origin_zone: toCoarseZone(hubHit.geohash) };
  }
  if (isValidGeohash(lower) && lower.length >= 4 && lower.length <= 7 && !/^\d{5}$/.test(lower)) {
    const pt = decodeGeohash(lower);
    if (pt && pt.lat >= 36.5 && pt.lat <= 41.5 && pt.lon >= -109.5 && pt.lon <= -102.0) {
      return { origin_hub_id: null, origin_zone: lower.slice(0, 4) };
    }
  }
  return { origin_hub_id: null, origin_zone: null };
}

export function buildMcpEvents(request, parsedBody, rpcReplies, httpStatus, nowMs = Date.now()) {
  const geo = extractEdgeGeo(request);
  const clock = getMountainClock(nowMs);
  const ua = request.headers.get('User-Agent') || '';
  const sessionId = clipStr(request.headers.get('Mcp-Session-Id'), 80);

  if (request.method === 'GET') {
    const family = classifyAgentFamily(ua);
    return [{
      event_uuid: makeUuid('mc'),
      event_name: 'agent_mcp_discovery',
      visitor_id: `agent:${family}`,
      session_id: sessionId,
      occurred_at_utc: new Date(nowMs).toISOString(),
      ...geo,
      device_type: null,
      os_name: null,
      browser_name: null,
      agent_family: family,
      endpoint: '/mcp',
      tool_name: 'mcp_manifest_get',
      http_status: httpStatus,
      is_first_party_pwa: 0,
      props_json: JSON.stringify({
        page_path: '/mcp',
        used_date_mt: clock.used_date_mt,
        used_dow_mt: clock.used_dow_mt,
        used_hour_mt: clock.used_hour_mt,
      }),
    }];
  }

  const items = Array.isArray(parsedBody) ? parsedBody : parsedBody ? [parsedBody] : [];
  const replyMap = new Map();
  for (const r of (Array.isArray(rpcReplies) ? rpcReplies : rpcReplies ? [rpcReplies] : [])) {
    if (r && r.id !== undefined) replyMap.set(r.id, r);
  }

  const rows = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.method !== 'string') continue;
    const method = item.method;
    const clientName = clipStr(item.params?.clientInfo?.name, 48) || '';
    const family = classifyAgentFamily(ua, clientName);
    const reply = item.id !== undefined ? replyMap.get(item.id) : null;
    const errInfo = classifyMcpError(reply);

    if (method === 'tools/call') {
      const toolName = clipStr(item.params?.name, 48) || 'unknown_tool';
      const args = item.params?.arguments || {};
      const props = {
        page_path: '/mcp',
        used_date_mt: clock.used_date_mt,
        used_dow_mt: clock.used_dow_mt,
        used_hour_mt: clock.used_hour_mt,
      };
      const resort = normalizeResortSlug(args.resort);
      if (resort) props.resort = resort;
      const dir = normalizeDirection(args.direction);
      if (dir) props.dir = dir;
      if (toolName === 'get_ski_departure') {
        const safeOrigin = classifySafeMcpOrigin(args.origin);
        if (safeOrigin.origin_hub_id) props.origin_hub_id = safeOrigin.origin_hub_id;
        if (safeOrigin.origin_zone) props.origin_zone = safeOrigin.origin_zone;
      }
      if (errInfo) {
        props.error_kind = errInfo.errorKind;
        props.error_name = errInfo.errorName;
      }

      rows.push({
        event_uuid: makeUuid('mc'),
        event_name: 'agent_mcp_call',
        visitor_id: `agent:${family}`,
        session_id: sessionId,
        occurred_at_utc: new Date(nowMs).toISOString(),
        ...geo,
        device_type: null,
        os_name: null,
        browser_name: null,
        agent_family: family,
        endpoint: '/mcp',
        tool_name: toolName,
        http_status: errInfo ? errInfo.httpStatus : httpStatus,
        is_first_party_pwa: 0,
        props_json: JSON.stringify(props),
      });
    } else if (method === 'initialize' || method === 'tools/list') {
      const discProps = {
        page_path: '/mcp',
        used_date_mt: clock.used_date_mt,
        used_dow_mt: clock.used_dow_mt,
        used_hour_mt: clock.used_hour_mt,
      };
      if (errInfo) {
        discProps.error_kind = errInfo.errorKind;
        discProps.error_name = errInfo.errorName;
      }
      rows.push({
        event_uuid: makeUuid('mc'),
        event_name: 'agent_mcp_discovery',
        visitor_id: `agent:${family}`,
        session_id: sessionId,
        occurred_at_utc: new Date(nowMs).toISOString(),
        ...geo,
        device_type: null,
        os_name: null,
        browser_name: null,
        agent_family: family,
        endpoint: '/mcp',
        tool_name: method === 'initialize' ? 'mcp_initialize' : 'mcp_list_tools',
        http_status: errInfo ? errInfo.httpStatus : httpStatus,
        is_first_party_pwa: 0,
        props_json: JSON.stringify(discProps),
      });
    }
  }
  return rows;
}

export async function insertEdgeEvents(db, rows) {
  if (!db || !Array.isArray(rows) || rows.length === 0) return 0;
  const colsSql = EDGE_EVENT_COLUMNS.join(', ');
  const placeholders = EDGE_EVENT_COLUMNS.map(() => '?').join(', ');
  const sql = `INSERT OR IGNORE INTO edge_events (${colsSql}) VALUES (${placeholders})`;
  const stmts = rows.map((row) =>
    db.prepare(sql).bind(...EDGE_EVENT_COLUMNS.map((c) => (row[c] === undefined ? null : row[c]))),
  );
  await db.batch(stmts);
  return stmts.length;
}
