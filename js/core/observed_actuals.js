/**
 * drive.ski - Pure Zero-Dependency Origin-Aware Observed Actuals Resolver
 *
 * Matches each Front Range origin to its own WB I-70 Morrison gateway entry
 * wave-front (`obs_bins`) and enforces door-to-door arrival-clock causality on
 * both WB and EB trips so future arrivals never display as `settled` actuals.
 */

const EMPTY_OBSERVED = Object.freeze({
  actualS: null,
  actualState: null,
  actualCovPct: null,
  actualMeanMph: null,
  actualClosed: false,
});

function finiteRound(val) {
  return Number.isFinite(val) ? Math.round(val) : null;
}

/**
 * Parse feed local clock (`YYYY-MM-DD HH:MM TZ`) into minutes since midnight
 * when its calendar date matches `dateIso` (or when `dateIso` is omitted).
 */
export function parseFeedNowMin(localTime, dateIso = null) {
  const m = String(localTime || '').match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  if (dateIso && m[1] !== dateIso) return null;
  const h = Number(m[2]);
  const min = Number(m[3]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return null;
  }
  return h * 60 + min;
}

function normalizeSingleBin(bin) {
  if (!bin || typeof bin !== 'object') return null;
  const covPct = finiteRound(bin.cov);
  if (bin.cl) {
    return { closed: true, mountainS: null, binSettled: false, covPct, meanMph: null };
  }
  if (!Number.isFinite(bin.s) || bin.s <= 0) return null;
  return {
    closed: false,
    mountainS: Number(bin.s),
    binSettled: bin.st === 'settled',
    covPct,
    meanMph: Number.isFinite(bin.mph) ? Number(bin.mph) : null,
  };
}

/**
 * Resolve a WB mountain-leg radar observation from 10-min gateway-entry bins
 * at exact `enterMin` (local minutes since midnight), strictly ignoring future
 * bins (`binMin > feedNowMin`). Linearly interpolates adjacent open brackets.
 */
export function lookupObservedBin(obsBins, enterMin, feedNowMin = null) {
  const step = Number(obsBins?.step_m);
  const entries = obsBins?.entries;
  if (!Number.isFinite(step) || step <= 0 || !entries || typeof entries !== 'object') {
    return null;
  }
  if (!Number.isFinite(enterMin)) return null;

  const loKey = Math.floor(enterMin / step) * step;
  const hiKey = loKey + step;
  const getCausalBin = (k) => {
    if (feedNowMin !== null && k > feedNowMin) return null;
    const raw = entries[String(k)];
    return raw && typeof raw === 'object' ? raw : null;
  };

  const loRaw = getCausalBin(loKey);
  const hiRaw = Math.abs(enterMin - loKey) < 1e-6 ? null : getCausalBin(hiKey);
  if (!loRaw && !hiRaw) return null;

  const lo = normalizeSingleBin(loRaw);
  const hi = normalizeSingleBin(hiRaw);
  if (lo && !hi) return lo;
  if (!lo && hi) return hi;
  if (!lo && !hi) return null;

  // Never interpolate a closure against an open duration; pick the closer entry bracket.
  if (lo.closed || hi.closed) {
    return enterMin - loKey <= hiKey - enterMin ? lo : hi;
  }

  const frac = Math.max(0, Math.min(1, (enterMin - loKey) / step));
  const mountainS = Math.round(lo.mountainS + frac * (hi.mountainS - lo.mountainS));
  const covPct =
    lo.covPct !== null && hi.covPct !== null
      ? Math.min(lo.covPct, hi.covPct)
      : (lo.covPct ?? hi.covPct ?? null);
  const meanMph =
    lo.meanMph !== null && hi.meanMph !== null
      ? Number((lo.meanMph + frac * (hi.meanMph - lo.meanMph)).toFixed(1))
      : (lo.meanMph ?? hi.meanMph ?? null);

  return {
    closed: false,
    mountainS,
    binSettled: lo.binSettled && hi.binSettled,
    covPct,
    meanMph,
  };
}

/**
 * Resolve door-to-door observed actuals for one candidate gateway hour with
 * strict pre-gateway suppression (WB) and door-to-door arrival causality (WB & EB).
 */
export function resolveObservedActual({ dir, hour, feederS, row, obsBins = null, feedNowMin = null }) {
  if (!row?.past || !Number.isFinite(hour) || !Number.isFinite(feederS)) {
    return { ...EMPTY_OBSERVED };
  }

  const depMin = Number(hour) * 60;
  const safeFeederS = Math.max(0, Number(feederS));
  const enterMin = depMin + safeFeederS / 60;

  // Causality Gate #1 (WB): origin has not even reached the I-70 gateway yet.
  if (dir === 'wb' && feedNowMin !== null && enterMin >= feedNowMin) {
    return { ...EMPTY_OBSERVED };
  }

  const hasBins = Boolean(
    dir === 'wb' &&
      obsBins &&
      Number(obsBins.step_m) > 0 &&
      obsBins.entries &&
      typeof obsBins.entries === 'object' &&
      Object.keys(obsBins.entries).length > 0,
  );

  if (hasBins) {
    const matched = lookupObservedBin(obsBins, enterMin, feedNowMin);
    if (!matched) return { ...EMPTY_OBSERVED };
    if (matched.closed) {
      return {
        actualS: null,
        actualState: null,
        actualCovPct: matched.covPct,
        actualMeanMph: null,
        actualClosed: true,
      };
    }
    const actualS = Math.round(safeFeederS + matched.mountainS);
    const arriveMin = depMin + actualS / 60;
    // Causality Gate #2: never mark settled before the user's own arrival clock.
    const actualState =
      feedNowMin !== null && arriveMin > feedNowMin
        ? 'inflight'
        : matched.binSettled
          ? 'settled'
          : 'inflight';
    return {
      actualS,
      actualState,
      actualCovPct: matched.covPct,
      actualMeanMph: finiteRound(matched.meanMph),
      actualClosed: false,
    };
  }

  // EB (origin-independent I-70 entry) or legacy WB feed without obs_bins
  const hasActS = Number.isFinite(row.act_s) && row.act_s > 0;
  if (Boolean(row.act_cl) && !hasActS) {
    return {
      actualS: null,
      actualState: null,
      actualCovPct: finiteRound(row.act_cov),
      actualMeanMph: null,
      actualClosed: true,
    };
  }
  if (!hasActS) return { ...EMPTY_OBSERVED };

  const actualS = Math.round(safeFeederS + row.act_s);
  const arriveMin = depMin + actualS / 60;
  const rawState = row.act_st === 'settled' || row.act_st === 'inflight' ? row.act_st : 'settled';
  const actualState = feedNowMin !== null && arriveMin > feedNowMin ? 'inflight' : rawState;

  return {
    actualS,
    actualState,
    actualCovPct: finiteRound(row.act_cov),
    actualMeanMph: finiteRound(row.act_mph),
    actualClosed: Boolean(row.act_cl),
  };
}
