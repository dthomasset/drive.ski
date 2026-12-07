/**
 * drive.ski - First-Party Edge Analytics Sanitizer, Event Builders & D1 Writer
 *
 * Pure zero-dependency telemetry core shared by edge/worker.mjs and hermetic
 * Node unit tests. Enforces zero-raw-IP, zero-cookie, zero-6-char-geohash,
 * strict event allowlists, bounded props_json packing, and fail-open D1 writes.
 */

import { decodeGeohash, isValidGeohash, normalizeDirection, normalizeResortSlug } from '../js/geohash.js';
import { CANONICAL_HUBS } from '../js/view_model.js';
import { resolveMcpResortSlug } from '../mcp/tools.mjs';
import {
  AGENT_PROP_DROP_ORDER,
  MAX_PROPS_BYTES,
  classifyAcceptKind,
  classifyAgentFamily,
  classifyAgentIdentity,
  clipStr,
  computeActorHash,
  extractEdgeNetworkMeta,
  extractSafeRefererHost,
  extractWebBotAuth,
  packProps,
  sanitizeNonHumanUa,
} from './agent_classifier.mjs';

export { MAX_PROPS_BYTES, classifyAgentFamily };

export const MAX_BEACON_BYTES = 32 * 1024;
export const MAX_BEACON_BATCH = 30;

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
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_EVENT_PROP_KEYS = 48;
const MAX_BEACON_PAST_SKEW_MS = 24 * 60 * 60 * 1000;
const MAX_BEACON_FUTURE_SKEW_MS = 5 * 60 * 1000;
const CANONICAL_API_EXACT_PATHS = new Set([
  '/api/v1/index.json',
  '/api/v1/corridor.json',
  '/api/v1/live.json',
  '/api/v1/compare.json',
  '/api/v1/feeders.json',
  '/api/v1/places.json',
  '/api/v1/receipts.json',
]);

const RESORT_PATH_RE = /^\/api\/v1\/resorts\/([a-z0-9_-]+)\.json$/i;
const GEOHASH_RE = /^[0-9b-hjkmnp-z]+$/i;
const CORRIDOR_TZ = 'America/Denver';
const HTML_AGENT_PATHS = new Set(['/', '/index.html', '/agents.html', '/about.html']);
const TEXT_ENCODER = new TextEncoder();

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

function makeUuid(prefix = 'ed') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
  }
  const r = Math.random().toString(36).substring(2, 12) + Math.random().toString(36).substring(2, 12);
  return `${prefix}_${Date.now().toString(36)}_${r}`;
}

export function normalizeUtcIso(raw, fallbackMs = Date.now(), { maxPastMs = null, maxFutureMs = null } = {}) {
  if (raw && typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      if (Number.isFinite(maxPastMs) && ms < fallbackMs - maxPastMs) {
        return new Date(fallbackMs).toISOString();
      }
      if (Number.isFinite(maxFutureMs) && ms > fallbackMs + maxFutureMs) {
        return new Date(fallbackMs).toISOString();
      }
      return new Date(ms).toISOString();
    }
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
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date(nowMs))) parts[p.type] = p.value;
  const dowMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute) % 60;
  return {
    used_date_mt: `${parts.year}-${parts.month}-${parts.day}`,
    used_dow_mt: dowMap[parts.weekday] ?? 0,
    used_hour_mt: hour,
    localEpochMs: Date.UTC(year, month - 1, day, hour, minute, 0),
  };
}

export function computeLeadMetricsEdge(targetDateIso, targetHour, nowMs = Date.now()) {
  const m = String(targetDateIso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { lead_s: null, lead_bucket: null };
  const clock = getMountainClock(nowMs);
  const hr = Number.isFinite(targetHour) ? Math.max(0, Math.min(23, Math.round(targetHour))) : 7;
  const targetLocalMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hr, 0, 0);
  const leadS = Math.round((targetLocalMs - clock.localEpochMs) / 1000);
  let bucket = 'outlook_48h_plus';
  if (leadS < 0) bucket = 'past';
  else if (leadS < 7200) bucket = 'live_0_2h';
  else if (leadS < 21600) bucket = 'morning_2_6h';
  else if (leadS < 64800) bucket = 'night_before_6_18h';
  else if (leadS < 172800) bucket = 'storm_18_48h';
  return { lead_s: leadS, lead_bucket: bucket };
}

export function toCoarseZone(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean.length < 4 || !GEOHASH_RE.test(clean)) return null;
  return clean.substring(0, 4);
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

export function isCanonicalApiPath(pathname) {
  const clean = sanitizePath(pathname);
  if (CANONICAL_API_EXACT_PATHS.has(clean)) return true;
  const m = clean.match(RESORT_PATH_RE);
  return Boolean(m && normalizeResortSlug(m[1]));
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
  let kept = 0;
  for (const [key, val] of Object.entries(rawProps)) {
    if (kept >= MAX_EVENT_PROP_KEYS) break;
    if (val === undefined || val === null) continue;
    if (FORBIDDEN_PROP_KEYS.has(key) || key.length > 48) continue;
    if (key === 'origin_zone') {
      const z = toCoarseZone(val);
      if (z) {
        out.origin_zone = z;
        kept += 1;
      }
      continue;
    }
    if (key === 'page_path') {
      out.page_path = sanitizePath(val);
      kept += 1;
      continue;
    }
    if (typeof val === 'string') {
      const clipped = clipStr(val, 96);
      if (clipped !== null) {
        out[key] = clipped;
        kept += 1;
      }
    } else if (typeof val === 'number') {
      if (Number.isFinite(val)) {
        out[key] = val;
        kept += 1;
      }
    } else if (typeof val === 'boolean') {
      out[key] = val;
      kept += 1;
    }
  }
  return out;
}

export function sanitizeHumanBatch(rawText, request, nowMs = Date.now()) {
  const byteLen = TEXT_ENCODER.encode(rawText || '').byteLength;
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
  const net = extractEdgeNetworkMeta(request);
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

    if (TEXT_ENCODER.encode(JSON.stringify(safeProps)).byteLength > MAX_PROPS_BYTES) {
      return { ok: false, status: 400, error: 'Event properties exceed size cap', rows: [] };
    }
    // Privacy invariant: human beacons receive ONLY coarse network_class; zero raw IP/ASN/UA.
    if (net.network_class !== 'unknown') {
      safeProps.network_class = net.network_class;
    }
    const packed = packProps(safeProps, ['network_class'], MAX_PROPS_BYTES);

    rows.push({
      event_uuid: eventUuid,
      event_name: eventName,
      visitor_id: visitorId,
      session_id: sessionId,
      occurred_at_utc: normalizeUtcIso(item.timestamp, nowMs, {
        maxPastMs: MAX_BEACON_PAST_SKEW_MS,
        maxFutureMs: MAX_BEACON_FUTURE_SKEW_MS,
      }),
      ...geo,
      ...uaMeta,
      agent_family: null,
      endpoint: safeProps.page_path || '/',
      tool_name: null,
      http_status: 204,
      is_first_party_pwa: safeProps.is_pwa ? 1 : 0,
      props_json: packed.json,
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
    const errMsg = String(reply.error.message || '');
    if (code === -32700) {
      return { httpStatus: 400, errorKind: 'mcp_client_error', errorName: 'parse_error' };
    }
    if (code === -32600) {
      return { httpStatus: 400, errorKind: 'mcp_client_error', errorName: 'invalid_request' };
    }
    if (code === -32601) {
      return { httpStatus: 400, errorKind: 'mcp_client_error', errorName: 'method_not_found' };
    }
    if (code === -32602) {
      if (/^Unknown tool:/i.test(errMsg)) {
        return { httpStatus: 400, errorKind: 'mcp_client_error', errorName: 'unknown_tool' };
      }
      return { httpStatus: 400, errorKind: 'mcp_client_error', errorName: 'invalid_params' };
    }
    return { httpStatus: 500, errorKind: 'mcp_server_error', errorName: 'internal_error' };
  }
  if (!reply.result?.isError) return null;
  const msg = String(reply.result?.content?.[0]?.text || '');
  const toolErrorRules = [
    [/^Unknown resort\b/i, 400, 'mcp_client_error', 'invalid_resort'],
    [/^Unknown corridor\b/i, 400, 'mcp_client_error', 'invalid_corridor'],
    [/^Invalid arrive_by\b/i, 400, 'mcp_client_error', 'invalid_arrive_by'],
    [/^Invalid pass\b/i, 400, 'mcp_client_error', 'invalid_pass'],
    [/^Invalid detail\b/i, 400, 'mcp_client_error', 'invalid_detail'],
    [/^Invalid (?:time_of_day|confidence_level|sort_by|limit|resorts)\b/i, 400, 'mcp_client_error', 'invalid_param'],
    [/^Unknown tool:/i, 400, 'mcp_client_error', 'unknown_tool'],
    [/^Upstream timeout\b/i, 504, 'mcp_upstream_error', 'upstream_timeout'],
    [/^Upstream HTTP \d+/i, 502, 'mcp_upstream_error', 'upstream_http'],
    [/^Upstream (?:fetch error|invalid JSON)\b/i, 502, 'mcp_upstream_error', 'upstream_fetch'],
    [/^Unable to (?:build departure model|build resort comparison|interpolate Front Range feeder grid)\b/i, 500, 'mcp_server_error', 'model_unavailable'],
  ];
  for (const [rx, httpStatus, errorKind, errorName] of toolErrorRules) {
    if (rx.test(msg)) return { httpStatus, errorKind, errorName };
  }
  return { httpStatus: 500, errorKind: 'mcp_server_error', errorName: 'unclassified' };
}

export function shouldLogPassthrough(pathname, request, internalSecret = '') {
  if (isAuthenticatedInternalRequest(request, internalSecret)) {
    return { log: false, isFirstPartyPwa: 0, eventName: null };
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
      return { log: false, isFirstPartyPwa: 1, eventName: null };
    }
    return { log: true, isFirstPartyPwa, eventName: 'agent_api_fetch' };
  }

  const isBlogHtml =
    cleanPath === '/blog' ||
    cleanPath === '/blog/' ||
    (cleanPath.startsWith('/blog/') && cleanPath.endsWith('.html'));

  if (HTML_AGENT_PATHS.has(cleanPath) || isBlogHtml) {
    const ua = request.headers.get('User-Agent') || '';
    const acceptKind = classifyAcceptKind(request);
    const webBotAuth = extractWebBotAuth(request);
    const ident = classifyAgentIdentity(ua, '', '', cleanPath, webBotAuth.signature_agent || '');

    if (ident.agent_role === 'social_unfurler') {
      return { log: true, isFirstPartyPwa: 0, eventName: 'social_unfurl' };
    }
    const isMachineHtml =
      acceptKind === 'markdown' ||
      webBotAuth.has_web_bot_auth ||
      (ident.agent_role !== 'browser_direct' && (ident.agent_role !== 'unknown' || !ua.trim()));
    if (isMachineHtml) {
      return { log: true, isFirstPartyPwa: 0, eventName: 'agent_page_fetch' };
    }
    return { log: false, isFirstPartyPwa, eventName: null };
  }

  return { log: true, isFirstPartyPwa, eventName: 'agent_api_fetch' };
}

function isHumanBrowserRole(ident, rawUa = '', acceptKind = 'other', hasWebBotAuth = false) {
  if (acceptKind === 'markdown' || hasWebBotAuth) return false;
  if (ident.agent_role === 'browser_direct') return true;
  return ident.agent_role === 'unknown' && /mozilla\/5\.0/i.test(String(rawUa || ''));
}

function buildAgentBaseProps({ cleanPath, clock, ident, net, acceptKind, httpMethod, hashInfo, uaProduct, refHost, webBotAuth, durationMs, redactHumanBrowser = false }) {
  const props = {
    page_path: cleanPath,
    used_date_mt: clock.used_date_mt,
    used_dow_mt: clock.used_dow_mt,
    used_hour_mt: clock.used_hour_mt,
    agent_subfamily: ident.agent_subfamily,
    agent_role: ident.agent_role,
    network_class: net.network_class,
    accept_kind: acceptKind,
    http_method: clipStr(httpMethod, 8) || 'GET',
    actor_hash_key_source: redactHumanBrowser ? 'none' : hashInfo.actor_hash_key_source,
  };
  if (!redactHumanBrowser) {
    if (hashInfo.actor_hash) props.actor_hash = hashInfo.actor_hash;
    if (net.asn !== null) props.asn = net.asn;
    if (net.as_org) props.as_org = net.as_org;
    if (net.cf_colo) props.cf_colo = net.cf_colo;
    if (uaProduct) props.ua_product = uaProduct;
  }
  if (refHost) props.referer_host = refHost;
  if (webBotAuth.signature_agent) props.signature_agent = webBotAuth.signature_agent;
  if (webBotAuth.has_web_bot_auth) props.has_web_bot_auth = true;
  if (Number.isFinite(durationMs)) props.duration_ms = Math.max(0, Math.round(durationMs));
  return props;
}

export async function buildPassthroughEvent(
  pathname,
  request,
  httpStatus,
  isFirstPartyPwa,
  nowMs = Date.now(),
  opts = {},
) {
  const cleanPath = sanitizePath(pathname);
  const ua = request.headers.get('User-Agent') || '';
  const webBotAuth = extractWebBotAuth(request);
  const ident = classifyAgentIdentity(ua, '', '', cleanPath, webBotAuth.signature_agent || '');
  const acceptKind = classifyAcceptKind(request);
  const redactHumanBrowser = isHumanBrowserRole(ident, ua, acceptKind, webBotAuth.has_web_bot_auth);
  const geo = extractEdgeGeo(request);
  const net = extractEdgeNetworkMeta(request);
  const clock = getMountainClock(nowMs);
  const resort = extractResortFromPath(cleanPath);
  const refHost = extractSafeRefererHost(request);
  const uaProduct = redactHumanBrowser ? null : sanitizeNonHumanUa(ua);
  const hashInfo = redactHumanBrowser
    ? { actor_hash: null, actor_hash_key_source: 'none' }
    : await computeActorHash(request, opts.env || {}, uaProduct || ident.agent_family);

  const props = buildAgentBaseProps({
    cleanPath,
    clock,
    ident,
    net,
    acceptKind,
    httpMethod: request.method,
    hashInfo,
    uaProduct,
    refHost,
    webBotAuth,
    durationMs: opts.durationMs,
    redactHumanBrowser,
  });
  if (resort) props.resort = resort;

  const eventName = opts.eventName || 'agent_api_fetch';
  const packed = packProps(props, AGENT_PROP_DROP_ORDER, MAX_PROPS_BYTES);

  return {
    event_uuid: makeUuid(eventName === 'social_unfurl' ? 'su' : 'ag'),
    event_name: eventName,
    visitor_id: redactHumanBrowser ? `agent:${ident.agent_family}` : (hashInfo.actor_hash || `agent:${ident.agent_family}`),
    session_id: null,
    occurred_at_utc: new Date(nowMs).toISOString(),
    ...geo,
    device_type: null,
    os_name: null,
    browser_name: null,
    agent_family: ident.agent_family,
    endpoint: cleanPath,
    tool_name: null,
    http_status: Number.isFinite(httpStatus) ? Math.round(httpStatus) : null,
    is_first_party_pwa: isFirstPartyPwa ? 1 : 0,
    props_json: packed.json,
  };
}

function classifySafeMcpOrigin(rawOrigin) {
  if (rawOrigin === undefined || rawOrigin === null) {
    return { origin_hub_id: 'denver', origin_zone: null };
  }
  if (typeof rawOrigin !== 'string' && typeof rawOrigin !== 'number') {
    return { origin_hub_id: null, origin_zone: null };
  }
  const q = String(rawOrigin).trim();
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
      return { origin_hub_id: null, origin_zone: lower.substring(0, 4) };
    }
  }
  return { origin_hub_id: null, origin_zone: null };
}

function sanitizeMcpMethodToolName(method) {
  if (method === 'initialize') return 'mcp_initialize';
  if (method === 'tools/list') return 'mcp_list_tools';
  const slug = String(method || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return clipStr(`mcp_${slug || 'unknown'}`, 48);
}

export async function buildMcpEvents(request, parsedBody, rpcReplies, httpStatus, nowMs = Date.now(), opts = {}) {
  const geo = extractEdgeGeo(request);
  const net = extractEdgeNetworkMeta(request);
  const clock = getMountainClock(nowMs);
  const ua = request.headers.get('User-Agent') || '';
  const uaProduct = sanitizeNonHumanUa(ua);
  const webBotAuth = extractWebBotAuth(request);
  const refHost = extractSafeRefererHost(request);
  const acceptKind = classifyAcceptKind(request);
  const sessionId = clipStr(request.headers.get('Mcp-Session-Id'), 80);

  if (request.method === 'GET') {
    const ident = classifyAgentIdentity(ua, '', '', '/mcp', webBotAuth.signature_agent || '');
    const redactHumanBrowser = isHumanBrowserRole(ident, ua, acceptKind, webBotAuth.has_web_bot_auth);
    const hashInfo = redactHumanBrowser
      ? { actor_hash: null, actor_hash_key_source: 'none' }
      : await computeActorHash(request, opts.env || {}, uaProduct || ident.agent_family);
    const props = buildAgentBaseProps({
      cleanPath: '/mcp',
      clock,
      ident,
      net,
      acceptKind,
      httpMethod: 'GET',
      hashInfo,
      uaProduct: redactHumanBrowser ? null : uaProduct,
      refHost,
      webBotAuth,
      durationMs: opts.durationMs,
      redactHumanBrowser,
    });
    props.mcp_method = 'GET';
    const packed = packProps(props, AGENT_PROP_DROP_ORDER, MAX_PROPS_BYTES);
    return [{
      event_uuid: makeUuid('mc'),
      event_name: 'agent_mcp_discovery',
      visitor_id: redactHumanBrowser ? `agent:${ident.agent_family}` : (hashInfo.actor_hash || `agent:${ident.agent_family}`),
      session_id: sessionId,
      occurred_at_utc: new Date(nowMs).toISOString(),
      ...geo,
      device_type: null,
      os_name: null,
      browser_name: null,
      agent_family: ident.agent_family,
      endpoint: '/mcp',
      tool_name: 'mcp_manifest_get',
      http_status: httpStatus,
      is_first_party_pwa: 0,
      props_json: packed.json,
    }];
  }

  const items = Array.isArray(parsedBody) ? parsedBody : parsedBody ? [parsedBody] : [];
  const replyMap = new Map();
  for (const r of (Array.isArray(rpcReplies) ? rpcReplies : rpcReplies ? [rpcReplies] : [])) {
    if (r && r.id !== undefined && r.id !== null) replyMap.set(r.id, r);
  }

  const hashCache = new Map();
  const rows = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.method !== 'string') continue;
    const method = item.method;
    const clientName = clipStr(item.params?.clientInfo?.name, 48) || '';
    const clientVersion = clipStr(item.params?.clientInfo?.version, 24) || '';
    const protocolVersion = clipStr(item.params?.protocolVersion, 24) || '';
    const toolParamName = method === 'tools/call' ? (clipStr(item.params?.name, 48) || 'unknown_tool') : '';
    const ident = classifyAgentIdentity(ua, clientName, toolParamName, '/mcp', webBotAuth.signature_agent || '');
    const redactHumanBrowser = isHumanBrowserRole(ident, ua, acceptKind, webBotAuth.has_web_bot_auth);
    let hashInfo;
    if (redactHumanBrowser) {
      hashInfo = { actor_hash: null, actor_hash_key_source: 'none' };
    } else {
      const tokenKey = uaProduct || ident.agent_family;
      if (!hashCache.has(tokenKey)) {
        hashCache.set(tokenKey, await computeActorHash(request, opts.env || {}, tokenKey));
      }
      hashInfo = hashCache.get(tokenKey);
    }
    const reply =
      item.id !== undefined && item.id !== null
        ? replyMap.get(item.id)
        : !Array.isArray(parsedBody) && !Array.isArray(rpcReplies)
          ? rpcReplies
          : null;
    const errInfo = classifyMcpError(reply);

    const props = buildAgentBaseProps({
      cleanPath: '/mcp',
      clock,
      ident,
      net,
      acceptKind,
      httpMethod: request.method,
      hashInfo,
      uaProduct: redactHumanBrowser ? null : uaProduct,
      refHost,
      webBotAuth,
      durationMs: opts.durationMs,
      redactHumanBrowser,
    });
    props.mcp_method = clipStr(method, 48);
    if (clientName) props.mcp_client_name = clientName;
    if (clientVersion) props.mcp_client_version = clientVersion;
    if (protocolVersion) props.mcp_protocol_version = protocolVersion;
    if (errInfo) {
      props.error_kind = errInfo.errorKind;
      props.error_name = errInfo.errorName;
    }

    if (method === 'tools/call') {
      const rawArgs = item.params?.arguments;
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
      const resort = resolveMcpResortSlug(args.resort) || normalizeResortSlug(args.resort);
      if (resort) props.resort = resort;
      const dir = normalizeDirection(args.direction);
      if (dir) props.dir = dir;
      if (toolParamName === 'get_ski_departure' || toolParamName === 'compare_resorts') {
        const safeOrigin = classifySafeMcpOrigin(args.origin);
        if (safeOrigin.origin_hub_id) props.origin_hub_id = safeOrigin.origin_hub_id;
        if (safeOrigin.origin_zone) props.origin_zone = safeOrigin.origin_zone;
      }
      const sc = !errInfo && reply?.result?.structuredContent && typeof reply.result.structuredContent === 'object'
        ? reply.result.structuredContent
        : null;
      const argIsoDate = /^\d{4}-\d{2}-\d{2}$/.test(String(args.date || '').trim())
        ? String(args.date).trim()
        : null;
      const targetDate = clipStr(argIsoDate || sc?.date, 16);
      if (targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
        props.target_date = targetDate;
        const bestHr = sc?.best_hour ?? sc?.resorts?.[0]?.best_hour;
        const lead = computeLeadMetricsEdge(targetDate, bestHr, nowMs);
        if (lead.lead_s !== null) props.lead_s = lead.lead_s;
        if (lead.lead_bucket) props.lead_bucket = lead.lead_bucket;
      }
      if (sc) {
        if (typeof sc.verdict === 'string') props.verdict = clipStr(sc.verdict, 32);
        if (Number.isFinite(sc.confidence_pct)) props.confidence_pct = Math.round(sc.confidence_pct);
        if (sc.live_corridor?.status === 'CLOSED') props.detour_active = true;
      }
    }

    const packed = packProps(props, AGENT_PROP_DROP_ORDER, MAX_PROPS_BYTES);
    rows.push({
      event_uuid: makeUuid('mc'),
      event_name: method === 'tools/call' ? 'agent_mcp_call' : 'agent_mcp_discovery',
      visitor_id: hashInfo.actor_hash || `agent:${ident.agent_family}`,
      session_id: sessionId,
      occurred_at_utc: new Date(nowMs).toISOString(),
      ...geo,
      device_type: null,
      os_name: null,
      browser_name: null,
      agent_family: ident.agent_family,
      endpoint: '/mcp',
      tool_name: method === 'tools/call' ? toolParamName : sanitizeMcpMethodToolName(method),
      http_status: errInfo ? errInfo.httpStatus : httpStatus,
      is_first_party_pwa: 0,
      props_json: packed.json,
    });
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
