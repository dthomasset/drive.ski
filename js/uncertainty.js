/**
 * drive.ski - Asymmetric Forecast Uncertainty Bands & Human Bound Formatting
 *
 * Computes slope-aware inner and outer travel-time envelopes clamped strictly
 * at the free-flow floor, scaling with reliability tier, forecast horizon, and
 * corridor sensor coverage. Formats human-readable "+Xm / -Ym" hero bounds.
 */

const MIN_FREE_FLOW_S = 1800;
const SLOPE_NORM_S = 600;
const FLAT_UP_MULT = 1.12;
const FLAT_DN_MULT = 0.88;
const RISING_UP_DELTA = 0.30;
const RISING_DN_DELTA = 0.30;
const FALLING_UP_DELTA = 0.36;
const FALLING_DN_DELTA = 0.40;
const REL_SCALE_HIGH = 1.05;
const REL_SCALE_MOD = 1.32;
const REL_SCALE_LOW = 1.65;
const UNMEASURED_QUALITY_SCALE = 1.35;
const HORIZON_DAY_GROWTH = 0.035;
const CORE_SPREAD_CAP_S = 1200;
const MAX_CORE_SCALE = 1.65;
const MAX_DISPLAY_UP_S = 7200;
const HERO_BOUND_MIN_SHOW = 5;
const HERO_BOUND_DN_SHOW = 3;

const GOLDEN_STEP_H = 0.25;
const GOLDEN_BOOT_BUFFER_H = 0.5;
const GOLDEN_MIN_WB_SLOPE_H = 2.75;
const GOLDEN_SEVERE_DELAY_MIN = 33;
const GOLDEN_WB_RUSH_PEAK_MIN = 15;
const GOLDEN_WB_RUSH_SWING_MIN = 5;
const GOLDEN_WB_POST_RELIEF_MIN = 5;
const GOLDEN_EB_EXODUS_PEAK_MIN = 20;
const GOLDEN_EB_EXODUS_SWING_MIN = 14;
const GOLDEN_EB_MIN_SAVINGS_MIN = 15;
const GOLDEN_EB_MAX_WINDOW_DELAY_MIN = 25;
const GOLDEN_MIN_WINDOW_SPAN_H = 0.5;
const GOLDEN_MIN_SPLIT_GAP_H = 0.75;

const STRATEGY_LABELS = {
  first_chair: 'First chair',
  relaxed_morning: 'Relaxed morning',
  beat_the_rush: 'Beat the rush',
  after_last_chair: 'After last chair',
  apres_dinner_wait: 'Apres dinner wait',
  early_afternoon: 'Early afternoon',
  evening_drive: 'Evening drive',
};

export const STORM_SPREAD_THRESHOLD_S = 1200;

export function formatDurationHuman(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--';
  const totalMin = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h === 0 ? `${m}m` : `${h}h${String(m).padStart(2, '0')}m`;
}

export function formatHourParts(hour) {
  if (!Number.isFinite(hour)) return { main: '--:--', ampm: '', short: '--' };
  const h24 = ((Math.round(hour) % 24) + 24) % 24;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return { main: `${h12}:00`, ampm, short: `${h12}${h24 >= 12 ? 'p' : 'a'}` };
}

export function formatDecimalClock(hourFloat) {
  if (!Number.isFinite(hourFloat)) return null;
  const totalMin = ((Math.round(hourFloat * 60) % 1440) + 1440) % 1440;
  const h24 = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(min).padStart(2, '0')} ${ampm}`;
}

export function resolveReliabilityTier(rel, confidence = 50) {
  if (typeof rel === 'string') {
    const s = rel.trim().toLowerCase();
    if (s === 'high' || s === 'low') return s;
    if (s === 'moderate' || s === 'mod' || s === 'mid' || s === 'medium') return 'moderate';
  }
  const cf = Number.isFinite(confidence) ? confidence : 50;
  return cf >= 70 ? 'high' : cf >= 45 ? 'moderate' : 'low';
}

function formatBoundMin(mins) {
  const m = Math.max(0, Math.round(mins));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h${String(rem).padStart(2, '0')}m` : `${h}h`;
}

export function computeAsymmetricUncertaintyBands(
  hourly,
  { confidencePct = 55, dataQuality = 'high', horizonDays = 0 } = {},
) {
  if (!Array.isArray(hourly) || hourly.length === 0) return [];
  const baseVals = hourly.map((h) => (Number.isFinite(h.curveForecastS) ? h.curveForecastS : h.durationS));
  const qualScale = dataQuality === 'low_unmeasured' ? UNMEASURED_QUALITY_SCALE : 1.0;
  const horScale = 1 + Math.min(Math.max(0, Number(horizonDays) || 0), 7) * HORIZON_DAY_GROWTH;

  return hourly.map((pt, i) => {
    const baseS = baseVals[i];
    if (!Number.isFinite(baseS) || pt.past || pt.closed) {
      return { ...pt, s1LoS: null, s1HiS: null, s2LoS: null, s2HiS: null, upBoundMin: 0, dnBoundMin: 0 };
    }
    const delayS = Math.max(0, Number(pt.delayMin) || 0) * 60;
    const freeFlowS = Math.max(MIN_FREE_FLOW_S, baseS - delayS);
    const prevS = i > 0 ? baseVals[i - 1] : baseS;
    const nextS = i < hourly.length - 1 ? baseVals[i + 1] : baseS;
    const slopeS = i > 0 && i < hourly.length - 1 ? (nextS - prevS) / 2 : nextS - prevS;
    const sNorm = Math.max(-1, Math.min(1, slopeS / SLOPE_NORM_S));
    const upMult = sNorm >= 0 ? FLAT_UP_MULT + sNorm * RISING_UP_DELTA : FLAT_UP_MULT + sNorm * FALLING_UP_DELTA;
    const dnMult = sNorm >= 0 ? FLAT_DN_MULT - sNorm * RISING_DN_DELTA : FLAT_DN_MULT - sNorm * FALLING_DN_DELTA;

    const tier = resolveReliabilityTier(pt.rel, pt.confidence ?? confidencePct);
    const relScale = tier === 'high' ? REL_SCALE_HIGH : tier === 'moderate' ? REL_SCALE_MOD : REL_SCALE_LOW;
    const coreScale = Math.min(MAX_CORE_SCALE, relScale * qualScale * horScale);

    const rawUpS = Number.isFinite(pt.hiS) && pt.hiS > baseS ? pt.hiS - baseS : Math.max(240, delayS * 0.32 + 180);
    const rawDnS = Number.isFinite(pt.loS) && pt.loS < baseS ? baseS - pt.loS : Math.min(delayS, Math.max(120, delayS * 0.24));
    // Server hi_s already includes calibrated P90 storm/incident tails; only scale the core traffic spread
    const coreUpS = Math.min(rawUpS, CORE_SPREAD_CAP_S);
    const tailUpS = Math.max(0, rawUpS - CORE_SPREAD_CAP_S);
    const up2S = Math.min(MAX_DISPLAY_UP_S, Math.max(0, coreUpS * coreScale * upMult + tailUpS));
    const dn2S = Math.min(Math.max(0, baseS - freeFlowS), Math.max(0, rawDnS * coreScale * dnMult));

    return {
      ...pt,
      s1LoS: Math.round(baseS - dn2S * 0.5),
      s1HiS: Math.round(baseS + up2S * 0.5),
      s2LoS: Math.round(baseS - dn2S),
      s2HiS: Math.round(baseS + up2S),
      upBoundMin: Math.round(up2S / 60),
      dnBoundMin: Math.round(dn2S / 60),
    };
  });
}

export function isVolatileRange(pt) {
  return Boolean(
    pt && !pt.past && Number.isFinite(pt.loS) && Number.isFinite(pt.hiS) && pt.hiS - pt.loS > STORM_SPREAD_THRESHOLD_S,
  );
}

export function formatHeroBounds(pt) {
  if (!pt || pt.past || pt.closed) return '';
  const baseS = Number.isFinite(pt.curveForecastS) ? pt.curveForecastS : pt.durationS;
  const upMin = Number.isFinite(pt.upBoundMin)
    ? pt.upBoundMin
    : (Number.isFinite(pt.hiS) && Number.isFinite(baseS) ? Math.max(0, Math.round((pt.hiS - baseS) / 60)) : 0);
  const dnMin = Number.isFinite(pt.dnBoundMin)
    ? pt.dnBoundMin
    : (Number.isFinite(pt.loS) && Number.isFinite(baseS) ? Math.max(0, Math.round((baseS - pt.loS) / 60)) : 0);
  if (upMin < HERO_BOUND_MIN_SHOW && dnMin < HERO_BOUND_MIN_SHOW) return '';
  if (upMin >= HERO_BOUND_MIN_SHOW && dnMin >= HERO_BOUND_DN_SHOW) return `+${formatBoundMin(upMin)} / -${formatBoundMin(dnMin)}`;
  if (upMin >= HERO_BOUND_MIN_SHOW) return `+${formatBoundMin(upMin)}`;
  return upMin >= HERO_BOUND_DN_SHOW ? `+${formatBoundMin(upMin)} / -${formatBoundMin(dnMin)}` : `-${formatBoundMin(dnMin)}`;
}

function parseLiftClockHour(clockStr, fallback) {
  if (typeof clockStr !== 'string') return fallback;
  const parts = clockStr.split(':').map(Number);
  if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return fallback;
  return parts[0] + parts[1] / 60;
}

function sampleEligibleCurve(hourly) {
  const sorted = hourly.slice().sort((a, b) => a.hour - b.hour);
  const samples = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    const aDur = Number.isFinite(a?.curveForecastS) ? a.curveForecastS : a?.durationS;
    if (!a || a.past || a.closed || !Number.isFinite(aDur)) continue;
    const aDelay = Math.max(0, Number(a.delayMin) || 0);
    const b = sorted[i + 1];
    const bDur = Number.isFinite(b?.curveForecastS) ? b.curveForecastS : b?.durationS;
    const bOk = Boolean(b && b.hour === a.hour + 1 && !b.past && !b.closed && Number.isFinite(bDur));
    if (bOk) {
      const bDelay = Math.max(0, Number(b.delayMin) || 0);
      for (let k = 0; k < 4; k += 1) {
        const f = k / 4;
        samples.push({
          t: a.hour + f,
          durationS: aDur + (bDur - aDur) * f,
          delayMin: aDelay + (bDelay - aDelay) * f,
        });
      }
    } else {
      samples.push({ t: a.hour, durationS: aDur, delayMin: aDelay });
    }
  }
  return samples;
}

function extractGoldenBand(pool, scoreFn, tol, maxWidthH = 1.5, minWidthH = 0.75) {
  if (pool.length === 0) return null;
  const scored = pool.map((s) => ({ ...s, cost: scoreFn(s) }));
  const best = scored.reduce((a, b) => (b.cost < a.cost ? b : a));
  const idx = scored.indexOf(best);
  let lo = idx;
  let hi = idx;
  while (lo > 0 && scored[lo - 1].t >= scored[lo].t - GOLDEN_STEP_H - 1e-6 && scored[lo - 1].cost <= best.cost + tol) {
    if (scored[hi].t - scored[lo - 1].t > maxWidthH + 1e-6) break;
    lo -= 1;
  }
  while (hi < scored.length - 1 && scored[hi + 1].t <= scored[hi].t + GOLDEN_STEP_H + 1e-6 && scored[hi + 1].cost <= best.cost + tol) {
    if (scored[hi + 1].t - scored[lo].t > maxWidthH + 1e-6) break;
    hi += 1;
  }
  let startHr = scored[lo].t;
  let endHr = scored[hi].t;
  const minT = pool[0].t;
  const maxT = pool[pool.length - 1].t;
  if (endHr - startHr < minWidthH) {
    const pad = (minWidthH - (endHr - startHr)) / 2;
    startHr = Math.max(minT, startHr - pad);
    endHr = Math.min(maxT, endHr + pad);
    if (endHr - startHr < minWidthH) {
      startHr = Math.max(minT, endHr - minWidthH);
      endHr = Math.min(maxT, startHr + minWidthH);
    }
  }
  startHr = Math.round(startHr * 4) / 4;
  endHr = Math.round(endHr * 4) / 4;
  if (endHr - startHr < GOLDEN_MIN_WINDOW_SPAN_H) return null;
  return { startHr, endHr, peakHr: best.t };
}

function findRushPeakPlateau(samples, delaySwing) {
  const peak = samples.reduce((a, b) => (b.delayMin > a.delayMin ? b : a));
  const nearTol = Math.max(0.5, Math.min(1.5, delaySwing * 0.08));
  const nearPeak = samples.filter((s) => s.delayMin >= peak.delayMin - nearTol);
  return {
    peakDelay: peak.delayMin,
    plateauStart: nearPeak[0].t,
    plateauEnd: nearPeak[nearPeak.length - 1].t,
  };
}

/**
 * Compute 0..2 "golden departure windows" balancing usable on-snow slope time
 * against sitting in peak congestion. Flat/clear days yield one window; rush-hump
 * or mid-day closure days yield an early window and a later post-rush window.
 */
export function computeGoldenWindows(
  hourly,
  { dir = 'wb', liftOpen = '08:30', liftClose = '16:00', hasEveningTown = false } = {},
) {
  if (!Array.isArray(hourly) || hourly.length === 0) return [];
  const samples = sampleEligibleCurve(hourly);
  if (samples.length < 2) return [];

  const minDelay = Math.min(...samples.map((s) => s.delayMin));
  if (minDelay >= GOLDEN_SEVERE_DELAY_MIN) return [];

  const openHr = parseLiftClockHour(liftOpen, 8.5);
  const closeHr = parseLiftClockHour(liftClose, 16.0);
  const maxDelay = Math.max(...samples.map((s) => s.delayMin));
  const delaySwing = maxDelay - minDelay;
  const { peakDelay, plateauStart, plateauEnd } = findRushPeakPlateau(samples, delaySwing);

  const sorted = hourly.slice().sort((a, b) => a.hour - b.hour);
  const openHrs = sorted.filter((h) => !h.past && !h.closed).map((h) => h.hour);
  const hasClosureGap =
    openHrs.length >= 2 &&
    sorted.some((h) => !h.past && h.closed && h.hour > openHrs[0] && h.hour < openHrs[openHrs.length - 1]);

  if (dir === 'wb') {
    const viable = samples
      .map((s) => {
        const arrH = s.t + s.durationS / 3600;
        const onSnowH = Math.max(openHr, arrH + GOLDEN_BOOT_BUFFER_H);
        const slopeH = Math.max(0, closeHr - onSnowH);
        const earlyWaitH = Math.max(0, openHr - 1.0 - arrH);
        const lateMissH = Math.max(0, onSnowH - (openHr + 0.15));
        return { ...s, slopeH, earlyWaitH, lateMissH };
      })
      .filter((s) => s.slopeH >= GOLDEN_MIN_WB_SLOPE_H && s.delayMin < GOLDEN_SEVERE_DELAY_MIN);
    if (viable.length < 2) return [];

    const earlyCost = (s) => 3.0 * s.delayMin + 34 * s.earlyWaitH + 40 * s.lateMissH;
    const hasRushHump = peakDelay >= GOLDEN_WB_RUSH_PEAK_MIN && delaySwing >= GOLDEN_WB_RUSH_SWING_MIN;

    if (!hasRushHump && !hasClosureGap) {
      const single = extractGoldenBand(viable, earlyCost, 12, 1.5, 1.0);
      return single ? [{ kind: 'golden', label: 'Golden', ...single }] : [];
    }

    if (hasClosureGap) {
      const islands = [];
      let cur = [];
      for (const s of viable) {
        if (cur.length > 0 && s.t - cur[cur.length - 1].t > GOLDEN_STEP_H + 1e-6) {
          islands.push(cur);
          cur = [];
        }
        cur.push(s);
      }
      if (cur.length > 0) islands.push(cur);
      const out = [];
      for (let i = 0; i < islands.length && out.length < 2; i += 1) {
        const fn = i === 0 ? earlyCost : (s) => 3.0 * s.delayMin + 24 * Math.max(0, 4.5 - s.slopeH);
        const band = extractGoldenBand(islands[i], fn, 12, 1.25, 0.75);
        if (band) out.push(band);
      }
      if (out.length === 1) return [{ kind: 'golden', label: 'Golden', ...out[0] }];
      if (out.length === 2) {
        return [
          { kind: 'early', label: 'Early', ...out[0] },
          { kind: 'late', label: 'Later', ...out[1] },
        ];
      }
      return [];
    }

    const prePlateau = viable.filter((s) => s.t <= plateauStart - 0.5);
    const earlyPool =
      prePlateau.length >= 3 && Math.min(...prePlateau.map((s) => s.delayMin)) <= peakDelay - 3
        ? prePlateau
        : viable;
    const earlyWin = extractGoldenBand(earlyPool, earlyCost, 12, 1.25, 0.75);

    const postPlateau = viable.filter(
      (s) => s.t >= plateauEnd + 0.5 && s.delayMin <= peakDelay - 4 && s.delayMin <= Math.max(22, peakDelay * 0.8),
    );
    let lateWin = null;
    if (postPlateau.length >= 3) {
      const bestPostDelay = Math.min(...postPlateau.map((s) => s.delayMin));
      if (peakDelay - bestPostDelay >= GOLDEN_WB_POST_RELIEF_MIN) {
        const lateCost = (s) => 3.5 * s.delayMin + 22 * Math.max(0, 4.25 - s.slopeH) + 6 * (s.t - plateauEnd);
        const cand = extractGoldenBand(postPlateau, lateCost, 10, 1.25, 0.75);
        if (cand && (!earlyWin || cand.startHr - earlyWin.endHr >= GOLDEN_MIN_SPLIT_GAP_H)) {
          lateWin = cand;
        }
      }
    }

    const out = [];
    if (earlyWin) out.push({ kind: lateWin ? 'early' : 'golden', label: lateWin ? 'Early' : 'Golden', ...earlyWin });
    if (lateWin) out.push({ kind: 'late', label: 'Later', ...lateWin });
    return out;
  }

  // Eastbound (Going Home)
  const enriched = samples.map((s) => ({
    ...s,
    lostSlopeH: Math.max(0, closeHr - s.t),
    waitAfterH: Math.max(0, s.t - (closeHr + 0.5)),
  }));
  const viable = enriched.filter((s) => s.delayMin < GOLDEN_SEVERE_DELAY_MIN);
  if (viable.length < 2) return [];

  const closeSample = enriched.reduce((a, b) => (Math.abs(b.t - closeHr) < Math.abs(a.t - closeHr) ? b : a));
  const hasEbExodus = peakDelay >= GOLDEN_EB_EXODUS_PEAK_MIN && delaySwing >= GOLDEN_EB_EXODUS_SWING_MIN;
  const baseEbCost = (s) => 2.5 * s.delayMin + 34 * s.lostSlopeH + 34 * s.waitAfterH;

  if (!hasEbExodus) {
    const single = extractGoldenBand(viable, baseEbCost, 12, 1.5, 1.0);
    return single ? [{ kind: 'golden', label: 'Golden', ...single }] : [];
  }

  const out = [];
  const preEb = viable.filter(
    (s) =>
      s.t >= Math.max(12.5, closeHr - 3.0) &&
      s.t <= plateauStart - 0.75 &&
      peakDelay - s.delayMin >= GOLDEN_EB_MIN_SAVINGS_MIN &&
      s.delayMin <= GOLDEN_EB_MAX_WINDOW_DELAY_MIN,
  );
  if (preEb.length >= 3) {
    const earlyEb = extractGoldenBand(preEb, (s) => 3.0 * s.delayMin + 24 * s.lostSlopeH, 10, 1.25, 0.75);
    if (earlyEb) out.push({ kind: 'early', label: 'Early', ...earlyEb });
  }

  const postEb = viable.filter(
    (s) =>
      s.t >= Math.max(closeHr, plateauEnd + 0.75) &&
      closeSample.delayMin - s.delayMin >= GOLDEN_EB_MIN_SAVINGS_MIN &&
      s.delayMin <= GOLDEN_EB_MAX_WINDOW_DELAY_MIN,
  );
  if (postEb.length >= 3 && (hasEveningTown || postEb.some((s) => s.t <= closeHr + 0.5))) {
    const lateEb = extractGoldenBand(postEb, (s) => 3.0 * s.delayMin + 16 * s.waitAfterH, 10, 1.25, 0.75);
    if (lateEb && (out.length === 0 || lateEb.startHr - out[0].endHr >= GOLDEN_MIN_SPLIT_GAP_H)) {
      out.push({ kind: 'late', label: 'Later', ...lateEb });
    }
  }

  if (out.length === 0) {
    const single = extractGoldenBand(viable, baseEbCost, 12, 1.5, 1.0);
    return single ? [{ kind: 'golden', label: 'Golden', ...single }] : [];
  }
  if (out.length === 1) {
    out[0].kind = 'golden';
    out[0].label = 'Golden';
  }
  return out;
}

/**
 * Pick the default active hour on initial load so the marker starts cleanly
 * inside the primary golden window when available, falling back to vm.bestHour.
 */
export function resolveDefaultActiveHour(vm) {
  if (!vm || vm.pastWindow || !Array.isArray(vm.hourly) || vm.hourly.length === 0) return null;
  const openUpcoming = vm.hourly.filter((h) => !h.past && !h.closed);
  if (openUpcoming.length === 0) return vm.bestHour ?? vm.hourly[0].hour;

  const wins = Array.isArray(vm.goldenWindows) ? vm.goldenWindows : [];
  if (wins.length > 0) {
    const w0 = wins[0];
    const inside = openUpcoming.filter((h) => h.hour >= w0.startHr - 1e-6 && h.hour <= w0.endHr + 1e-6);
    const pool = inside.length > 0 ? inside : openUpcoming.filter((h) => Math.abs(h.hour - w0.peakHr) <= 0.5);
    if (pool.length > 0) {
      return pool.reduce((best, cur) => {
        const dCur = Math.abs(cur.hour - w0.peakHr);
        const dBest = Math.abs(best.hour - w0.peakHr);
        if (Math.abs(dCur - dBest) < 1e-6) {
          if (cur.hour === vm.bestHour) return cur;
          if (best.hour === vm.bestHour) return best;
          return cur.hour < best.hour ? cur : best;
        }
        return dCur < dBest ? cur : best;
      }).hour;
    }
  }
  return vm.bestHour ?? openUpcoming[0].hour;
}

export function wbCost(entry, openHr) {
  const arrHr = entry.hour + entry.durationS / 3600;
  const early = Math.max(0, openHr - 1.0 - arrHr);
  const late = Math.max(0, arrHr - (openHr + 0.5));
  return entry.durationS + early * 3600 * 0.65 + late * 3600 * 0.45;
}

export function ebCost(entry, closeHr) {
  const early = Math.max(0, closeHr - 0.5 - entry.hour);
  const wait = Math.max(0, entry.hour - (closeHr + 0.5));
  return entry.durationS + early * 3600 * 0.25 + wait * 3600 * 0.40;
}

export function strategyLabel(key) {
  return STRATEGY_LABELS[key] || String(key || '').replace(/_/g, ' ');
}

function makeOption(key, entry, extra = {}) {
  const start = formatHourParts(entry.hour);
  const end = formatHourParts(entry.hour + 1);
  return {
    key,
    label: STRATEGY_LABELS[key] || key,
    hour: entry.hour,
    window: `${start.main} ${start.ampm} - ${end.main} ${end.ampm}`,
    durationHuman: entry.durationHuman,
    delayMin: entry.delayMin,
    route: entry.route,
    savesMin: extra.savesMin ?? null,
  };
}

export function selectSkiDayWindow(hourly, { dir, liftOpen, liftClose, hasEveningTown, isToday }) {
  const openHr = parseLiftClockHour(liftOpen, 8.5);
  const closeHr = parseLiftClockHour(liftClose, 16.0);
  const upcoming = isToday ? hourly.filter((e) => !e.past) : hourly.slice();

  if (dir === 'wb') {
    const viable = upcoming.filter((e) => e.hour + e.durationS / 3600 <= closeHr - 2.0);
    if (viable.length === 0) return { best: null, pastWindow: isToday, options: [] };
    const openPool = viable.filter((e) => !e.closed);
    const pool = openPool.length > 0 ? openPool : viable;
    const best = pool.reduce((a, b) => (wbCost(b, openHr) < wbCost(a, openHr) ? b : a));

    const options = [];
    const fcPool = pool.filter((e) => e.hour + e.durationS / 3600 <= openHr + 0.25);
    const fc = fcPool.length > 0 ? fcPool.reduce((a, b) => (wbCost(b, openHr) < wbCost(a, openHr) ? b : a)) : null;
    if (fc) options.push(makeOption('first_chair', fc));
    const latePool = pool.filter((e) => e.hour >= 8);
    if (latePool.length > 0) {
      const lm = latePool.reduce((a, b) => (b.durationS < a.durationS ? b : a));
      if (!fc || lm.hour !== fc.hour) options.push(makeOption('relaxed_morning', lm));
    }
    return { best, pastWindow: false, options };
  }

  const maxPrimaryHr = hasEveningTown ? 17 : 16;
  let primary = upcoming.filter((e) => e.hour >= 13 && e.hour <= maxPrimaryHr);
  if (primary.length === 0 && isToday && hasEveningTown) {
    primary = upcoming.filter((e) => e.hour === 18 || e.hour === 19);
  }
  if (primary.length === 0) return { best: null, pastWindow: isToday, options: [] };

  const openPrimary = primary.filter((e) => !e.closed);
  const pool = openPrimary.length > 0 ? openPrimary : primary;
  const best = pool.reduce((a, b) => (ebCost(b, closeHr) < ebCost(a, closeHr) ? b : a));

  const options = [];
  const closeSlotHr = Math.min(16, Math.max(15, Math.floor(closeHr)));
  const afterClose = pool.find((e) => e.hour === closeSlotHr) || null;
  if (afterClose) options.push(makeOption('after_last_chair', afterClose));

  const early = pool.filter((e) => e.hour === 13 || e.hour === 14);
  if (early.length > 0) {
    const beat = early.reduce((a, b) => (b.durationS < a.durationS ? b : a));
    if (!afterClose || afterClose.durationS - beat.durationS >= 900) {
      options.push(makeOption('beat_the_rush', beat));
    }
  }
  if (hasEveningTown && afterClose) {
    const apresPool = upcoming.filter((e) => (e.hour === 18 || e.hour === 19) && !e.closed);
    if (apresPool.length > 0) {
      const apres = apresPool.reduce((a, b) => (b.durationS < a.durationS ? b : a));
      if (afterClose.durationS - apres.durationS >= 1200) {
        options.push(makeOption('apres_dinner_wait', apres, { savesMin: Math.round((afterClose.durationS - apres.durationS) / 60) }));
      }
    }
  }
  return { best, pastWindow: false, options };
}

export function selectAfternoonEveningWindow(hourly, { dir, hasEveningTown, isToday }) {
  const upcoming = isToday ? hourly.filter((e) => !e.past) : hourly.slice();
  if (upcoming.length === 0) return { best: null, pastWindow: isToday, options: [] };
  const openPool = upcoming.filter((e) => !e.closed);
  const pool = openPool.length > 0 ? openPool : upcoming;
  const best = pool.reduce((a, b) => (b.durationS < a.durationS ? b : a));

  const options = [];
  if (dir === 'wb') {
    const earlyAft = pool.filter((e) => e.hour >= 12 && e.hour <= 15);
    if (earlyAft.length > 0) {
      options.push(makeOption('early_afternoon', earlyAft.reduce((a, b) => (b.durationS < a.durationS ? b : a))));
    }
    const eve = pool.filter((e) => e.hour >= 17 && e.hour <= 20);
    if (eve.length > 0) {
      const pick = eve.reduce((a, b) => (b.durationS < a.durationS ? b : a));
      if (!options[0] || pick.hour !== options[0].hour) options.push(makeOption('evening_drive', pick));
    }
  } else {
    const at4 = pool.find((e) => e.hour === 16) || null;
    if (at4) options.push(makeOption('after_last_chair', at4));
    if (hasEveningTown) {
      const eve = pool.filter((e) => e.hour >= 18 && !e.closed);
      if (eve.length > 0) {
        const pick = eve.reduce((a, b) => (b.durationS < a.durationS ? b : a));
        const saves = at4 && at4.durationS - pick.durationS >= 900
          ? Math.round((at4.durationS - pick.durationS) / 60)
          : null;
        if (!at4 || pick.hour !== at4.hour) options.push(makeOption('apres_dinner_wait', pick, { savesMin: saves }));
      }
    }
  }
  return { best, pastWindow: false, options };
}

export function mergeRouteBlocks(baseDirRoutes, extDirRoutes, baseMinHour = -Infinity) {
  const gwIds = new Set([...Object.keys(baseDirRoutes || {}), ...Object.keys(extDirRoutes || {})]);
  if (gwIds.size === 0) return null;
  const merged = {};
  for (const gwId of gwIds) {
    const b = baseDirRoutes?.[gwId];
    const e = extDirRoutes?.[gwId];
    const byH = new Map();
    for (const row of b?.hours || []) {
      if (Number.isFinite(row?.h) && row.h >= baseMinHour) byH.set(row.h, row);
    }
    for (const row of e?.hours || []) {
      if (Number.isFinite(row?.h) && !byH.has(row.h)) byH.set(row.h, row);
    }
    const hours = [...byH.entries()].sort((a, bPair) => a[0] - bPair[0]).map((pair) => pair[1]);
    if (hours.length > 0) {
      merged[gwId] = { route: b?.route || e?.route || '', dist_m: b?.dist_m ?? e?.dist_m ?? 0, hours };
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

export function solveArriveBy(hourly, { arriveByHour, confidenceLevel = 'typical' } = {}) {
  const mode = confidenceLevel === 'conservative' ? 'conservative' : 'typical';
  const targetClock = Number.isFinite(arriveByHour) ? formatDecimalClock(arriveByHour) : null;
  const emptyRes = (note) => ({
    target_arrival: targetClock,
    confidence_level: mode,
    feasible: false,
    leave_by_hour: null,
    leave_by_clock: null,
    expected_duration_s: null,
    expected_duration_human: null,
    expected_arrival: null,
    p90_arrival: null,
    route: null,
    buffer_min: null,
    note,
  });
  if (!Array.isArray(hourly) || hourly.length === 0 || !Number.isFinite(arriveByHour)) {
    return emptyRes('No departure curve available to compute an arrive-by time.');
  }

  const eligible = hourly
    .filter((e) => e && !e.past && !e.closed && Number.isFinite(e.durationS))
    .slice()
    .sort((a, b) => a.hour - b.hour);
  if (eligible.length === 0) {
    return emptyRes('All departure slots in this window are closed or already past.');
  }

  const p90Of = (slot) =>
    Number.isFinite(slot.s2HiS) ? slot.s2HiS : Number.isFinite(slot.hiS) ? slot.hiS : slot.durationS;

  const samples = [];
  for (let i = 0; i < eligible.length; i += 1) {
    const a = eligible[i];
    const aTyp = a.durationS;
    const aP90 = Math.max(aTyp, p90Of(a));
    const b = eligible[i + 1];
    if (b && b.hour === a.hour + 1) {
      const bTyp = b.durationS;
      const bP90 = Math.max(bTyp, p90Of(b));
      for (let k = 0; k < 4; k += 1) {
        const f = k / 4;
        samples.push({
          depHr: a.hour + f,
          typS: Math.round(aTyp + (bTyp - aTyp) * f),
          p90S: Math.round(aP90 + (bP90 - aP90) * f),
          route: f < 0.5 ? a.route || '' : b.route || '',
        });
      }
    } else {
      samples.push({ depHr: a.hour, typS: Math.round(aTyp), p90S: Math.round(aP90), route: a.route || '' });
    }
  }

  let best = null;
  for (const s of samples) {
    const evalS = mode === 'conservative' ? s.p90S : s.typS;
    if (s.depHr + evalS / 3600 <= arriveByHour + 1e-9) best = s;
  }

  if (!best) {
    const first = samples[0];
    const firstEvalS = mode === 'conservative' ? first.p90S : first.typS;
    const earliestArrClock = formatDecimalClock(first.depHr + firstEvalS / 3600);
    return {
      ...emptyRes(
        `Target arrival ${targetClock} (${mode}) is unreachable within this window; earliest open departure at ${formatDecimalClock(first.depHr)} arrives around ${earliestArrClock}.`,
      ),
      expected_duration_s: first.typS,
      expected_duration_human: formatDurationHuman(first.typS),
      expected_arrival: formatDecimalClock(first.depHr + first.typS / 3600),
      p90_arrival: formatDecimalClock(first.depHr + first.p90S / 3600),
      route: first.route || null,
    };
  }

  const typArrHr = best.depHr + best.typS / 3600;
  const p90ArrHr = best.depHr + best.p90S / 3600;
  const evalArrHr = mode === 'conservative' ? p90ArrHr : typArrHr;
  const bufferMin = Math.max(0, Math.round((arriveByHour - evalArrHr) * 60));
  const isLastSample = best === samples[samples.length - 1];
  let note;
  if (isLastSample && arriveByHour - evalArrHr >= 1.5) {
    note = 'Latest departure slot in this window; pass time_of_day="afternoon_evening" or "all" for later departure hours.';
  } else if (mode === 'conservative') {
    note = 'Includes P90 uncertainty buffer to meet target arrival under slower-than-typical conditions.';
  } else if (p90ArrHr > arriveByHour + 1e-9) {
    note = 'Meets target on typical forecast; P90 arrival may run later. Use confidence_level="conservative" for P90 buffer.';
  } else {
    note = 'Meets target arrival on both typical and P90 estimates.';
  }

  return {
    target_arrival: targetClock,
    confidence_level: mode,
    feasible: true,
    leave_by_hour: Number(best.depHr.toFixed(2)),
    leave_by_clock: formatDecimalClock(best.depHr),
    expected_duration_s: best.typS,
    expected_duration_human: formatDurationHuman(best.typS),
    expected_arrival: formatDecimalClock(typArrHr),
    p90_arrival: formatDecimalClock(p90ArrHr),
    route: best.route || null,
    buffer_min: bufferMin,
    note,
  };
}
