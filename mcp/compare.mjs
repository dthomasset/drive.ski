/**
 * drive.ski - Multi-Resort Comparison Solver (`compare_resorts`)
 *
 * Reads the compact Option 1 `/api/v1/compare.json` schema (hoisted
 * `resorts[slug].routes` + merged `wb`/`eb` tuple arrays) and solves
 * door-to-door multi-gateway rankings using `/api/v1/feeders.json`.
 */

import {
  computeAsymmetricUncertaintyBands,
  formatDecimalClock,
  formatDurationHuman,
  interpFeeders,
  resolveOriginZone,
  solveArriveBy,
  solveRouteSlotsForWindow,
} from '../js/view_model.js';
import {
  VALID_CONFIDENCE_LEVELS,
  VALID_PASSES,
  VALID_SORT_BY,
  VALID_TIME_OF_DAY,
  bandBounds,
  buildShortUrl,
  isPlainObject,
  resolveMcpArriveBy,
  resolveMcpDate,
  resolveMcpDirection,
  resolveMcpEnum,
  resolveMcpResortSlug,
  resolveOriginToGeohash,
  tryResolveOriginWithoutPlaces,
} from './args.mjs';
import { DEFAULT_UPSTREAM_TIMEOUT_MS, fetchJson } from './http.mjs';

const WB_SKI_MAX_HOUR = 11;
const EB_TOWN_SKI_MAX_HOUR = 19;
const EB_DAY_SKI_MAX_HOUR = 16;

function tupleToHourRow(row) {
  const dMin = Number.isFinite(row[4]) ? row[4] : 0;
  const closed = Boolean(row[5]);
  return {
    h: Math.round(row[0]),
    m_s: row[1],
    lo_s: Number.isFinite(row[2]) ? row[2] : row[1],
    hi_s: Number.isFinite(row[3]) ? row[3] : row[1],
    d_m: dMin,
    st: closed ? 'CLOSED' : dMin >= 30 ? 'CONGESTED' : dMin >= 10 ? 'SLOW' : 'OPEN',
    cl: closed,
    cf: Number.isFinite(row[6]) ? row[6] : 50,
    past: Boolean(row[7]),
  };
}

function splitMergedDirBlock(rawBlock, routesMap, skiMaxHour) {
  if (!isPlainObject(rawBlock)) return { base: null, ext: null };
  const base = {};
  const ext = {};
  for (const [gwId, gwVal] of Object.entries(rawBlock)) {
    const rawTuples = Array.isArray(gwVal) ? gwVal : Array.isArray(gwVal?.h) ? gwVal.h : null;
    if (!rawTuples) continue;
    const route = String(
      (isPlainObject(routesMap) && routesMap[gwId]) ||
        (!Array.isArray(gwVal) && (gwVal?.r || gwVal?.route)) ||
        gwId,
    );
    const distM = !Array.isArray(gwVal) && Number.isFinite(gwVal?.dist_m) ? gwVal.dist_m : 0;
    const baseHours = [];
    const extHours = [];
    for (const tuple of rawTuples) {
      if (!Array.isArray(tuple) || tuple.length < 4 || !Number.isFinite(tuple[0]) || !Number.isFinite(tuple[1])) {
        continue;
      }
      const row = tupleToHourRow(tuple);
      if (row.h <= skiMaxHour) baseHours.push(row);
      else extHours.push(row);
    }
    if (baseHours.length > 0) base[gwId] = { route, dist_m: distM, hours: baseHours };
    if (extHours.length > 0) ext[gwId] = { route, dist_m: distM, hours: extHours };
  }
  return {
    base: Object.keys(base).length > 0 ? base : null,
    ext: Object.keys(ext).length > 0 ? ext : null,
  };
}

function mergeOptionalBlock(primary, fallback) {
  if (!primary) return fallback;
  if (!fallback) return primary;
  return { ...fallback, ...primary };
}

export function unpackCompareResortDay(dayObj, resortDayRaw, resortMeta = {}) {
  if (!isPlainObject(resortDayRaw)) return null;
  const routesMap = resortMeta?.routes || {};
  const wbSplit = splitMergedDirBlock(resortDayRaw.wb, routesMap, WB_SKI_MAX_HOUR);
  const ebSkiMax = resortMeta?.has_evening_town ? EB_TOWN_SKI_MAX_HOUR : EB_DAY_SKI_MAX_HOUR;
  const ebSplit = splitMergedDirBlock(resortDayRaw.eb, routesMap, ebSkiMax);
  // Gracefully merge additive legacy wb_ext / eb_ext blocks if present.
  const wbExtLegacy = splitMergedDirBlock(resortDayRaw.wb_ext, routesMap, -1).ext;
  const ebExtLegacy = splitMergedDirBlock(resortDayRaw.eb_ext, routesMap, -1).ext;

  return {
    date: dayObj.date,
    day_label: dayObj.day_label,
    day_kind: dayObj.day_kind,
    horizon_days: dayObj.horizon_days ?? 0,
    is_holiday: Boolean(dayObj.is_holiday),
    wb: wbSplit.base,
    wb_ext: mergeOptionalBlock(wbSplit.ext, wbExtLegacy),
    eb: ebSplit.base,
    eb_ext: mergeOptionalBlock(ebSplit.ext, ebExtLegacy),
  };
}

export function solveCompareResortOnDay(
  slug,
  meta,
  dayObj,
  resortDayRaw,
  feederMap,
  localTime,
  { dir, timeOfDay, arriveByHour, confidenceLevel },
) {
  const unpacked = unpackCompareResortDay(dayObj, resortDayRaw, meta);
  const solved = unpacked
    ? solveRouteSlotsForWindow(unpacked, dir, feederMap, meta, localTime, timeOfDay)
    : null;
  if (!solved) {
    return { slug, meta, solved: null, hourly: [], bestPt: null, arriveByRec: null, pastWindow: true };
  }
  const hourly = computeAsymmetricUncertaintyBands(solved.hourly || [], {
    confidencePct: solved.confidencePct,
    dataQuality: meta.data_quality || 'high',
    horizonDays: dayObj.horizon_days ?? 0,
  });
  const bestPt = solved.bestHour !== null ? hourly.find((h) => h.hour === solved.bestHour) || null : null;
  const arriveByRec = arriveByHour !== null ? solveArriveBy(hourly, { arriveByHour, confidenceLevel }) : null;
  return {
    slug,
    meta,
    solved,
    hourly,
    bestPt,
    arriveByRec,
    pastWindow: Boolean(solved.pastWindow),
  };
}

export async function executeCompareResorts(
  safeArgs,
  { baseUrl = 'https://drive.ski', fetchImpl = fetch, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS } = {},
) {
  const dirResolved = resolveMcpDirection(safeArgs.direction);
  const passFilter = resolveMcpEnum(safeArgs.pass, 'pass', VALID_PASSES, null);
  const timeOfDay = resolveMcpEnum(safeArgs.time_of_day, 'time_of_day', VALID_TIME_OF_DAY, 'ski_day');
  const confidenceLevel = resolveMcpEnum(safeArgs.confidence_level, 'confidence_level', VALID_CONFIDENCE_LEVELS, 'typical');
  const sortBy = resolveMcpEnum(safeArgs.sort_by, 'sort_by', VALID_SORT_BY, 'duration');
  const arriveByHour = resolveMcpArriveBy(safeArgs.arrive_by);

  let resortFilter = null;
  if (safeArgs.resorts !== undefined && safeArgs.resorts !== null) {
    if (!Array.isArray(safeArgs.resorts)) {
      throw new Error('Invalid resorts: expected an array of resort slugs or names.');
    }
    const seen = new Set();
    resortFilter = [];
    for (const item of safeArgs.resorts) {
      const slug = resolveMcpResortSlug(item);
      if (!slug) {
        throw new Error('Unknown resort. Valid slugs: breck, keystone, copper, vail, bc, abasin, loveland, wp, eldora, steamboat.');
      }
      if (!seen.has(slug)) {
        seen.add(slug);
        resortFilter.push(slug);
      }
    }
  }

  const fastOrigin = tryResolveOriginWithoutPlaces(safeArgs.origin);
  const [compareFeed, feeders, places] = await Promise.all([
    fetchJson(baseUrl, 'api/v1/compare.json', fetchImpl, { timeoutMs, cacheTtlS: 120 }),
    fetchJson(baseUrl, 'api/v1/feeders.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }),
    fastOrigin.resolved
      ? Promise.resolve(null)
      : fetchJson(baseUrl, 'api/v1/places.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }).catch(() => null),
  ]);

  const resortMetaMap = isPlainObject(compareFeed?.resorts) ? compareFeed.resorts : {};
  const days = Array.isArray(compareFeed?.days) ? compareFeed.days : [];
  if (Object.keys(resortMetaMap).length === 0 || days.length === 0) {
    throw new Error('Unable to build resort comparison from compare feed.');
  }

  const validDates = Array.isArray(compareFeed.valid_dates) && compareFeed.valid_dates.length > 0
    ? compareFeed.valid_dates
    : days.map((d) => d.date).filter(Boolean);
  const dateResolved = resolveMcpDate(safeArgs.date, compareFeed.local_time || '', validDates);
  const originResolved = fastOrigin.resolved
    ? { geohash: fastOrigin.geohash, fallback: fastOrigin.fallback, note: fastOrigin.note }
    : resolveOriginToGeohash(safeArgs.origin, places);

  const originZone = resolveOriginZone(originResolved.geohash, feeders);
  const feederMap = interpFeeders(feeders, originZone.lat, originZone.lon);
  if (!feederMap) {
    throw new Error('Unable to interpolate Front Range feeder grid.');
  }

  let slugs = resortFilter ? resortFilter.filter((s) => Boolean(resortMetaMap[s])) : Object.keys(resortMetaMap);
  if (passFilter) {
    slugs = slugs.filter((s) => {
      const passes = Array.isArray(resortMetaMap[s]?.passes) ? resortMetaMap[s].passes : [];
      return passes.some((p) => String(p).toLowerCase() === passFilter);
    });
  }

  const solveOpts = { dir: dirResolved.dir, timeOfDay, arriveByHour, confidenceLevel };
  const day0Cache = new Map();
  let dayObj;
  if (dateResolved.dateIso) {
    dayObj = days.find((d) => d.date === dateResolved.dateIso) || days[0];
  } else {
    dayObj = days[0];
    if (days.length > 1 && slugs.length > 0) {
      let allPastToday = true;
      for (const s of slugs) {
        const probed = solveCompareResortOnDay(
          s,
          resortMetaMap[s],
          days[0],
          days[0].resorts?.[s],
          feederMap,
          compareFeed.local_time || '',
          solveOpts,
        );
        day0Cache.set(s, probed);
        if (!probed.pastWindow) allPastToday = false;
      }
      if (allPastToday) dayObj = days[1];
    }
  }
  const reuseDay0 = dayObj === days[0] && day0Cache.size > 0;

  const solvedRows = slugs.map((slug) => {
    const meta = resortMetaMap[slug];
    const res = reuseDay0 && day0Cache.has(slug)
      ? day0Cache.get(slug)
      : solveCompareResortOnDay(
          slug,
          meta,
          dayObj,
          dayObj.resorts?.[slug],
          feederMap,
          compareFeed.local_time || '',
          solveOpts,
        );
    const { solved, hourly, bestPt, arriveByRec } = res;
    const useArriveBy = Boolean(arriveByRec?.feasible);
    let refPt = bestPt;
    if (useArriveBy && Number.isFinite(arriveByRec.leave_by_hour) && hourly.length > 0) {
      refPt = hourly.reduce((a, b) =>
        Math.abs(b.hour - arriveByRec.leave_by_hour) < Math.abs(a.hour - arriveByRec.leave_by_hour) ? b : a,
      );
    }

    const bestDurS = useArriveBy
      ? arriveByRec.expected_duration_s
      : Number.isFinite(bestPt?.durationS)
        ? Math.round(bestPt.durationS)
        : null;
    const bestDurHuman = useArriveBy
      ? arriveByRec.expected_duration_human
      : bestPt?.durationHuman || (Number.isFinite(bestDurS) ? formatDurationHuman(bestDurS) : null);
    const { lowS, highS } = bandBounds(refPt);
    const delayMin = Number.isFinite(refPt?.delayMin) ? Math.round(refPt.delayMin) : null;
    const corridorRaw = meta.live_corridor_status;
    const corridorStatus =
      typeof corridorRaw === 'string'
        ? corridorRaw
        : isPlainObject(corridorRaw)
          ? corridorRaw[dirResolved.dir] ?? null
          : null;
    const isOpen = Boolean(solved && !solved.pastWindow && !bestPt?.closed);
    const tier = arriveByHour !== null ? (useArriveBy ? 0 : isOpen ? 1 : 2) : isOpen ? 0 : bestPt?.closed ? 1 : 2;

    return {
      _tier: tier,
      slug,
      name: String(meta.name || slug),
      passes: Array.isArray(meta.passes) ? meta.passes : [],
      verdict: solved?.verdict || 'WINDOW_PASSED',
      best_hour: Number.isFinite(solved?.bestHour) ? Math.round(solved.bestHour) : null,
      best_duration_s: bestDurS,
      best_duration_human: bestDurHuman,
      low_s: lowS,
      high_s: highS,
      delay_min: delayMin,
      recommended_route: (useArriveBy ? arriveByRec.route : solved?.recommendedRoute) || '',
      corridor_status: corridorStatus,
      parking_live_status: meta.parking_live_status ?? null,
      data_quality: String(meta.data_quality || 'high'),
      caveat: String(meta.caveat || ''),
      confidence_pct: Math.round(solved?.confidencePct ?? 50),
      arrive_by_leave_clock: arriveByRec?.feasible ? arriveByRec.leave_by_clock : null,
      short_url: buildShortUrl(slug, dirResolved.dir, originZone.geohash, dayObj.date, (dayObj.horizon_days ?? 0) >= 2),
    };
  });

  solvedRows.sort((a, b) => {
    if (a._tier !== b._tier) return a._tier - b._tier;
    const durA = Number.isFinite(a.best_duration_s) ? a.best_duration_s : Infinity;
    const durB = Number.isFinite(b.best_duration_s) ? b.best_duration_s : Infinity;
    if (sortBy === 'delay') {
      const delA = Number.isFinite(a.delay_min) ? a.delay_min : Infinity;
      const delB = Number.isFinite(b.delay_min) ? b.delay_min : Infinity;
      return delA !== delB ? delA - delB : durA - durB;
    }
    if (sortBy === 'confidence') {
      return a.confidence_pct !== b.confidence_pct ? b.confidence_pct - a.confidence_pct : durA - durB;
    }
    return durA - durB;
  });

  const ranked = solvedRows.map(({ _tier, ...row }, idx) => ({ rank: idx + 1, ...row }));

  return {
    generated_at_utc: compareFeed.generated_at_utc ?? null,
    local_time: compareFeed.local_time ?? null,
    pass_season: compareFeed.pass_season ?? null,
    origin: {
      label: originZone.displayLabel,
      zone_geohash: originZone.geohash,
      hub_id: originZone.hubId,
    },
    origin_fallback: originResolved.fallback,
    origin_note: originResolved.note,
    date: dayObj.date ?? null,
    day_label: dayObj.day_label ?? null,
    valid_dates: validDates,
    date_fallback: dateResolved.fallback,
    date_note: dateResolved.note,
    direction: dirResolved.dir,
    direction_fallback: dirResolved.fallback,
    direction_note: dirResolved.note,
    pass_filter: passFilter,
    time_of_day: timeOfDay,
    confidence_level: confidenceLevel,
    sort_by: sortBy,
    arrive_by: arriveByHour !== null ? formatDecimalClock(arriveByHour) : null,
    resort_count: ranked.length,
    resorts: ranked,
  };
}
