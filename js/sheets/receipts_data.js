/**
 * drive.ski - Pure data normalization, range filtering, 10m dot globbing,
 * and 5m histogram binning for the simplified "How We Did" accuracy sheet.
 */

export const RANGE_META = {
  today: { label: 'Today', days: 1 },
  week: { label: 'Last week', days: 7 },
  month: { label: 'Last month', days: 30 },
};

export const TARGET_TOLERANCE_MIN = 15;
export const CLUSTER_WINDOW_MIN = 10;
export const HISTOGRAM_MIN_OBS = 16;
export const AXIS_LIMIT_MIN = 30;
export const HIST_BIN_WIDTH_MIN = 5;

function parseIsoDayMs(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function resolveTodayIso(receipts) {
  const m = String(receipts?.local_time || receipts?.generated_at_utc || '').match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

export function shortTripTitle(label, windowOrHour) {
  const clean = String(label || 'Corridor')
    .replace(/^I-70\s+WB\s*->\s*/i, '')
    .replace(/\s*->\s*I-70\s+EB$/i, ' → Home')
    .replace(/Breckenridge/gi, 'Breck')
    .replace(/->/g, '→')
    .trim();
  const hrMatch = String(windowOrHour || '').match(/^(\d{1,2}:\d{2}\s*[AP]M)/i);
  const clock = hrMatch ? hrMatch[1] : '';
  return clock ? `${clean} · ${clock}` : clean;
}

export function shortCorridorGroup(label) {
  const s = String(label || 'Corridor');
  if (/->\s*I-70\s+EB/i.test(s) || /\bEB\b/i.test(s)) return 'Going Home (I-70 EB)';
  return s
    .replace(/I-70\s+WB\s*->\s*/i, 'I-70 → ')
    .replace(/Breckenridge/gi, 'Breck')
    .replace(/->/g, '→')
    .trim();
}

/**
 * Extract clean, deduplicated user-facing observations from receipts.json.
 * Prioritizes current-build data when present; falls back to graded best-window
 * calls (never flooding skiers with retired pre-fix archive outliers).
 */
export function normalizeReceiptItems(receipts) {
  const currentRev = String(receipts?.summary?.model_rev || '');
  const gradedRaw = Array.isArray(receipts?.graded_receipts) ? receipts.graded_receipts : [];
  const hourlyRaw = Array.isArray(receipts?.hourly_postmortems) ? receipts.hourly_postmortems : [];

  const dedupGraded = new Map();
  for (const g of gradedRaw) {
    if (!Number.isFinite(g?.error_min)) continue;
    const key = `${g.target_date || ''}|${g.label || ''}|${g.best_window || ''}`;
    const prev = dedupGraded.get(key);
    if (!prev || (g.freeze_tag === 'd0_am' && prev.freeze_tag !== 'd0_am')) {
      dedupGraded.set(key, {
        targetDate: String(g.target_date || ''),
        label: String(g.label || ''),
        groupLabel: shortCorridorGroup(g.label),
        title: shortTripTitle(g.label, g.best_window),
        predictedHuman: g.predicted_trunk_human || g.predicted_duration_human || '--',
        actualHuman: g.actual_trunk_human || '--',
        errorMin: Number(g.error_min),
        within15: Math.abs(Number(g.error_min)) <= TARGET_TOLERANCE_MIN,
        modelRev: String(g.model_rev || ''),
        kind: 'window',
      });
    }
  }

  const items = [...dedupGraded.values()];
  const seenKeys = new Set(items.map((x) => `${x.targetDate}|${x.title}`));

  for (const h of hourlyRaw) {
    if (!Number.isFinite(h?.error_min)) continue;
    if (currentRev && h.model_rev !== currentRev) continue;
    const title = shortTripTitle(h.label || h.slug, h.hour_label || '');
    const key = `${h.target_date || ''}|${title}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    items.push({
      targetDate: String(h.target_date || ''),
      label: String(h.label || h.slug || ''),
      groupLabel: shortCorridorGroup(h.label || h.slug),
      title,
      predictedHuman: h.predicted_human || '--',
      actualHuman: h.actual_human || '--',
      errorMin: Number(h.error_min),
      within15: Math.abs(Number(h.error_min)) <= TARGET_TOLERANCE_MIN,
      modelRev: String(h.model_rev || ''),
      kind: 'hourly',
    });
  }

  return items;
}

export function filterItemsByRange(items, rangeKey, todayIso) {
  const meta = RANGE_META[rangeKey] || RANGE_META.today;
  const todayMs = parseIsoDayMs(todayIso);
  if (todayMs === null) return items.slice();
  const maxAgeMs = (meta.days - 1) * 86400000;
  return items.filter((item) => {
    const ms = parseIsoDayMs(item.targetDate);
    if (ms === null) return false;
    const age = todayMs - ms;
    return age >= 0 && age <= maxAgeMs;
  });
}

/**
 * Greedily cluster error observations within CLUSTER_WINDOW_MIN (10m) into
 * non-overlapping bubbles with sqrt-scaled radii.
 */
export function clusterDotObservations(errorsMin) {
  const clamped = errorsMin
    .filter((v) => Number.isFinite(v))
    .map((v) => Math.max(-AXIS_LIMIT_MIN, Math.min(AXIS_LIMIT_MIN, v)))
    .sort((a, b) => a - b);

  const clusters = [];
  for (const val of clamped) {
    const last = clusters[clusters.length - 1];
    if (last && val - last.minVal <= CLUSTER_WINDOW_MIN) {
      last.values.push(val);
      last.maxVal = val;
      last.mean = last.values.reduce((s, x) => s + x, 0) / last.values.length;
    } else {
      clusters.push({ values: [val], minVal: val, maxVal: val, mean: val });
    }
  }

  const mapped = clusters.map((c) => {
    const count = c.values.length;
    const r = count === 1 ? 5.5 : Math.min(15.5, 8.2 + Math.sqrt(count) * 2.1);
    const x = 160 + (c.mean / AXIS_LIMIT_MIN) * 144;
    const inTarget = Math.abs(c.mean) <= TARGET_TOLERANCE_MIN;
    return { count, mean: c.mean, r, x, inTarget };
  });

  for (let i = 1; i < mapped.length; i += 1) {
    const prev = mapped[i - 1];
    const cur = mapped[i];
    const minDist = prev.r + cur.r + 3;
    if (cur.x - prev.x < minDist) {
      cur.x = Math.min(308 - cur.r, prev.x + minDist);
    }
  }
  return mapped;
}

/**
 * Build 12 fixed 5-minute histogram bins across [-30, +30] minutes (Scale B).
 */
export function buildErrorHistogramBins(errorsMin) {
  const bins = [];
  for (let lo = -AXIS_LIMIT_MIN; lo < AXIS_LIMIT_MIN; lo += HIST_BIN_WIDTH_MIN) {
    const hi = lo + HIST_BIN_WIDTH_MIN;
    const center = (lo + hi) / 2;
    bins.push({
      lo,
      hi,
      center,
      count: 0,
      inTarget: Math.abs(center) <= TARGET_TOLERANCE_MIN,
    });
  }
  for (const raw of errorsMin) {
    if (!Number.isFinite(raw)) continue;
    const clamped = Math.max(-AXIS_LIMIT_MIN, Math.min(AXIS_LIMIT_MIN - 0.001, raw));
    const idx = Math.max(0, Math.min(bins.length - 1, Math.floor((clamped + AXIS_LIMIT_MIN) / HIST_BIN_WIDTH_MIN)));
    bins[idx].count += 1;
  }
  return bins;
}
