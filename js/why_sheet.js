/**
 * drive.ski - Visual "Why This Call" Sheet Builder
 *
 * Replaces flat key-value rows and contradictory corridor averages with:
 *   1. Per-zone live corridor ribbon cropped to the user's resort exit
 *   2. Highest-severity NWS alert + CDOT Traction/Chain law pills + weather
 *   3. Visual route comparison bars + tappable better-window Jump button
 */

import {
  formatDurationHuman,
  formatHourParts,
  formatSnowInHr,
  formatTempF,
  hasPrimaryClosureAtHour,
  isAlertActiveAtHour,
  resolveDetourNotice,
} from './view_model.js';

const I70_WEST_EXIT_MP = {
  wp: 232,
  loveland: 216,
  abasin: 216,
  keystone: 205,
  breck: 205,
  copper: 195,
  vail: 176,
  bc: 167,
};

const I70_EAST_GATEWAY_MP = 259;
const I70_US6_JUNCTION_MP = 244;
const US6_CLEAR_CREEK_LEN_MI = 12.0;

const ROUTE_DISPLAY_META = {
  g_us285_morrison: { corridorId: 'US-285', label: 'US-285 Hoosier', fromLabel: 'Morrison', midLabel: 'Hoosier Pass', toLabel: 'Breck' },
  g_us24_cos: { corridorId: 'US-24', label: 'US-24 Ute Pass', fromLabel: 'Manitou', midLabel: 'Woodland Park', toLabel: 'Hoosier Pass' },
  g_co119_boulder: { corridorId: 'CO-119', label: 'CO-119 Boulder Cyn', fromLabel: 'Boulder', midLabel: 'Nederland', toLabel: 'Eldora' },
  g_co72_arvada: { corridorId: 'CO-72', label: 'CO-72 Coal Creek', fromLabel: 'Arvada', midLabel: 'Coal Creek', toLabel: 'Nederland' },
  corridor_us40: { corridorId: 'US-40', label: 'US-40 Berthoud', fromLabel: 'Empire', midLabel: 'Berthoud Pass', toLabel: 'Winter Park' },
};

const I70_LANDMARKS = [
  [167, 'Avon'],
  [176, 'Vail'],
  [190, 'Vail Pass'],
  [195, 'Copper'],
  [205, 'Silverthorne'],
  [214, 'Eisenhower'],
  [228, 'Georgetown'],
  [232, 'Empire'],
  [240, 'Idaho Springs'],
  [244, 'US-6 Jct'],
  [247, 'Floyd Hill'],
  [252, 'El Rancho'],
  [259, 'C-470'],
];

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function nearestLandmark(mp) {
  let best = I70_LANDMARKS[0];
  let bestD = Infinity;
  for (const lm of I70_LANDMARKS) {
    const d = Math.abs(lm[0] - mp);
    if (d < bestD) {
      bestD = d;
      best = lm;
    }
  }
  return best[1];
}

function nameCorridorStretch(corridorId, mpLo, mpHi, dir) {
  if (corridorId !== 'I-70') {
    return `${corridorId} MP ${Math.round(mpLo)}-${Math.round(mpHi)}`;
  }
  const mid = (mpLo + mpHi) / 2;
  if (mpHi - mpLo <= 4) {
    return nearestLandmark(mid);
  }
  const startName = nearestLandmark(dir === 'wb' ? mpHi : mpLo);
  const endName = nearestLandmark(dir === 'wb' ? mpLo : mpHi);
  return startName === endName ? startName : `${startName} → ${endName}`;
}

function normalizeStatus(st) {
  const s = String(st || '').toUpperCase();
  if (s === 'CLOSED') return 'CLOSED';
  if (s === 'STOPPED') return 'STOPPED';
  if (s === 'SLOW' || s === 'CONGESTED') return 'SLOW';
  if (s === 'FLOWING' || s === 'OPEN') return 'FLOWING';
  if (s === 'UNMEASURED') return 'UNMEASURED';
  return 'NO_DATA';
}

function segToneClass(status) {
  if (status === 'CLOSED' || status === 'STOPPED') return 'stop';
  if (status === 'SLOW') return 'slow';
  if (status === 'FLOWING') return 'flow';
  return 'muted';
}

function formatRouteSpeedText(status, meanMph, minMph) {
  if (status === 'CLOSED') return 'Closed';
  if (status === 'STOPPED') return 'Standstill';
  if (status === 'UNMEASURED' || status === 'NO_DATA') return 'No live speed';
  const meanOk = Number.isFinite(meanMph);
  const minOk = Number.isFinite(minMph);
  if (status === 'SLOW') {
    if (minOk && meanOk && meanMph - minMph >= 5) return `${Math.round(minMph)}-${Math.round(meanMph)} mph`;
    return meanOk ? `${Math.round(meanMph)} mph slow` : 'Slow';
  }
  return meanOk ? `${Math.round(meanMph)} mph flowing` : 'Flowing';
}

function resolveExplicitRouteKey(activePt) {
  if (!activePt) return null;
  const gw = String(activePt.gateway || '');
  if (gw === 'g_us40_berthoud') return 'corridor_us40';
  if (gw) return gw;
  const route = String(activePt.route || '');
  const short = String(activePt.routeShort || '');
  if (route === 'US-6 Clear Creek' || short === 'US-6') return 'g_us6_golden';
  if (route === 'I-70 Floyd Hill' || short === 'I-70') return 'g_i70_morrison';
  if (route === 'US-285 Hoosier' || short === 'US-285') return 'g_us285_morrison';
  if (route === 'US-24 Ute Pass' || short === 'US-24') return 'g_us24_cos';
  if (route === 'CO-119 Boulder Cyn' || short === 'CO-119') return 'g_co119_boulder';
  if (route === 'CO-72 Coal Creek' || short === 'CO-72') return 'g_co72_arvada';
  if (route === 'US-40 Berthoud' || short === 'US-40') return 'corridor_us40';
  return null;
}

function resolveRouteKey(activePt, resort) {
  const explicit = resolveExplicitRouteKey(activePt);
  if (explicit) return explicit;
  if (resort?.corridorId === 'CO-119') return 'g_co119_boulder';
  if (resort?.corridorId === 'US-40') return 'corridor_us40';
  return 'g_i70_morrison';
}

function formatFreshAge(freshnessS) {
  if (!Number.isFinite(freshnessS)) return 'Live';
  if (freshnessS < 60) return 'Just now';
  return `${Math.round(freshnessS / 60)}m ago`;
}

const PUBLIC_SOURCE_LABELS = {
  live_cam_cv: 'Cam CV',
  transit_probe: 'Transit',
  plow_probe: 'Plow',
  cdot_radar: 'Radar',
};

function formatLiveSourceFreshLabel(liveRoute, fallbackFreshnessS) {
  const freshTxt = formatFreshAge(liveRoute?.freshness_s ?? fallbackFreshnessS);
  const tiers = Array.isArray(liveRoute?.source_tiers) && liveRoute.source_tiers.length > 0
    ? liveRoute.source_tiers
    : (liveRoute?.source && liveRoute.source !== 'unmeasured' && liveRoute.source !== 'cdot_radar'
      ? String(liveRoute.source).split('+')
      : []);
  const labels = tiers.map((t) => PUBLIC_SOURCE_LABELS[t]).filter(Boolean);
  return labels.length > 0 ? `${labels.join(' + ')} · ${freshTxt}` : freshTxt;
}

function minFreshnessS(...vals) {
  const valid = vals.filter((v) => Number.isFinite(v));
  return valid.length > 0 ? Math.min(...valid) : null;
}

function corridorClipBounds(resort, maxMpOverride = null) {
  const isI70 = (resort?.corridorId || 'I-70') === 'I-70';
  return {
    isI70,
    clipLo: isI70 ? (I70_WEST_EXIT_MP[resort?.slug] ?? 205) : -Infinity,
    clipHi: isI70 ? (maxMpOverride ?? I70_EAST_GATEWAY_MP) : Infinity,
  };
}

function clipInterval(a, b, clipLo, clipHi) {
  const rawLo = Math.min(Number(a), Number(b));
  const rawHi = Math.max(Number(a), Number(b));
  if (!Number.isFinite(rawLo) || !Number.isFinite(rawHi)) return null;
  if (rawHi < clipLo || rawLo > clipHi) return null;
  return [Math.max(clipLo, rawLo), Math.min(clipHi, rawHi)];
}

function mergeIntervals(items) {
  if (items.length <= 1) return items;
  const sorted = items.slice().sort((a, b) => a.mpLo - b.mpLo);
  const merged = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    if (cur.mpLo <= prev.mpHi + 0.05) {
      prev.mpHi = Math.max(prev.mpHi, cur.mpHi);
      if (cur.status === 'CLOSED') prev.status = 'CLOSED';
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function buildRadarCorridorSlice(liveDir, resort, dir, maxMpOverride = null) {
  if (!liveDir) return null;
  const corridorId = resort?.corridorId || 'I-70';
  const cov = Number(liveDir.coverage_pct ?? 0);
  const hasClosure = Boolean(liveDir.has_closure);

  if (cov <= 0 && !hasClosure && !(liveDir.blocked_stretches || []).length) {
    return null;
  }

  const { isI70, clipLo, clipHi } = corridorClipBounds(resort, maxMpOverride);

  const raw = [];
  for (const s of liveDir.worst_stretches || []) {
    if (s.provenance === 'NO_DATA') continue;
    const clipped = clipInterval(s.mp_from, s.mp_to, clipLo, clipHi);
    if (!clipped || clipped[1] - clipped[0] < 0.3) continue;
    raw.push({
      mpLo: clipped[0],
      mpHi: clipped[1],
      status: normalizeStatus(s.status),
      meanMph: Number.isFinite(s.mean_speed_mph) ? Math.round(s.mean_speed_mph) : null,
      minMph: Number.isFinite(s.min_speed_mph) ? Math.round(s.min_speed_mph) : null,
    });
  }

  const rawBlocked = [];
  for (const b of liveDir.blocked_stretches || []) {
    const clipped = clipInterval(b.mp_from, b.mp_to, clipLo, clipHi);
    if (!clipped || clipped[1] - clipped[0] < 0.3) continue;
    rawBlocked.push({
      mpLo: clipped[0],
      mpHi: clipped[1],
      status: hasClosure ? 'CLOSED' : 'STOPPED',
      meanMph: 0,
      minMph: 0,
    });
  }
  const blocked = mergeIntervals(rawBlocked);

  let pieces = raw;
  for (const blk of blocked) {
    const next = [];
    for (const p of pieces) {
      if (p.mpHi <= blk.mpLo || p.mpLo >= blk.mpHi) {
        next.push(p);
      } else {
        if (p.mpLo < blk.mpLo - 0.2) next.push({ ...p, mpHi: blk.mpLo });
        if (p.mpHi > blk.mpHi + 0.2) next.push({ ...p, mpLo: blk.mpHi });
      }
    }
    pieces = next;
  }

  const all = [...pieces, ...blocked].filter((s) => s.status !== 'NO_DATA');
  if (all.length === 0) return null;

  all.sort((a, b) => (dir === 'wb' ? b.mpHi - a.mpHi : a.mpLo - b.mpLo));

  const ribbon = all.map((s) => ({
    ...s,
    lenMi: Math.max(0.1, s.mpHi - s.mpLo),
  }));

  // Pick up to 3 high-signal zone highlights: stopped/closed first, longest slow, longest flowing
  const bad = all.filter((s) => s.status === 'CLOSED' || s.status === 'STOPPED');
  const slow = all.filter((s) => s.status === 'SLOW').sort((a, b) => (b.mpHi - b.mpLo) - (a.mpHi - a.mpLo));
  const flow = all.filter((s) => s.status === 'FLOWING').sort((a, b) => (b.mpHi - b.mpLo) - (a.mpHi - a.mpLo));

  const picked = [];
  if (bad.length > 0) picked.push(bad[0]);
  if (slow.length > 0) picked.push(slow[0]);
  if (slow.length > 1 && picked.length < 2) picked.push(slow[1]);
  if (flow.length > 0 && picked.length < 3) picked.push(flow[0]);

  const highlights = picked.map((s) => ({
    label: nameCorridorStretch(corridorId, s.mpLo, s.mpHi, dir),
    mpRange: `MP ${Math.round(s.mpLo)}-${Math.round(s.mpHi)}`,
    status: s.status,
    speedText: formatRouteSpeedText(s.status, s.meanMph, s.minMph),
  }));

  const minMp = Math.min(...all.map((s) => s.mpLo));
  const maxMp = Math.max(...all.map((s) => s.mpHi));
  return { isI70, corridorId, minMp, maxMp, ribbon, highlights };
}

function synthesizeUnmeasuredMessage(liveRoute, resort, activePt, fallbackLiveDir) {
  const parts = [(liveRoute?.incidents || []).length > 0 ? 'Open · incident active' : 'Open (no closures)'];
  const cond = formatRoadCondition(liveRoute?.road_condition || fallbackLiveDir?.road_condition);
  if (cond) parts.push(cond.text);
  parts.push(
    /spillover/i.test(activePt?.note || '')
      ? 'I-70 spillover factored in'
      : /historical_counts/.test(resort?.trafficModel || '')
        ? 'est. from traffic counts & weather'
        : 'baseline time + live weather/closures',
  );
  return parts.join(' · ');
}

function buildStandaloneRouteSegments(liveRoute, routeKey, resort, dir, fallbackLiveDir, activePt) {
  const meta = ROUTE_DISPLAY_META[routeKey];
  if (!meta) return null;

  if (liveRoute && (liveRoute.measured || liveRoute.has_closure)) {
    const routeLabel = liveRoute.label || meta.label;
    const fromLbl = liveRoute.from_label || meta.fromLabel;
    const toLbl = liveRoute.to_label || meta.toLabel;
    const midLbl = liveRoute.mid_label ?? meta.midLabel;
    const stations = Array.isArray(liveRoute.stations) ? liveRoute.stations : [];
    const routeStatus = liveRoute.has_closure ? 'CLOSED' : normalizeStatus(liveRoute.status);

    let ribbon;
    if (stations.length > 0) {
      const segLen = Number((10 / stations.length).toFixed(2));
      const anyStationClosed = stations.some((s) => normalizeStatus(s.status) === 'CLOSED');
      ribbon = stations.map((s) => ({
        status: liveRoute.has_closure && !anyStationClosed ? 'CLOSED' : normalizeStatus(s.status),
        lenMi: segLen,
        label: s.label,
        mp: s.mp,
        meanMph: Number.isFinite(s.mph) ? Math.round(s.mph) : null,
        minMph: Number.isFinite(s.mph) ? Math.round(s.mph) : null,
      }));
    } else {
      ribbon = [{
        status: routeStatus,
        lenMi: 10,
        label: routeLabel,
        meanMph: Number.isFinite(liveRoute.mean_mph) ? Math.round(liveRoute.mean_mph) : null,
        minMph: Number.isFinite(liveRoute.min_mph) ? Math.round(liveRoute.min_mph) : null,
      }];
    }

    const highlights = [];
    const bad = stations.filter((s) => {
      const st = normalizeStatus(s.status);
      return st === 'CLOSED' || st === 'STOPPED';
    });
    const slow = stations
      .filter((s) => normalizeStatus(s.status) === 'SLOW')
      .sort((a, b) => (a.mph ?? 99) - (b.mph ?? 99));
    const flow = stations.filter((s) => normalizeStatus(s.status) === 'FLOWING');

    if (bad.length > 0 || slow.length > 0) {
      if (bad.length > 0) {
        const s = bad[0];
        const st = normalizeStatus(s.status);
        highlights.push({
          label: s.label,
          mpRange: Number.isFinite(s.mp) ? `MP ${Math.round(s.mp)}` : '',
          status: st,
          speedText: formatRouteSpeedText(st, s.mph, s.mph),
        });
      }
      if (slow.length > 0) {
        const s = slow[0];
        highlights.push({
          label: s.label,
          mpRange: Number.isFinite(s.mp) ? `MP ${Math.round(s.mp)}` : '',
          status: 'SLOW',
          speedText: formatRouteSpeedText('SLOW', s.mph, s.mph),
        });
      }
      if (slow.length > 1 && highlights.length < 2) {
        const s = slow[1];
        highlights.push({
          label: s.label,
          mpRange: Number.isFinite(s.mp) ? `MP ${Math.round(s.mp)}` : '',
          status: 'SLOW',
          speedText: formatRouteSpeedText('SLOW', s.mph, s.mph),
        });
      }
      if (flow.length > 0 && highlights.length < 3) {
        const avgFlow = Math.round(flow.reduce((acc, s) => acc + (Number(s.mph) || 0), 0) / flow.length);
        highlights.push({
          label: flow.length === 1 ? flow[0].label : `Other ${meta.corridorId} stretches`,
          mpRange: flow.length === 1 && Number.isFinite(flow[0].mp) ? `MP ${Math.round(flow[0].mp)}` : '',
          status: 'FLOWING',
          speedText: formatRouteSpeedText('FLOWING', avgFlow, avgFlow),
        });
      }
    } else {
      highlights.push({
        label: routeLabel,
        mpRange: dir === 'wb' ? `${fromLbl} → ${toLbl}` : `${toLbl} → ${fromLbl}`,
        status: routeStatus,
        speedText: formatRouteSpeedText(routeStatus, liveRoute.mean_mph, liveRoute.min_mph),
      });
    }

    const destName = resort?.short || toLbl;
    return {
      unmeasured: false,
      corridorId: meta.corridorId,
      routeKey,
      title: dir === 'wb' ? `Live ${routeLabel} to ${destName}` : `Live ${routeLabel} from ${destName}`,
      dirLabel: dir === 'wb' ? 'Westbound' : 'Eastbound',
      freshLabel: formatLiveSourceFreshLabel(liveRoute, fallbackLiveDir?.freshness_s),
      leftLabel: dir === 'wb' ? fromLbl : toLbl,
      midLabel: midLbl,
      rightLabel: dir === 'wb' ? toLbl : fromLbl,
      ribbon,
      highlights,
    };
  }

  if (fallbackLiveDir && resort?.corridorId === meta.corridorId) {
    const slice = buildRadarCorridorSlice(fallbackLiveDir, resort, dir);
    if (slice) {
      const eastEnd = `MP ${Math.round(slice.maxMp)}`;
      const westEnd = `MP ${Math.round(slice.minMp)}`;
      return {
        unmeasured: false,
        corridorId: meta.corridorId,
        routeKey,
        dirLabel: dir === 'wb' ? 'Westbound' : 'Eastbound',
        freshLabel: formatFreshAge(fallbackLiveDir.freshness_s),
        leftLabel: dir === 'wb' ? eastEnd : westEnd,
        midLabel: '',
        rightLabel: dir === 'wb' ? westEnd : eastEnd,
        ribbon: slice.ribbon,
        highlights: slice.highlights,
      };
    }
  }

  return {
    unmeasured: true,
    corridorId: meta.corridorId,
    routeKey,
    title: `Live ${meta.label}`,
    freshLabel: formatFreshAge(liveRoute?.freshness_s ?? fallbackLiveDir?.freshness_s),
    message: synthesizeUnmeasuredMessage(liveRoute, resort, activePt, fallbackLiveDir),
    ribbon: [],
    highlights: [],
  };
}

function buildI70FallbackSlice(liveDir, resort, dir, maxMp) {
  if (Number(liveDir?.coverage_pct ?? 0) <= 0) return null;
  const { isI70, clipLo, clipHi } = corridorClipBounds(resort, maxMp);
  const rawStatus = normalizeStatus(liveDir.status);
  if (rawStatus === 'NO_DATA') return null;
  const meanMph = Number.isFinite(liveDir.mean_mph) ? Math.round(liveDir.mean_mph) : null;
  const status = rawStatus === 'SLOW' && meanMph !== null && meanMph >= 50 ? 'FLOWING' : rawStatus;
  const lenMi = Math.max(1, clipHi - clipLo);
  return {
    isI70, corridorId: 'I-70', minMp: clipLo, maxMp: clipHi,
    ribbon: [{ mpLo: clipLo, mpHi: clipHi, status, meanMph, minMph: meanMph, lenMi }],
    highlights: [{
      label: nameCorridorStretch('I-70', clipLo, clipHi, dir),
      mpRange: `MP ${Math.round(clipLo)}-${Math.round(clipHi)}`,
      status, speedText: formatRouteSpeedText(status, meanMph, meanMph),
    }],
  };
}

function buildUs6PlusI70Segments(liveDir, resort, dir, liveUs6, activePt) {
  const destName = resort?.short || 'Resort';
  const dirTitle = dir === 'wb' ? `Live US-6 → I-70 to ${destName}` : `Live I-70 → US-6 from ${destName}`;
  const us6Measured = Boolean(liveUs6 && (liveUs6.measured || liveUs6.has_closure));
  const us6MpRange = dir === 'wb' ? 'Golden → Exit 244' : 'Exit 244 → Golden';
  let us6Ribbon;
  let us6Highlight;
  if (us6Measured) {
    const us6Status = liveUs6.has_closure ? 'CLOSED' : normalizeStatus(liveUs6.status);
    const stations = Array.isArray(liveUs6.stations) ? liveUs6.stations : [];
    const perLen = stations.length > 0 ? Number((US6_CLEAR_CREEK_LEN_MI / stations.length).toFixed(2)) : US6_CLEAR_CREEK_LEN_MI;
    const anyClosed = stations.some((s) => normalizeStatus(s.status) === 'CLOSED');
    us6Ribbon = stations.length > 0
      ? stations.map((s) => ({ status: liveUs6.has_closure && !anyClosed ? 'CLOSED' : normalizeStatus(s.status), lenMi: perLen, isUs6: true, label: s.label, mp: s.mp }))
      : [{ status: us6Status, lenMi: US6_CLEAR_CREEK_LEN_MI, isUs6: true }];
    us6Highlight = { label: 'US-6 Clear Creek', mpRange: us6MpRange, status: us6Status, speedText: formatRouteSpeedText(us6Status, liveUs6.mean_mph, liveUs6.min_mph) };
  } else {
    const us6Cond = formatRoadCondition(liveUs6?.road_condition);
    const us6SpeedText = /spillover/i.test(activePt?.note || '')
      ? 'Open · I-70 spillover'
      : (liveUs6?.incidents || []).length > 0 ? 'Open · incident active' : us6Cond ? `Open · ${us6Cond.text}` : 'Open · modeled';
    us6Ribbon = [{ status: 'UNMEASURED', lenMi: US6_CLEAR_CREEK_LEN_MI, isUs6: true }];
    us6Highlight = { label: 'US-6 Clear Creek', mpRange: us6MpRange, status: 'UNMEASURED', speedText: us6SpeedText };
  }

  const i70Slice = buildRadarCorridorSlice(liveDir, resort, dir, I70_US6_JUNCTION_MP) || buildI70FallbackSlice(liveDir, resort, dir, I70_US6_JUNCTION_MP);
  if (!i70Slice && !us6Measured) {
    return {
      unmeasured: true, corridorId: 'US-6', routeKey: 'g_us6_golden', title: dirTitle,
      freshLabel: formatFreshAge(liveDir?.freshness_s),
      message: synthesizeUnmeasuredMessage(liveUs6, resort, activePt, liveDir), ribbon: [], highlights: [],
    };
  }
  const i70Ribbon = i70Slice ? i70Slice.ribbon : [];
  const i70Highlights = i70Slice ? i70Slice.highlights.slice(0, 2) : [];
  const westEnd = i70Slice ? `${nearestLandmark(i70Slice.minMp)} (MP ${Math.round(i70Slice.minMp)})` : 'US-6 Jct (MP 244)';
  const eastEnd = 'Golden (US-6)';
  return {
    unmeasured: false, corridorId: 'US-6', routeKey: 'g_us6_golden', title: dirTitle,
    dirLabel: dir === 'wb' ? 'Westbound' : 'Eastbound',
    freshLabel: formatLiveSourceFreshLabel(liveUs6, minFreshnessS(liveDir?.freshness_s, liveUs6?.freshness_s)),
    leftLabel: dir === 'wb' ? eastEnd : westEnd, midLabel: i70Slice ? 'US-6 Jct (MP 244)' : '',
    rightLabel: dir === 'wb' ? westEnd : eastEnd,
    ribbon: dir === 'wb' ? [...us6Ribbon, ...i70Ribbon] : [...i70Ribbon, ...us6Ribbon],
    highlights: dir === 'wb' ? [us6Highlight, ...i70Highlights] : [...i70Highlights, us6Highlight],
  };
}

/**
 * Slice and order live road stretches strictly along the user's recommended route.
 */
export function buildCorridorSegments(liveDir, resort, dir = 'wb', opts = {}) {
  const { activePt = null, liveRoutes = null } = opts || {};
  const routeKey = resolveRouteKey(activePt, resort);

  if (routeKey in ROUTE_DISPLAY_META) {
    return buildStandaloneRouteSegments(liveRoutes?.[routeKey] || null, routeKey, resort, dir, liveDir, activePt);
  }

  if (resort?.corridorId === 'US-40') {
    return buildStandaloneRouteSegments(liveRoutes?.corridor_us40 || null, 'corridor_us40', resort, dir, liveDir, activePt);
  }

  if (routeKey === 'g_us6_golden') {
    return buildUs6PlusI70Segments(liveDir, resort, dir, liveRoutes?.g_us6_golden || null, activePt);
  }

  if (!liveDir) return null;
  const corridorId = resort?.corridorId || 'I-70';
  const slice = buildRadarCorridorSlice(liveDir, resort, dir);
  if (!slice) {
    const cov = Number(liveDir.coverage_pct ?? 0);
    if (cov <= 0 && !liveDir.has_closure && !(liveDir.blocked_stretches || []).length) {
      return {
        unmeasured: true,
        corridorId,
        routeKey,
        freshLabel: formatFreshAge(liveDir.freshness_s),
        message: synthesizeUnmeasuredMessage(null, resort, activePt, liveDir),
        ribbon: [],
        highlights: [],
      };
    }
    return null;
  }

  const eastEnd = slice.isI70 ? `${nearestLandmark(slice.maxMp)} (MP ${Math.round(slice.maxMp)})` : `MP ${Math.round(slice.maxMp)}`;
  const westEnd = slice.isI70 ? `${nearestLandmark(slice.minMp)} (MP ${Math.round(slice.minMp)})` : `MP ${Math.round(slice.minMp)}`;
  const midLabel = slice.isI70 && slice.maxMp >= 248 && slice.minMp <= 240 ? 'Floyd Hill' : '';

  return {
    unmeasured: false,
    corridorId,
    routeKey,
    dirLabel: dir === 'wb' ? 'Westbound' : 'Eastbound',
    freshLabel: formatFreshAge(liveDir.freshness_s),
    leftLabel: dir === 'wb' ? eastEnd : westEnd,
    midLabel,
    rightLabel: dir === 'wb' ? westEnd : eastEnd,
    ribbon: slice.ribbon,
    highlights: slice.highlights,
  };
}

function formatEndClock(isoStr) {
  if (!isoStr) return '';
  const m = String(isoStr).match(/T(\d{2}):(\d{2})/);
  if (!m) return '';
  const h24 = Number(m[1]);
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `til ${h12}${m[2] === '00' ? '' : `:${m[2]}`} ${ampm}`;
}

function alertSeverityRank(alert) {
  const ev = String(alert?.event || '');
  if (/blizzard|emergency|closure/i.test(ev)) return 4;
  if (/warning/i.test(ev)) return 3;
  if (/watch/i.test(ev)) return 2;
  return 1;
}

export function formatRoadCondition(raw) {
  const txt = typeof raw === 'string' ? raw : (raw?.label || raw?.condition || raw?.status || '');
  const clean = String(txt || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean || /^(dry|clear|bare|normal|unknown|none|n\/a)$/i.test(clean)) return null;
  const label = clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
  const tone = /icy|ice|snow|slush|packed|slick|impassable/i.test(clean) ? 'warn' : 'neutral';
  return { text: label, tone };
}

function resolveRouteRoadCondition(vm, explicitKey, isStandaloneAlt) {
  if (isStandaloneAlt) {
    const direct = vm.liveRoutes?.[explicitKey]?.road_condition;
    if (direct) return direct;
    if (vm.resort?.corridorId === ROUTE_DISPLAY_META[explicitKey].corridorId) {
      return vm.liveCorridor?.road_condition || null;
    }
    return null;
  }
  if (explicitKey === 'g_us6_golden') {
    return vm.liveRoutes?.g_us6_golden?.road_condition || vm.liveCorridor?.road_condition || null;
  }
  return vm.liveCorridor?.road_condition || null;
}

export function buildAttributionLines(activePt) {
  const attr = activePt?.attr;
  if (!attr || typeof attr !== 'object') return [];
  const specs = [
    ['t', 'Typical traffic'],
    ['w', 'Weather'],
    ['l', 'Live slowdown'],
  ];
  const lines = [];
  for (const [key, label] of specs) {
    const raw = Number(attr[key] ?? 0);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const rounded = Math.round(raw / 5) * 5;
    if (rounded < 5) continue;
    lines.push({ key, label, minutes: rounded, text: `${label} ~+${rounded}m` });
    if (lines.length >= 3) break;
  }
  return lines;
}

export function buildPastMissExplanation(vm, activePt) {
  if (!activePt?.past || !Number.isFinite(activePt.actualS)) return null;
  const forecastS = Number.isFinite(activePt.curveForecastS)
    ? activePt.curveForecastS
    : Number.isFinite(activePt.actualForecastS)
      ? activePt.actualForecastS
      : activePt.durationS;
  if (!Number.isFinite(forecastS)) return null;
  const diffS = activePt.actualS - forecastS;
  if (Math.abs(diffS) < 900) return null;

  const deltaMin = Math.round(diffS / 60);
  const signed = deltaMin > 0 ? `+${deltaMin}m` : `-${Math.abs(deltaMin)}m`;
  const dirWord = deltaMin > 0 ? 'slower' : 'faster';
  const verb = activePt.actualState === 'inflight' ? 'Tracking' : 'Ran';
  const cleanReason = String(activePt.actualReason || activePt.reason || '')
    .replace(/\u2014/g, ' - ')
    .replace(/traction law[^,;]*/i, 'winter tire rules')
    .replace(/chain law[^,;]*/i, 'chain rules')
    .trim();
  const fcHuman =
    activePt.curveForecastS === activePt.actualForecastS && activePt.actualForecastHuman
      ? activePt.actualForecastHuman
      : formatDurationHuman(forecastS);
  const actHuman = activePt.actualHuman || formatDurationHuman(activePt.actualS);

  if (Number.isFinite(activePt.actualMeanMph) && activePt.actualMeanMph > 0) {
    const mphTxt = `${Math.round(activePt.actualMeanMph)} mph observed`;
    const tail = cleanReason ? `${mphTxt}; ${cleanReason}` : mphTxt;
    return `${verb} ${signed} ${dirWord} than forecast (${tail}).`;
  }
  const causeTxt = cleanReason ? ` for ${cleanReason}` : '';
  return `${verb} ${signed} ${dirWord} than forecast (drove ${actHuman} vs ${fcHuman} called${causeTxt}).`;
}

/**
 * Build compact road-rules, alert, surface condition, and weather pills (deduplicated, severity-ranked).
 */
export function extractRoadPills(vm, activePt) {
  const pills = [];
  const isToday = !vm.date || vm.date.key === 'today';
  const hourHasClosure = hasPrimaryClosureAtHour(vm, activePt);

  // 1. Highest-severity NWS alert active for the selected departure hour
  const alerts = (vm.activeAlerts || [])
    .filter((a) => (activePt ? isAlertActiveAtHour(a, vm.date?.date, activePt.hour) : true))
    .slice()
    .sort((a, b) => alertSeverityRank(b) - alertSeverityRank(a));
  if (alerts.length > 0) {
    const top = alerts[0];
    const til = formatEndClock(top.ends);
    const tone = alertSeverityRank(top) >= 3 ? 'red' : 'warn';
    pills.push({ text: `${top.event || 'Winter Alert'}${til ? ` · ${til}` : ''}`, tone });
  }

  // 2. Active CDOT closures, traction rules, chain rules, and road surface conditions strictly on the user's route (Today only)
  const explicitKey = resolveExplicitRouteKey(activePt);
  const isStandaloneAlt = Boolean(explicitKey && explicitKey in ROUTE_DISPLAY_META);
  const maxMpOverride = explicitKey === 'g_us6_golden' ? I70_US6_JUNCTION_MP : null;
  const { clipLo, clipHi } = corridorClipBounds(vm.resort, maxMpOverride);
  const routeIncidents = isToday
    ? isStandaloneAlt
      ? [
          ...(vm.liveRoutes?.[explicitKey]?.incidents || []),
          ...(vm.resort?.corridorId === ROUTE_DISPLAY_META[explicitKey].corridorId ? vm.liveCorridor?.incidents || [] : []),
        ]
      : [
          ...(vm.liveCorridor?.incidents || []),
          ...(explicitKey === 'g_us6_golden' ? vm.liveRoutes?.g_us6_golden?.incidents || [] : []),
        ]
    : [];

  let tractionRange = null;
  let hasChainLaw = false;
  let closureMp = null;

  for (const inc of routeIncidents) {
    const clipped = isStandaloneAlt
      ? [Number(inc.mp ?? 0), Number(inc.end_mp ?? inc.mp ?? 0)]
      : clipInterval(inc.mp ?? 0, inc.end_mp ?? inc.mp ?? 0, clipLo, clipHi);
    if (!clipped) continue;
    const [cLo, cHi] = [Math.round(Math.min(clipped[0], clipped[1])), Math.round(Math.max(clipped[0], clipped[1]))];
    const t = String(inc.type || '');
    if (inc.is_closure && hourHasClosure && closureMp === null) {
      const rawMp = Number(inc.mp ?? cLo);
      closureMp = isStandaloneAlt ? Math.round(rawMp) : Math.round(Math.max(clipLo, Math.min(clipHi, rawMp)));
    } else if (/traction law/i.test(t)) {
      if (!tractionRange || cHi - cLo > tractionRange[1] - tractionRange[0]) {
        tractionRange = [cLo, cHi];
      }
    } else if (/chain law/i.test(t)) {
      hasChainLaw = true;
    }
  }

  if (closureMp !== null) {
    pills.push({ text: `Closure near MP ${closureMp}`, tone: 'red' });
  }
  if (tractionRange) {
    const span = tractionRange[1] > tractionRange[0] ? ` (MP ${tractionRange[0]}-${tractionRange[1]})` : '';
    pills.push({ text: `AWD/4WD or winter tires required${span}`, tone: 'warn' });
  }
  if (hasChainLaw) {
    pills.push({ text: 'Commercial chain law active', tone: 'warn' });
  }

  if (isToday) {
    const condPill = formatRoadCondition(resolveRouteRoadCondition(vm, explicitKey, isStandaloneAlt));
    if (condPill && !pills.some((p) => p.text.toLowerCase() === condPill.text.toLowerCase())) {
      pills.push(condPill);
    }
  }

  // 3. Selected-hour corridor weather
  if (activePt) {
    const wx = [formatTempF(activePt.tempC), formatSnowInHr(activePt.snowMmH)].filter(Boolean);
    if (wx.length > 0) {
      pills.push({ text: wx.join(' · '), tone: 'neutral' });
    }
  }

  return pills;
}

function pickBetterJumpOption(vm, activePt) {
  if (!activePt) return null;
  const curS = activePt.durationS;
  if (!Number.isFinite(curS)) return null;

  // Prefer a named strategy option that saves >= 10 minutes vs selected hour
  let bestOpt = null;
  let bestSaveMin = 9;
  for (const st of vm.strategyOptions || []) {
    if (st.hour === activePt.hour) continue;
    const matchPt = (vm.hourly || []).find((h) => h.hour === st.hour);
    if (!matchPt || matchPt.past || matchPt.closed) continue;
    const saveMin = Math.round((curS - matchPt.durationS) / 60);
    if (saveMin > bestSaveMin) {
      bestSaveMin = saveMin;
      const parts = formatHourParts(st.hour);
      bestOpt = {
        hour: st.hour,
        label: st.hour > activePt.hour ? `Wait until ${parts.main} ${parts.ampm}` : `Leave at ${parts.main} ${parts.ampm}`,
        durationHuman: matchPt.durationHuman,
        saveMin,
      };
    }
  }
  return bestOpt;
}

export function renderWhySheetContent({ titleEl, subEl, bodyEl, vm, activePt, onJumpHour }) {
  if (!bodyEl || !vm) return;

  const hrLabel = activePt ? activePt.label : vm.date.shortLabel;
  if (titleEl) {
    titleEl.textContent =
      vm.dir === 'wb'
        ? `${vm.origin.displayLabel} → ${vm.resort.short} · ${hrLabel}`
        : `${vm.resort.short} → ${vm.origin.displayLabel} · ${hrLabel}`;
  }
  if (subEl) {
    const detour = resolveDetourNotice(vm, activePt);
    const delayTxt =
      activePt && activePt.delayMin >= 3
        ? `+${activePt.delayMin}m above free-flow`
        : 'Near free-flow';
    subEl.textContent = detour
      ? `Detour: ${detour.detourName} · ${detour.closedLabel}`
      : `Zone ${vm.origin.geohash} · ${delayTxt}`;
  }

  const sections = [];

  // 0. Concise 1-line postmortem explanation when tapping a past observed hour with >= 15m miss
  const missNote = buildPastMissExplanation(vm, activePt);
  if (missNote) {
    sections.push(`<div class="ds-note-box ds-miss-note">${esc(missNote)}</div>`);
  }

  // 1. Live Per-Zone Corridor Ribbon strictly for the recommended route (Today only)
  const segModel =
    !vm.date || vm.date.key === 'today'
      ? buildCorridorSegments(vm.liveCorridor, vm.resort, vm.dir, { activePt, liveRoutes: vm.liveRoutes })
      : null;
  if (segModel && !segModel.unmeasured && segModel.ribbon.length > 0) {
    const segBars = segModel.ribbon
      .map((s) => `<div class="ds-seg ds-seg--${segToneClass(s.status)}" style="flex:${s.lenMi.toFixed(1)}"></div>`)
      .join('');
    const zoneRows = segModel.highlights
      .map((z) => {
        const cls = segToneClass(z.status);
        const mpHtml = z.mpRange ? ` <span class="ds-zone-mp">${esc(z.mpRange)}</span>` : '';
        return (
          `<div class="ds-zone-row">` +
          `<span class="ds-zone-name"><span class="ds-dot ds-dot--${cls}"></span>${esc(z.label)}${mpHtml}</span>` +
          `<span class="ds-zone-val ds-zone-val--${cls}">${esc(z.speedText)}</span>` +
          `</div>`
        );
      })
      .join('');

    const dirTitle =
      segModel.title ||
      (vm.dir === 'wb'
        ? `Live ${segModel.corridorId} ${segModel.dirLabel} to ${vm.resort.short}`
        : `Live ${segModel.corridorId} ${segModel.dirLabel} from ${vm.resort.short}`);
    sections.push(
      `<div>` +
      `<div class="ds-sec-lbl"><span>${esc(dirTitle)}</span><span class="ds-sec-lbl__meta">${esc(segModel.freshLabel)}</span></div>` +
      `<div class="ds-ribbon-ends"><span>${esc(segModel.leftLabel)}</span>${segModel.midLabel ? `<span>${esc(segModel.midLabel)}</span>` : ''}<span>${esc(segModel.rightLabel)}</span></div>` +
      `<div class="ds-ribbon" role="img" aria-label="Live route speed breakdown">${segBars}</div>` +
      `<div class="ds-zones">${zoneRows}</div>` +
      `</div>`,
    );
  } else if (segModel?.unmeasured) {
    const unmTitle = segModel.title || `Live ${segModel.corridorId} Sensors`;
    sections.push(
      `<div>` +
      `<div class="ds-sec-lbl"><span>${esc(unmTitle)}</span><span class="ds-sec-lbl__meta">${esc(segModel.freshLabel)}</span></div>` +
      `<div class="ds-note-box">${esc(segModel.message)}</div>` +
      `</div>`,
    );
  }

  // 2. Road Rules & Weather Pills
  const pills = extractRoadPills(vm, activePt);
  if (pills.length > 0) {
    const pillHtml = pills
      .map((p) => {
        const cls = p.tone === 'red' ? 'ds-pill ds-pill--red' : p.tone === 'warn' ? 'ds-pill ds-pill--warn' : 'ds-pill';
        return `<span class="${cls}">${esc(p.text)}</span>`;
      })
      .join('');
    sections.push(
      `<div><div class="ds-sec-lbl"><span>Road Rules &amp; Weather</span></div><div class="ds-pills">${pillHtml}</div></div>`,
    );
  }

  // 2b. Attributed Minute Breakdown (Tomorrow..D+7 and Today)
  const attrLines = buildAttributionLines(activePt);
  if (attrLines.length > 0) {
    const attrHtml = attrLines
      .map((a) => `<div class="ds-attr-row"><span>${esc(a.label)}</span> <strong>~+${a.minutes}m</strong></div>`)
      .join('');
    sections.push(
      `<div><div class="ds-sec-lbl"><span>Attributed</span></div><div class="ds-attr-list">${attrHtml}</div></div>`,
    );
  }

  // 3. Visual Route Comparison Bars
  const cands = (activePt?.candidates || []).filter((c, idx) => idx <= 1 || c.closed || c.deltaMin <= 60);
  if (cands.length > 0) {
    const maxS = Math.max(...cands.map((c) => c.totalS || 1));
    const routeRows = cands
      .map((c, idx) => {
        const isWin = idx === 0 && !c.closed;
        const pct = Math.max(20, Math.round(((c.totalS || maxS) / maxS) * 100));
        const rightTxt = c.closed ? 'Closed' : isWin ? `${c.durationHuman} · Fastest` : `${c.durationHuman} (+${c.deltaMin}m)`;
        const cls = c.closed ? ' ds-route-item--closed' : isWin ? ' ds-route-item--win' : '';
        return (
          `<div class="ds-route-item${cls}">` +
          `<div class="ds-route-top"><span class="ds-route-name">${esc(c.route)}</span><span class="ds-route-time">${esc(rightTxt)}</span></div>` +
          `<div class="ds-bar-track"><div class="ds-bar-fill" style="width:${pct}%"></div></div>` +
          `</div>`
        );
      })
      .join('');
    sections.push(
      `<div><div class="ds-sec-lbl"><span>Routes at ${esc(hrLabel)}</span></div><div class="ds-routes">${routeRows}</div></div>`,
    );
  }

  // 4. Tappable Better-Time Jump Action
  const jump = pickBetterJumpOption(vm, activePt);
  if (jump) {
    sections.push(
      `<button type="button" class="ds-jump-row" data-jump-hour="${jump.hour}">` +
      `<span><strong>${esc(jump.label)}</strong> · ${esc(jump.durationHuman)} (saves ${jump.saveMin}m)</span>` +
      `<span class="ds-jump-cta">Jump →</span>` +
      `</button>`,
    );
  }

  // Only show honest data-coverage caveats (e.g. Eldora unmeasured canyon); omit self-evident route prose
  if (vm.resort.caveat) {
    sections.push(`<div class="ds-note-box"><strong>Data coverage:</strong> ${esc(vm.resort.caveat)}</div>`);
  }

  sections.push(
    `<div class="ds-why-foot">` +
    `<div class="ds-links-row">` +
    `<a href="api/v1/resorts/${esc(vm.resort.slug)}.json" target="_blank" rel="noopener">resort.json</a>` +
    `<a href="api/v1/feeders.json" target="_blank" rel="noopener">feeders.json</a>` +
    `<a href="llms.txt" target="_blank" rel="noopener">llms.txt</a>` +
    `</div>` +
    `</div>`,
  );

  bodyEl.innerHTML = sections.join('');
  bodyEl.querySelector('[data-jump-hour]')?.addEventListener('click', (e) => {
    const hr = Number(e.currentTarget.dataset.jumpHour);
    if (Number.isFinite(hr) && typeof onJumpHour === 'function') {
      onJumpHour(hr);
    }
  });
}
