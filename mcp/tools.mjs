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

async function fetchJson(baseUrl, relPath, fetchImpl) {
  const url = `${baseUrl.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`;
  const res = await fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': 'DriveSkiMCP/2.0' } });
  if (!res.ok) throw new Error(`Upstream HTTP ${res.status} for ${relPath}`);
  return res.json();
}

function resolveOriginToGeohash(originRaw, placesBundle) {
  const q = String(originRaw || '').trim();
  if (!q) return DEFAULT_HUB_GEOHASH;

  const latLon = parseLatLonString(q);
  if (latLon) return encodeGeohash(latLon.lat, latLon.lon, 6);

  const hubHit = CANONICAL_HUBS.find(
    (h) => h.id === q.toLowerCase() || h.short.toLowerCase() === q.toLowerCase() || h.label.toLowerCase() === q.toLowerCase(),
  );
  if (hubHit) return hubHit.geohash;

  const localHits = searchLocalPlaces(placesBundle, q, 1);
  if (localHits.length > 0) return localHits[0].geohash;

  if (isValidGeohash(q) && q.length >= 5 && q.length <= 7 && !/^\d{5}$/.test(q)) {
    const pt = decodeGeohash(q);
    if (pt && pt.lat >= 36.5 && pt.lat <= 41.5 && pt.lon >= -109.5 && pt.lon <= -102.0) {
      return q.toLowerCase().slice(0, 6);
    }
  }
  return DEFAULT_HUB_GEOHASH;
}

export async function executeTool(name, args = {}, { baseUrl = 'https://drive.ski', fetchImpl = fetch } = {}) {
  if (name === 'list_resorts') {
    const idx = await fetchJson(baseUrl, 'api/v1/index.json', fetchImpl);
    return {
      local_time: idx.local_time,
      resorts: idx.resorts,
      hubs: idx.hubs,
      corridor_status_summary: idx.corridor_status_summary,
    };
  }

  if (name === 'get_corridor_status') {
    const corridor = await fetchJson(baseUrl, 'api/v1/corridor.json', fetchImpl);
    const filter = args?.corridor ? String(args.corridor).trim().toUpperCase() : null;
    const corridors = filter && corridor.corridors?.[filter]
      ? { [filter]: corridor.corridors[filter] }
      : corridor.corridors;
    return {
      local_time: corridor.local_time,
      corridors,
      active_alerts: corridor.active_alerts,
    };
  }

  if (name === 'get_accuracy_receipts') {
    return fetchJson(baseUrl, 'api/v1/receipts.json', fetchImpl);
  }

  if (name === 'get_ski_departure') {
    const slug = normalizeResortSlug(args?.resort);
    if (!slug) {
      throw new Error('Unknown resort. Valid slugs: breck, keystone, copper, vail, bc, abasin, loveland, wp, eldora, steamboat.');
    }
    const dir = normalizeDirection(args?.direction) || 'wb';
    const [resortFeed, feeders, places] = await Promise.all([
      fetchJson(baseUrl, `api/v1/resorts/${slug}.json`, fetchImpl),
      fetchJson(baseUrl, 'api/v1/feeders.json', fetchImpl).catch(() => null),
      fetchJson(baseUrl, 'api/v1/places.json', fetchImpl).catch(() => null),
    ]);
    const geohash = resolveOriginToGeohash(args?.origin, places);
    const vm = buildTripViewModel({
      resortFeed,
      feeders,
      geohash,
      dir,
      dateIso: args?.date || null,
    });
    if (!vm) throw new Error(`Unable to build departure model for ${slug}`);

    const bestPt = vm.bestHour !== null ? vm.hourly.find((h) => h.hour === vm.bestHour) : null;
    // Use named query params + utm_source=mcp so agent-minted links parse cleanly
    // across all clients (including cached service workers) while closing the
    // Agent -> Human spillover attribution loop.
    const urlParams = new URLSearchParams({
      to: slug,
      dir,
      at: vm.origin.geohash,
    });
    if (vm.date.key === 'outlook' && vm.date.date) {
      urlParams.set('date', vm.date.date);
    }
    urlParams.set('utm_source', 'mcp');
    const shortPath = `?${urlParams.toString()}`;

    return {
      local_time: vm.localTime,
      origin: { label: vm.origin.displayLabel, zone_geohash: vm.origin.geohash },
      resort: vm.resort,
      date: vm.date.date,
      day_label: vm.date.shortLabel,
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
      hourly: vm.hourly.map((h) => ({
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
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id = null, method, params = {} } = msg;

  // Notifications have no id and expect no response
  if (id === undefined || (id === null && typeof method === 'string' && method.startsWith('notifications/'))) {
    return null;
  }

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
    if (method === 'tools/call') {
      const data = await executeTool(params?.name, params?.arguments || {}, opts);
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
