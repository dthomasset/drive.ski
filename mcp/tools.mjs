/**
 * drive.ski - Pure Zero-Dependency MCP Tool Core
 *
 * Shared by both local stdio MCP (mcp/server.mjs) and remote Streamable HTTP
 * Cloudflare Worker MCP (mcp/worker.mjs). Reuses ../js/{geohash,view_model,places_search}.js
 * directly so agents and humans receive identical adaptive multi-gateway answers.
 */

import {
  decodeGeohash,
  encodeGeohash,
  isValidGeohash,
  normalizeDirection,
  normalizeResortSlug,
  parseLatLonString,
} from '../js/geohash.js';
import {
  CANONICAL_HUBS,
  DEFAULT_HUB_GEOHASH,
  buildTripViewModel,
} from '../js/view_model.js';
import { searchLocalPlaces } from '../js/places_search.js';
import manifest from './manifest.json' with { type: 'json' };

export const MCP_PROTOCOL_VERSION = manifest.protocolVersion;
export const SERVER_INFO = manifest.serverInfo;
export const TOOL_DEFINITIONS = manifest.tools;
export const KNOWN_TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.name));
export const MAX_MCP_BYTES = 64 * 1024;
export const MAX_MCP_BATCH = 10;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 8000;

const COLORADO_LAT_MIN = 36.5;
const COLORADO_LAT_MAX = 41.5;
const COLORADO_LON_MIN = -109.5;
const COLORADO_LON_MAX = -102.0;

const MCP_RESORT_ALIASES = {
  'breck-ski-resort': 'breck',
  'breckenridge-resort': 'breck',
  'breckenridge-ski-area': 'breck',
  'keystone-ski-resort': 'keystone',
  'keystone-mountain': 'keystone',
  'copper-mountain-resort': 'copper',
  'copper-mtn': 'copper',
  'copper-ski-resort': 'copper',
  'vail-ski-resort': 'vail',
  'beaver-creek-resort': 'bc',
  'beaver-creek-ski-resort': 'bc',
  'bc-resort': 'bc',
  'arapahoe-basin-ski-area': 'abasin',
  'arapahoe-basin-ski-resort': 'abasin',
  'a-basin-ski-resort': 'abasin',
  'abasin-ski-area': 'abasin',
  'loveland-ski-resort': 'loveland',
  'loveland-basin': 'loveland',
  'winter-park-ski-resort': 'wp',
  'mary-jane': 'wp',
  'eldora-ski-resort': 'eldora',
  'eldora-ski-area': 'eldora',
  'steamboat-ski-resort': 'steamboat',
  'steamboat-ski-area': 'steamboat',
};

const MCP_DIRECTION_ALIASES = {
  'going-up': 'wb',
  going_up: 'wb',
  'going up': 'wb',
  'to-resort': 'wb',
  to_resort: 'wb',
  outbound: 'wb',
  morning: 'wb',
  'going-home': 'eb',
  going_home: 'eb',
  'going home': 'eb',
  return: 'eb',
  returning: 'eb',
  inbound: 'eb',
  afternoon: 'eb',
};

export function resolveMcpResortSlug(raw) {
  if (typeof raw !== 'string') return null;
  const direct = normalizeResortSlug(raw);
  if (direct) return direct;
  const stripped = raw
    .trim()
    .replace(/,?\s*(?:co|colorado)\s*$/i, '')
    .replace(/[.!/]+$/g, '')
    .trim();
  const afterStrip = normalizeResortSlug(stripped);
  if (afterStrip) return afterStrip;
  const slugKey = stripped.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  return MCP_RESORT_ALIASES[slugKey] || null;
}

function resolveMcpDirection(raw) {
  if (typeof raw !== 'string') return 'wb';
  const direct = normalizeDirection(raw);
  if (direct) return direct;
  const key = raw.trim().toLowerCase();
  return MCP_DIRECTION_ALIASES[key] || 'wb';
}

function resolveMcpDate(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/);
  return m ? m[1] : null;
}

function resolveMcpCorridor(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;
  const norm = trimmed.match(/^(I|US|CO)[\s-]?(\d+)$/);
  return norm ? `${norm[1]}-${norm[2]}` : trimmed;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isWithinColorado(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= COLORADO_LAT_MIN &&
    lat <= COLORADO_LAT_MAX &&
    lon >= COLORADO_LON_MIN &&
    lon <= COLORADO_LON_MAX
  );
}

async function fetchJson(baseUrl, relPath, fetchImpl, { timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS, cacheTtlS = 120 } = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_UPSTREAM_TIMEOUT_MS;
  let timedOut = false;
  const timer = controller
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, safeTimeout)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  try {
    let res;
    try {
      const init = {
        headers: { Accept: 'application/json', 'User-Agent': 'DriveSkiMCP/2.0' },
        cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': cacheTtlS } },
      };
      if (controller) init.signal = controller.signal;
      res = await fetchImpl(url, init);
    } catch (err) {
      if (timedOut || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        throw new Error(`Upstream timeout for ${relPath}`);
      }
      throw new Error(`Upstream fetch error for ${relPath}`);
    }

    if (!res || !res.ok) {
      throw new Error(`Upstream HTTP ${res?.status ?? 0} for ${relPath}`);
    }
    try {
      return await res.json();
    } catch (err) {
      if (timedOut || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        throw new Error(`Upstream timeout for ${relPath}`);
      }
      throw new Error(`Upstream invalid JSON for ${relPath}`);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveOriginToGeohash(originRaw, placesBundle) {
  if (originRaw === undefined || originRaw === null) {
    return { geohash: DEFAULT_HUB_GEOHASH, fallback: false, note: null };
  }
  if (isPlainObject(originRaw)) {
    const lat = Number(originRaw.lat ?? originRaw.latitude);
    const lon = Number(originRaw.lon ?? originRaw.lng ?? originRaw.longitude);
    if (isWithinColorado(lat, lon)) {
      return { geohash: encodeGeohash(lat, lon, 6), fallback: false, note: null };
    }
    return {
      geohash: DEFAULT_HUB_GEOHASH,
      fallback: true,
      note: 'Origin coordinates are outside Colorado coverage; defaulted to Denver.',
    };
  }
  if (typeof originRaw !== 'string' && typeof originRaw !== 'number') {
    return {
      geohash: DEFAULT_HUB_GEOHASH,
      fallback: true,
      note: 'Unrecognized origin value; defaulted to Denver.',
    };
  }
  const q = String(originRaw).trim();
  if (!q) return { geohash: DEFAULT_HUB_GEOHASH, fallback: false, note: null };

  const latLon = parseLatLonString(q);
  if (latLon) return { geohash: encodeGeohash(latLon.lat, latLon.lon, 6), fallback: false, note: null };

  const lower = q.toLowerCase();
  const hubQuery = lower.replace(/,?\s*(?:co|colorado)\s*$/i, '').trim();
  const hubHit = CANONICAL_HUBS.find(
    (h) =>
      h.id === lower ||
      h.id === hubQuery ||
      h.short.toLowerCase() === lower ||
      h.short.toLowerCase() === hubQuery ||
      h.label.toLowerCase() === lower ||
      h.label.toLowerCase() === hubQuery,
  );
  if (hubHit) return { geohash: hubHit.geohash, fallback: false, note: null };

  const localHits = searchLocalPlaces(placesBundle, q, 1);
  if (localHits.length > 0) return { geohash: localHits[0].geohash, fallback: false, note: null };

  if (isValidGeohash(q) && q.length >= 5 && q.length <= 7 && !/^\d{5}$/.test(q)) {
    const pt = decodeGeohash(q);
    if (pt && isWithinColorado(pt.lat, pt.lon)) {
      return { geohash: lower.slice(0, 6), fallback: false, note: null };
    }
  }
  const clipped = q.length > 48 ? `${q.slice(0, 45)}...` : q;
  return {
    geohash: DEFAULT_HUB_GEOHASH,
    fallback: true,
    note: `Origin "${clipped}" is outside Colorado coverage or unrecognized; defaulted to Denver.`,
  };
}

export async function executeTool(
  name,
  args = {},
  { baseUrl = 'https://drive.ski', fetchImpl = fetch, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS } = {},
) {
  const safeArgs = isPlainObject(args) ? args : {};

  if (name === 'list_resorts') {
    const idx = await fetchJson(baseUrl, 'api/v1/index.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
    return {
      local_time: idx?.local_time ?? null,
      resorts: idx?.resorts ?? [],
      hubs: idx?.hubs ?? [],
      corridor_status_summary: idx?.corridor_status_summary ?? {},
    };
  }

  if (name === 'get_corridor_status') {
    const corridor = await fetchJson(baseUrl, 'api/v1/corridor.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
    const filter = resolveMcpCorridor(safeArgs.corridor);
    const allCorridors = corridor?.corridors || {};
    const corridors = filter && allCorridors[filter]
      ? { [filter]: allCorridors[filter] }
      : allCorridors;
    return {
      local_time: corridor?.local_time ?? null,
      corridors,
      active_alerts: corridor?.active_alerts ?? [],
    };
  }

  if (name === 'get_accuracy_receipts') {
    return fetchJson(baseUrl, 'api/v1/receipts.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
  }

  if (name === 'get_ski_departure') {
    const slug = resolveMcpResortSlug(safeArgs.resort);
    if (!slug) {
      throw new Error('Unknown resort. Valid slugs: breck, keystone, copper, vail, bc, abasin, loveland, wp, eldora, steamboat.');
    }
    const dir = resolveMcpDirection(safeArgs.direction);
    const dateIso = resolveMcpDate(safeArgs.date);
    const [resortFeed, feeders, places] = await Promise.all([
      fetchJson(baseUrl, `api/v1/resorts/${slug}.json`, fetchImpl, { timeoutMs, cacheTtlS: 120 }),
      fetchJson(baseUrl, 'api/v1/feeders.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }).catch(() => null),
      fetchJson(baseUrl, 'api/v1/places.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }).catch(() => null),
    ]);
    const hasDays =
      (Array.isArray(resortFeed?.route_days) && resortFeed.route_days.length > 0) ||
      Boolean(resortFeed?.summaries?.today?.date || resortFeed?.summaries?.tomorrow?.date);
    if (!resortFeed?.resort || !hasDays) {
      throw new Error(`Unable to build departure model for ${slug}`);
    }

    const originResolved = resolveOriginToGeohash(safeArgs.origin, places);
    const vm = buildTripViewModel({
      resortFeed,
      feeders,
      geohash: originResolved.geohash,
      dir,
      dateIso,
    });
    if (!vm) throw new Error(`Unable to build departure model for ${slug}`);

    const hourlyList = Array.isArray(vm.hourly) ? vm.hourly : [];
    const bestPt = vm.bestHour !== null ? hourlyList.find((h) => h.hour === vm.bestHour) : null;
    // Use named query params + utm_source=mcp so agent-minted links parse cleanly
    // across all clients (including cached service workers) while closing the
    // Agent -> Human spillover attribution loop.
    const urlParams = new URLSearchParams({
      to: slug,
      dir,
      at: vm.origin.geohash,
    });
    if (vm.date?.key === 'outlook' && vm.date?.date) {
      urlParams.set('date', vm.date.date);
    }
    urlParams.set('utm_source', 'mcp');
    const shortPath = `?${urlParams.toString()}`;

    return {
      local_time: vm.localTime,
      origin: {
        label: vm.origin.displayLabel,
        zone_geohash: vm.origin.geohash,
      },
      origin_fallback: originResolved.fallback,
      origin_note: originResolved.note,
      resort: vm.resort,
      date: vm.date?.date ?? null,
      day_label: vm.date?.shortLabel ?? null,
      direction: dir,
      verdict: vm.verdict,
      past_window: vm.pastWindow,
      best_hour: vm.bestHour,
      best_duration_human: bestPt?.durationHuman || null,
      recommended_route: vm.recommendedRoute,
      candidates_at_best_hour: (bestPt?.candidates || []).map((c) => ({
        route: c.route,
        duration_human: c.durationHuman,
        delta_min: c.deltaMin,
        closed: c.closed,
      })),
      confidence_pct: vm.confidencePct,
      adaptive_mode: vm.adaptiveMode,
      strategy_options: vm.strategyOptions,
      active_alerts: vm.activeAlerts,
      live_corridor: vm.liveCorridor,
      hourly: hourlyList.map((h) => ({
        hour: h.hour,
        label: h.label,
        duration_human: h.durationHuman,
        delay_min: h.delayMin,
        route: h.route,
        status: h.status,
        past: h.past,
      })),
      short_url: `https://drive.ski/${shortPath}`,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

/**
 * Pure JSON-RPC 2.0 MCP message dispatcher (used by stdio & HTTP transports).
 */
export async function handleMcpRequest(msg, opts = {}) {
  if (!isPlainObject(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const rawId = hasId ? msg.id : null;
  if (
    hasId &&
    rawId !== null &&
    typeof rawId !== 'string' &&
    !(typeof rawId === 'number' && Number.isFinite(rawId))
  ) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: invalid id' } };
  }
  const id = rawId;

  if (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: jsonrpc must be 2.0' } };
  }

  const method = typeof msg.method === 'string' ? msg.method.trim() : '';
  if (!method) {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: missing method' } };
  }

  // Notifications have no id (or null id on notifications/*) and expect no response
  if (!hasId || (id === null && method.startsWith('notifications/'))) {
    return null;
  }

  if (msg.params !== undefined && msg.params !== null && !isPlainObject(msg.params)) {
    return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: params must be an object' } };
  }
  const params = isPlainObject(msg.params) ? msg.params : {};

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
    }
    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    }
    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    }
    if (method === 'resources/templates/list') {
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    }
    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: missing tool name' } };
      }
      if (!KNOWN_TOOL_NAMES.has(toolName)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
      }
      if (params.arguments !== undefined && params.arguments !== null && !isPlainObject(params.arguments)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: arguments must be an object' } };
      }
      const data = await executeTool(toolName, params.arguments || {}, opts);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
          isError: false,
        },
      };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: String(err?.message || err) }],
        isError: true,
      },
    };
  }
}
