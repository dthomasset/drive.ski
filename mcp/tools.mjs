/**
 * drive.ski - Pure Zero-Dependency MCP Tool Core (v2.1 / Protocol 2025-06-18)
 *
 * Shared by both local stdio MCP (mcp/server.mjs) and remote Streamable HTTP
 * Cloudflare Worker MCP (mcp/worker.mjs & edge/worker.mjs). Reuses
 * ../js/{geohash,view_model,places_search}.js directly so agents and humans
 * receive identical adaptive multi-gateway answers.
 */

import {
  buildDayOptions,
  buildTripViewModel,
  formatDecimalClock,
  resolveFeedFreshness,
  resolveReliabilityTier,
  solveArriveBy,
} from '../js/view_model.js';
import {
  VALID_CONFIDENCE_LEVELS,
  VALID_CORRIDORS,
  VALID_DETAIL_MODES,
  VALID_TIME_OF_DAY,
  bandBounds,
  buildShortUrl,
  clipText,
  isPlainObject,
  resolveMcpArriveBy,
  resolveMcpCorridor,
  resolveMcpDate,
  resolveMcpDirection,
  resolveMcpEnum,
  resolveMcpLimit,
  resolveMcpResortSlug,
  resolveOriginToGeohash,
  tryResolveOriginWithoutPlaces,
} from './args.mjs';
import { executeCompareResorts } from './compare.mjs';
import { DEFAULT_UPSTREAM_TIMEOUT_MS, fetchJson } from './http.mjs';
import manifest from './manifest.json' with { type: 'json' };

export {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  VALID_CORRIDORS,
  resolveMcpArriveBy,
  resolveMcpDate,
  resolveMcpDirection,
  resolveMcpResortSlug,
};

export const MCP_PROTOCOL_VERSION = manifest.protocolVersion;
export const SUPPORTED_PROTOCOL_VERSIONS = new Set(
  Array.isArray(manifest.supportedProtocolVersions) && manifest.supportedProtocolVersions.length > 0
    ? manifest.supportedProtocolVersions
    : [manifest.protocolVersion],
);
export const SERVER_INFO = manifest.serverInfo;
export const TOOL_DEFINITIONS = manifest.tools;
export const KNOWN_TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.name));
export const MAX_MCP_BYTES = 64 * 1024;
export const MAX_MCP_BATCH = 10;

export function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string') {
    const clean = requested.trim();
    if (SUPPORTED_PROTOCOL_VERSIONS.has(clean)) return clean;
  }
  return MCP_PROTOCOL_VERSION;
}

function compactLiveCorridor(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  const scalarKeys = [
    'status',
    'has_closure',
    'coverage_pct',
    'mean_mph',
    'freshness_s',
    'road_condition',
    'surface_temp_c',
    'traction_law_summary',
    'chain_law_summary',
    'mexl_status',
  ];
  for (const k of scalarKeys) {
    if (raw[k] !== undefined) out[k] = raw[k];
  }
  if (isPlainObject(raw.operational_controls)) out.operational_controls = raw.operational_controls;
  if (Array.isArray(raw.blocked_stretches) && raw.blocked_stretches.length > 0) {
    out.blocked_stretches = raw.blocked_stretches.slice(0, 4);
  }
  if (Array.isArray(raw.worst_stretches) && raw.worst_stretches.length > 0) {
    const degraded = raw.worst_stretches.filter((s) => s && s.status !== 'FLOWING');
    out.worst_stretches = degraded.length > 0 ? degraded.slice(0, 4) : raw.worst_stretches.slice(0, 2);
  }
  if (Array.isArray(raw.incidents) && raw.incidents.length > 0) {
    out.incidents = raw.incidents.slice(0, 6).map((inc) => ({
      type: inc?.type ?? null,
      severity: inc?.severity ?? null,
      is_closure: Boolean(inc?.is_closure),
      mp: Number.isFinite(inc?.mp) ? inc.mp : null,
      end_mp: Number.isFinite(inc?.end_mp) ? inc.end_mp : null,
      desc: clipText(inc?.desc || '', 160),
    }));
  }
  return out;
}

function compactLiveRoutes(raw) {
  if (!isPlainObject(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length === 0) return null;
  const out = {};
  for (const [gwId, r] of entries) {
    if (!isPlainObject(r)) continue;
    out[gwId] = {
      corridor_id: r.corridor_id ?? null,
      label: String(r.label || gwId),
      status: String(r.status || 'UNKNOWN'),
      has_closure: Boolean(r.has_closure),
      measured: Boolean(r.measured),
      source: String(r.source || 'unmeasured'),
      mean_mph: Number.isFinite(r.mean_mph) ? r.mean_mph : null,
      min_mph: Number.isFinite(r.min_mph) ? r.min_mph : null,
      delay_min: Number.isFinite(r.delay_min) ? Math.round(r.delay_min) : 0,
      road_condition: String(r.road_condition || 'unknown'),
      incident_count: Array.isArray(r.incidents) ? r.incidents.length : 0,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

function compactAlerts(rawAlerts) {
  if (!Array.isArray(rawAlerts)) return [];
  return rawAlerts.slice(0, 6).map((a) => ({
    event: String(a?.event || 'Weather Alert'),
    headline: clipText(a?.headline || '', 180),
    severity: a?.severity ?? null,
    onset: a?.onset ?? null,
    ends: a?.ends ?? a?.expires ?? null,
  }));
}

async function executeListResorts({ baseUrl, fetchImpl, timeoutMs }) {
  const idx = await fetchJson(baseUrl, 'api/v1/index.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
  const rawResorts = Array.isArray(idx?.resorts) ? idx.resorts : [];
  return {
    generated_at_utc: idx?.generated_at_utc ?? null,
    local_time: idx?.local_time ?? null,
    live_endpoint: idx?.endpoints?.live ?? 'https://drive.ski/api/v1/live.json',
    compare_endpoint: idx?.endpoints?.compare ?? 'https://drive.ski/api/v1/compare.json',
    resorts: rawResorts.map((r) => ({
      slug: String(r?.slug || ''),
      name: String(r?.name || ''),
      corridor_id: r?.corridor_id ?? null,
      resort_type: r?.resort_type ?? null,
      lift_open: r?.lift_open ?? null,
      lift_close: r?.lift_close ?? null,
      data_quality: r?.data_quality ?? null,
      passes: Array.isArray(r?.passes) ? r.passes : [],
      pass_season: r?.pass_season ?? idx?.pass_season ?? null,
      parking_status: r?.parking_status ?? null,
      endpoint: r?.endpoint ?? (r?.slug ? `https://drive.ski/api/v1/resorts/${r.slug}.json` : null),
    })),
    hubs: Array.isArray(idx?.hubs) ? idx.hubs : [],
    corridor_status_summary: isPlainObject(idx?.corridor_status_summary) ? idx.corridor_status_summary : {},
  };
}

async function executeCorridorStatus(safeArgs, { baseUrl, fetchImpl, timeoutMs }) {
  const filter = resolveMcpCorridor(safeArgs.corridor);
  let live;
  try {
    live = await fetchJson(baseUrl, 'api/v1/live.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
  } catch (err) {
    if (err?.httpStatus === 404) {
      live = await fetchJson(baseUrl, 'api/v1/corridor.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
    } else {
      throw err;
    }
  }
  const allCorridors = isPlainObject(live?.corridors) ? live.corridors : {};
  const corridors = filter ? (allCorridors[filter] ? { [filter]: allCorridors[filter] } : {}) : allCorridors;
  return {
    generated_at_utc: live?.generated_at_utc ?? null,
    local_time: live?.local_time ?? null,
    corridor_filter: filter,
    corridors,
    active_alerts: Array.isArray(live?.active_alerts) ? live.active_alerts : [],
    parking_vms: isPlainObject(live?.parking_vms) ? live.parking_vms : {},
  };
}

async function executeAccuracyReceipts(safeArgs, { baseUrl, fetchImpl, timeoutMs }) {
  const detail = resolveMcpEnum(safeArgs.detail, 'detail', VALID_DETAIL_MODES, 'summary');
  const limit = resolveMcpLimit(safeArgs.limit, detail === 'full' ? 50 : 5, 1, 50);
  const receipts = await fetchJson(baseUrl, 'api/v1/receipts.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });

  const rawGraded = Array.isArray(receipts?.graded_receipts) ? receipts.graded_receipts : [];
  const rawPending = Array.isArray(receipts?.pending_calls) ? receipts.pending_calls : [];
  const rawDaily = Array.isArray(receipts?.daily_summaries) ? receipts.daily_summaries : [];
  const rawHourlyPm = Array.isArray(receipts?.hourly_postmortems) ? receipts.hourly_postmortems : [];

  const baseOut = {
    generated_at_utc: receipts?.generated_at_utc ?? null,
    local_time: receipts?.local_time ?? null,
    detail,
    limit,
    total_graded_count: rawGraded.length,
    total_hourly_postmortem_count: rawHourlyPm.length,
    summary: isPlainObject(receipts?.summary) ? receipts.summary : {},
    horizon_summary: isPlainObject(receipts?.horizon_summary) ? receipts.horizon_summary : {},
    closure_scorecard: isPlainObject(receipts?.closure_scorecard) ? receipts.closure_scorecard : {},
    baseline_benchmark: isPlainObject(receipts?.baseline_benchmark) ? receipts.baseline_benchmark : null,
    self_improvement: isPlainObject(receipts?.self_improvement) ? receipts.self_improvement : null,
  };

  if (detail === 'full') {
    return {
      ...baseOut,
      daily_summaries: rawDaily,
      pending_calls: rawPending,
      graded_receipts: rawGraded.slice(0, limit),
      hourly_postmortems: rawHourlyPm.slice(0, limit),
    };
  }

  const rawSi = isPlainObject(receipts?.self_improvement) ? receipts.self_improvement : null;
  const summarySi = rawSi
    ? {
        model_rev: rawSi.model_rev ?? null,
        cal_rev: rawSi.loop1_calibration?.cal_rev ?? null,
        open_structural_issues: rawSi.loop2_triage?.open_structural_issues ?? 0,
      }
    : null;

  return {
    ...baseOut,
    self_improvement: summarySi,
    daily_summaries: rawDaily.slice(0, limit).map((d) => ({
      date: d?.date ?? null,
      label: d?.label ?? null,
      sentence: d?.sentence ?? null,
    })),
    pending_calls: rawPending.slice(0, limit).map((p) => ({
      target_date: p?.target_date ?? null,
      label: p?.label ?? null,
      best_window: p?.best_window ?? null,
      predicted_trunk_human: p?.predicted_trunk_human ?? null,
      confidence: Number.isFinite(p?.confidence) ? p.confidence : null,
      verdict: p?.verdict ?? null,
    })),
    graded_receipts: rawGraded.slice(0, limit).map((g) => ({
      target_date: g?.target_date ?? null,
      label: g?.label ?? null,
      horizon: g?.horizon ?? null,
      best_window: g?.best_window ?? null,
      predicted_trunk_human: g?.predicted_trunk_human ?? null,
      actual_trunk_human: g?.actual_trunk_human ?? null,
      error_min: Number.isFinite(g?.error_min) ? g.error_min : null,
      hit_within_15m: typeof g?.hit_within_15m === 'boolean' ? g.hit_within_15m : null,
      predicted_closed: Boolean(g?.predicted_closed),
      actual_closed: Boolean(g?.actual_closed),
      confidence: Number.isFinite(g?.confidence) ? g.confidence : null,
      cause_code: g?.postmortem?.cause_code ?? null,
    })),
  };
}

async function executeSkiDeparture(safeArgs, { baseUrl, fetchImpl, timeoutMs, nowMs }) {
  const slug = resolveMcpResortSlug(safeArgs.resort);
  if (!slug) {
    throw new Error('Unknown resort. Valid slugs: breck, keystone, copper, vail, bc, abasin, loveland, wp, eldora, steamboat.');
  }
  const dirResolved = resolveMcpDirection(safeArgs.direction);
  const arriveByHour = resolveMcpArriveBy(safeArgs.arrive_by);
  const confidenceLevel = resolveMcpEnum(safeArgs.confidence_level, 'confidence_level', VALID_CONFIDENCE_LEVELS, 'typical');
  const timeOfDay = resolveMcpEnum(safeArgs.time_of_day, 'time_of_day', VALID_TIME_OF_DAY, 'ski_day');

  const fastOrigin = tryResolveOriginWithoutPlaces(safeArgs.origin);
  const [resortFeed, feeders, places] = await Promise.all([
    fetchJson(baseUrl, `api/v1/resorts/${slug}.json`, fetchImpl, { timeoutMs, cacheTtlS: 120 }),
    fetchJson(baseUrl, 'api/v1/feeders.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }).catch(() => null),
    fastOrigin.resolved
      ? Promise.resolve(null)
      : fetchJson(baseUrl, 'api/v1/places.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }).catch(() => null),
  ]);

  const hasDays =
    (Array.isArray(resortFeed?.route_days) && resortFeed.route_days.length > 0) ||
    Boolean(resortFeed?.summaries?.today?.date || resortFeed?.summaries?.tomorrow?.date);
  if (!resortFeed?.resort || !hasDays) {
    throw new Error(`Unable to build departure model for ${slug}`);
  }

  const validDates = buildDayOptions(resortFeed).map((d) => d.date).filter(Boolean);
  const dateResolved = resolveMcpDate(safeArgs.date, resortFeed.local_time || '', validDates);
  const originResolved = fastOrigin.resolved
    ? { geohash: fastOrigin.geohash, fallback: fastOrigin.fallback, note: fastOrigin.note }
    : resolveOriginToGeohash(safeArgs.origin, places);

  const vm = buildTripViewModel({
    resortFeed,
    feeders,
    geohash: originResolved.geohash,
    dir: dirResolved.dir,
    dateIso: dateResolved.dateIso,
    timeOfDay,
  });
  if (!vm) throw new Error(`Unable to build departure model for ${slug}`);

  const hourlyList = Array.isArray(vm.hourly) ? vm.hourly : [];
  const bestPt = vm.bestHour !== null ? hourlyList.find((h) => h.hour === vm.bestHour) || null : null;
  const freshness = resolveFeedFreshness({ generatedAtUtc: vm.generatedAtUtc, localTime: vm.localTime, nowMs });
  const arriveByRecommendation =
    arriveByHour !== null ? solveArriveBy(hourlyList, { arriveByHour, confidenceLevel }) : null;

  return {
    generated_at_utc: vm.generatedAtUtc || null,
    local_time: vm.localTime || null,
    feed_age_s: freshness.ageS,
    is_stale: Boolean(freshness.isStale),
    origin: {
      label: vm.origin.displayLabel,
      zone_geohash: vm.origin.geohash,
      hub_id: vm.origin.hubId,
    },
    origin_fallback: originResolved.fallback,
    origin_note: originResolved.note,
    resort: {
      slug: vm.resort.slug,
      name: vm.resort.name,
      short: vm.resort.short,
      corridor_id: vm.resort.corridorId ?? null,
      passes: Array.isArray(vm.resort.passes) ? vm.resort.passes : [],
      pass_season: vm.resort.passSeason ?? null,
      data_quality: vm.resort.dataQuality,
      public_telemetry_sources: Array.isArray(vm.resort.publicTelemetrySources)
        ? vm.resort.publicTelemetrySources
        : [],
      caveat: vm.resort.caveat || '',
      escape_note: vm.resort.escapeNote || '',
      lift_open: vm.resort.liftOpen || '',
      lift_close: vm.resort.liftClose || '',
      has_evening_town: Boolean(vm.resort.hasEveningTown),
    },
    date: vm.date?.date ?? null,
    day_label: vm.date?.shortLabel ?? null,
    valid_dates: validDates,
    date_fallback: dateResolved.fallback,
    date_note: dateResolved.note,
    direction: dirResolved.dir,
    direction_fallback: dirResolved.fallback,
    direction_note: dirResolved.note,
    time_of_day: timeOfDay,
    verdict: vm.verdict,
    past_window: Boolean(vm.pastWindow),
    best_hour: Number.isFinite(vm.bestHour) ? Math.round(vm.bestHour) : null,
    best_duration_s: Number.isFinite(bestPt?.durationS) ? Math.round(bestPt.durationS) : null,
    best_duration_human: bestPt?.durationHuman || null,
    recommended_route: vm.recommendedRoute || '',
    alt_route: vm.altRoute || null,
    alt_delta_min: Number.isFinite(vm.altDeltaMin) ? Math.round(vm.altDeltaMin) : null,
    reason: vm.reason || '',
    alert_headline: vm.alertHeadline || '',
    alert_tone: vm.alertTone || 'none',
    confidence_pct: Math.round(vm.confidencePct ?? 50),
    adaptive_mode: vm.adaptiveMode,
    arrive_by_recommendation: arriveByRecommendation,
    golden_windows: (vm.goldenWindows || []).map((w) => ({
      kind: w.kind,
      label: w.label,
      start_hour: w.startHr,
      end_hour: w.endHr,
      peak_hour: w.peakHr,
      start_clock: formatDecimalClock(w.startHr),
      end_clock: formatDecimalClock(w.endHr),
    })),
    candidates_at_best_hour: (bestPt?.candidates || []).map((c) => ({
      route: c.route,
      duration_s: Math.round(c.totalS),
      duration_human: c.durationHuman,
      delta_min: Math.round(c.deltaMin ?? 0),
      closed: Boolean(c.closed),
    })),
    strategy_options: (vm.strategyOptions || []).map((s) => ({
      key: s.key,
      label: s.label,
      hour: Number.isFinite(s.hour) ? Math.round(s.hour) : null,
      window: s.window || '',
      duration_human: s.durationHuman || '',
      delay_min: Math.round(s.delayMin ?? 0),
      route: s.route || '',
      saves_min: Number.isFinite(s.savesMin) ? Math.round(s.savesMin) : null,
    })),
    traction_law_summary: vm.liveCorridor?.traction_law_summary ?? null,
    chain_law_summary: vm.liveCorridor?.chain_law_summary ?? null,
    mexl_status: vm.liveCorridor?.mexl_status ?? null,
    parking: vm.resort.parking ?? null,
    active_alerts: compactAlerts(vm.activeAlerts),
    live_corridor: compactLiveCorridor(vm.liveCorridor),
    live_routes: compactLiveRoutes(vm.liveRoutes),
    hourly: hourlyList.map((h) => {
      const { lowS, highS } = bandBounds(h);
      return {
        hour: Math.round(h.hour),
        label: h.label,
        duration_s: Math.round(h.durationS),
        duration_human: h.durationHuman,
        low_s: lowS,
        high_s: highS,
        up_bound_min: Number.isFinite(h.upBoundMin) ? Math.round(h.upBoundMin) : 0,
        down_bound_min: Number.isFinite(h.dnBoundMin) ? Math.round(h.dnBoundMin) : 0,
        delay_min: Math.round(h.delayMin ?? 0),
        reliability_tier: resolveReliabilityTier(h.rel, h.confidence ?? vm.confidencePct),
        route: h.route || '',
        status: h.status || 'OPEN',
        closed: Boolean(h.closed),
        snow_mm_h: Number.isFinite(h.snowMmH) ? h.snowMmH : 0,
        temp_c: Number.isFinite(h.tempC) ? h.tempC : null,
        reason: h.reason || '',
        delay_attribution: h.attr ? { traffic_min: h.attr.t, weather_min: h.attr.w, live_min: h.attr.l } : null,
        actual_s: Number.isFinite(h.actualS) ? Math.round(h.actualS) : null,
        past: Boolean(h.past),
      };
    }),
    short_url: buildShortUrl(slug, dirResolved.dir, vm.origin.geohash, vm.date?.date || null, vm.date?.key === 'outlook'),
  };
}

export async function executeTool(
  name,
  args = {},
  { baseUrl = 'https://drive.ski', fetchImpl = fetch, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS, nowMs = Date.now() } = {},
) {
  const safeArgs = isPlainObject(args) ? args : {};
  const ctx = { baseUrl, fetchImpl, timeoutMs, nowMs };
  if (name === 'list_resorts') return executeListResorts(ctx);
  if (name === 'get_corridor_status') return executeCorridorStatus(safeArgs, ctx);
  if (name === 'get_accuracy_receipts') return executeAccuracyReceipts(safeArgs, ctx);
  if (name === 'get_ski_departure') return executeSkiDeparture(safeArgs, ctx);
  if (name === 'compare_resorts') return executeCompareResorts(safeArgs, ctx);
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
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
    if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
    if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
    if (method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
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
          content: [{ type: 'text', text: JSON.stringify(data) }],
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
