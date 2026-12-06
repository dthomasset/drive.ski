/**
 * drive.ski - Pure Paper + Bare Interactive Curve Controller (Hybrid A)
 *
 * Thin static PWA over precomputed v2.0 JSON (/api/v1/index.json,
 * /api/v1/feeders.json, and /api/v1/resorts/{slug}.json). Searched addresses
 * convert locally via OpenStreetMap Photon into an anonymous 6-char geohash
 * (~0.4 mi) and are discarded before touching URLs or storage.
 */

import {
  buildShortPath,
  encodeGeohash,
  isValidGeohash,
  normalizeDirection,
  normalizeResortSlug,
  parseLatLonString,
  parseRouteUrl,
} from './geohash.js';
import {
  CANONICAL_HUBS,
  DEFAULT_HUB_GEOHASH,
  buildTripViewModel,
  formatHourParts,
  resolveDetourNotice,
  resolveHourAlert,
} from './view_model.js';
import { attachCurveScrub, renderWaveCurve } from './curve.js';
import { looksLikeStreetQuery, searchLocalPlaces } from './places_search.js';
import { renderWhySheetContent } from './why_sheet.js';

const STORAGE_KEY = 'drive_ski_state_v2';
const PHOTON_URL = 'https://photon.komoot.io/api/';
const CO_BBOX = '-106.5,38.5,-104.2,40.9';

const state = {
  index: null,
  feeders: null,
  places: null,
  resortCache: new Map(),
  receipts: null,
  resort: 'breck',
  dir: 'wb',
  geohash: DEFAULT_HUB_GEOHASH,
  date: null,
  explicitDate: false,
  selectedHour: null,
  deferredPrompt: null,
  vm: null,
  curvePoints: [],
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = document.getElementById('ds-toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.hidden = true; }, 2200);
}

function hidePopover(id) {
  const el = document.getElementById(id);
  if (el && typeof el.hidePopover === 'function') {
    try { el.hidePopover(); } catch { /* already closed */ }
  }
}

function loadSavedState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistState() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ resort: state.resort, dir: state.dir, geohash: state.geohash }),
    );
  } catch { /* private mode */ }
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function getResortFeed(slug) {
  if (state.resortCache.has(slug)) return state.resortCache.get(slug);
  const data = await fetchJson(`api/v1/resorts/${slug}.json`);
  state.resortCache.set(slug, data);
  return data;
}

async function ensureReceiptsFeed() {
  if (state.receipts) return state.receipts;
  try {
    state.receipts = await fetchJson('api/v1/receipts.json');
  } catch {
    state.receipts = null;
  }
  return state.receipts;
}

function formatFreshClock(localTime) {
  const m = String(localTime || '').match(/(\d{2}):(\d{2})/);
  if (!m) return 'Live';
  const h24 = Number(m[1]);
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m[2]} ${ampm}`;
}

function syncBrowserUrl(vm) {
  const shortPath = buildShortPath({
    resort: state.resort,
    dir: state.dir,
    geohash: state.geohash,
    date: vm.date.date,
    includeDate: vm.date.key === 'outlook',
  });
  const shortEl = document.getElementById('ds-short-display');
  if (shortEl) shortEl.textContent = `drive.ski/${shortPath}`;
  try {
    window.history.replaceState(null, '', `./${shortPath}`);
  } catch { /* ignore */ }
}

function renderMadlib(vm) {
  const body = document.getElementById('ds-madlib-body');
  const dateWord = document.getElementById('ds-date-word');
  const originBtn = `<button type="button" class="ds-tap" popovertarget="ds-origin-pop" id="ds-origin-word">${esc(vm.origin.displayLabel)}</button>`;
  const resortBtn = `<button type="button" class="ds-tap" popovertarget="ds-resort-pop" id="ds-resort-word">${esc(vm.resort.short)}</button>`;
  body.innerHTML =
    vm.dir === 'wb'
      ? `${originBtn}<span class="ds-arrow" aria-hidden="true">→</span>${resortBtn}`
      : `${resortBtn}<span class="ds-arrow" aria-hidden="true">→</span>${originBtn}`;
  dateWord.textContent = vm.date.shortLabel;

  const sheetTitle = document.getElementById('ds-resort-sheet-title');
  if (sheetTitle) sheetTitle.textContent = vm.dir === 'wb' ? 'Destination' : 'Leaving Resort';
}

function renderHero(vm, activePt) {
  const timeEl = document.getElementById('ds-time');
  const statEl = document.getElementById('ds-stat');
  const detourEl = document.getElementById('ds-detour');
  const resetBtn = document.getElementById('ds-reset-best');

  const isScrubbed = state.selectedHour !== null;
  timeEl.classList.remove('ds-time--danger', 'ds-time--muted');
  if (detourEl) detourEl.hidden = true;

  if (!isScrubbed && vm.verdict === 'DONT_GO') {
    timeEl.textContent = 'Stay in Bed';
    timeEl.classList.add('ds-time--danger');
    resetBtn.hidden = true;
    statEl.innerHTML = `<strong>Closure active</strong><span>· ${esc(vm.resort.corridorId)}</span>`;
    return;
  }

  if (!isScrubbed && vm.pastWindow) {
    timeEl.textContent = 'Passed';
    timeEl.classList.add('ds-time--muted');
    resetBtn.textContent = 'Tomorrow';
    resetBtn.dataset.action = 'tomorrow';
    resetBtn.hidden = false;
    statEl.innerHTML = `<span>Today's ski window passed</span>`;
    return;
  }

  const displayPt = activePt || vm.hourly[0];
  if (!displayPt) {
    timeEl.textContent = '--:--';
    statEl.textContent = 'No timing available';
    resetBtn.hidden = true;
    return;
  }

  const parts = formatHourParts(displayPt.hour);
  timeEl.innerHTML = `${esc(parts.main)}<span class="ds-ampm">${esc(parts.ampm)}</span>`;

  if (isScrubbed && vm.bestHour !== null && displayPt.hour !== vm.bestHour) {
    resetBtn.textContent = 'Best';
    resetBtn.dataset.action = 'best';
    resetBtn.hidden = false;
  } else if (isScrubbed && vm.pastWindow) {
    resetBtn.textContent = 'Tomorrow';
    resetBtn.dataset.action = 'tomorrow';
    resetBtn.hidden = false;
  } else {
    resetBtn.hidden = true;
  }

  if (displayPt.past && Number.isFinite(displayPt.actualS)) {
    const isInflight = displayPt.actualState === 'inflight';
    const routeTag = !displayPt.actualMatchesWin && displayPt.actualRoute ? ` ${displayPt.actualRoute}` : '';
    const actualTxt = isInflight
      ? `~${displayPt.actualHuman}${routeTag} en route`
      : `${displayPt.actualHuman}${routeTag} actual`;
    const estHuman = displayPt.actualForecastHuman || displayPt.durationHuman;
    const estPrefix =
      !displayPt.actualMatchesWin && displayPt.actualForecastRoute
        ? `${displayPt.actualForecastRoute} est.`
        : 'est.';
    const delta = displayPt.actualDeltaMin;
    let deltaHtml = '';
    if (Number.isFinite(delta)) {
      if (delta < 0) {
        deltaHtml = `<span class="ds-delta ds-delta--fast">(−${Math.abs(delta)}m)</span>`;
      } else if (delta > 0) {
        deltaHtml = `<span class="ds-delta ds-delta--slow">(+${delta}m)</span>`;
      } else {
        deltaHtml = `<span class="ds-delta ds-delta--flat">(on est.)</span>`;
      }
    }
    statEl.innerHTML =
      `<strong>${esc(actualTxt)}</strong>` +
      `<span>· ${esc(estPrefix)} ${esc(estHuman)}</span>` +
      deltaHtml;
    return;
  }

  if (displayPt.past && displayPt.actualClosed) {
    const routeTxt = displayPt.actualRoute || vm.resort.corridorId;
    statEl.innerHTML =
      `<strong>Closed on ${esc(routeTxt)}</strong>` +
      `<span>· est. ${esc(displayPt.durationHuman)}</span>`;
    return;
  }

  const ptConf = Math.round(displayPt.confidence ?? vm.confidencePct);
  const ptTier = ptConf >= 70 ? 'high' : ptConf >= 45 ? 'mid' : 'low';
  const dotCls =
    ptTier === 'low'
      ? 'ds-conf-dot ds-conf-dot--low'
      : ptTier === 'mid'
        ? 'ds-conf-dot ds-conf-dot--mid'
        : 'ds-conf-dot';

  const routeTxt = displayPt.routeShort || vm.recommendedRouteShort || vm.resort.corridorId;
  statEl.innerHTML =
    `<strong>${esc(displayPt.durationHuman)}</strong>` +
    `<span>· ${esc(routeTxt)}</span>` +
    `<span>·</span>` +
    `<span class="${dotCls}">${ptConf}%</span>`;

  const detour = resolveDetourNotice(vm, displayPt);
  if (detourEl && detour) {
    detourEl.innerHTML =
      `<span class="ds-detour__dot" aria-hidden="true"></span>` +
      `<span class="ds-detour__route">Detour: ${esc(detour.detourName)}</span>` +
      `<span class="ds-detour__sep" aria-hidden="true">·</span>` +
      `<span class="ds-detour__cause">${esc(detour.closedLabel)}</span>`;
    detourEl.hidden = false;
  }
}

function renderConfidence(vm, activePt) {
  const bar = document.getElementById('ds-conf-bar');
  const txt = document.getElementById('ds-conf-text');
  const alertEl = document.getElementById('ds-alert-text');

  const viewingObserved = Boolean(activePt?.past && (Number.isFinite(activePt.actualS) || activePt.actualClosed));
  if (viewingObserved) {
    const hasCov = Number.isFinite(activePt.actualCovPct);
    const covPct = hasCov ? Math.round(activePt.actualCovPct) : 100;
    bar.value = covPct;
    bar.classList.remove('ds-hairline--mid', 'ds-hairline--low');
    if (hasCov && covPct < 80) bar.classList.add('ds-hairline--mid');
    txt.textContent = hasCov ? `CDOT radar · ${covPct}% measured` : 'CDOT radar';
  } else {
    const confPct = Math.round(activePt?.confidence ?? vm.confidencePct);
    const confTier = confPct >= 70 ? 'high' : confPct >= 45 ? 'mid' : 'low';

    bar.value = confPct;
    bar.classList.remove('ds-hairline--mid', 'ds-hairline--low');
    if (confTier === 'mid') bar.classList.add('ds-hairline--mid');
    if (confTier === 'low') bar.classList.add('ds-hairline--low');

    const sourceTag =
      vm.resort.trafficModel === 'live_virtual_detectors_only'
        ? 'Live flow + NWS'
        : vm.resort.dataQuality === 'low_unmeasured'
          ? 'Baseline + NWS'
          : 'CDOT + NWS';
    txt.textContent = `${confPct}% · ${sourceTag}`;
  }

  const hourAlert = resolveHourAlert(vm, activePt);
  alertEl.className = '';
  if (hourAlert.headline) {
    alertEl.textContent = hourAlert.headline;
    alertEl.className = hourAlert.tone === 'danger' ? 'ds-meta-danger' : 'ds-meta-warn';
  } else {
    alertEl.textContent = '';
  }
}

function renderWhySheet(vm, activePt) {
  renderWhySheetContent({
    titleEl: document.getElementById('ds-why-title'),
    subEl: document.getElementById('ds-why-sub'),
    bodyEl: document.getElementById('ds-why-body'),
    vm,
    activePt,
    onJumpHour: (hr) => {
      hidePopover('ds-why-pop');
      selectHour(hr);
    },
  });
}

function renderPickers(vm) {
  const hubGrid = document.getElementById('ds-hub-grid');
  if (hubGrid) {
    hubGrid.innerHTML = CANONICAL_HUBS.map(
      (h) =>
        `<button type="button" class="ds-choice" data-geohash="${h.geohash}" aria-pressed="${vm.origin.snapped && vm.origin.hubId === h.id}">${esc(h.short)}</button>`,
    ).join('');
    hubGrid.querySelectorAll('.ds-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.geohash = btn.dataset.geohash;
        state.selectedHour = null;
        persistState();
        hidePopover('ds-origin-pop');
        renderAll();
      });
    });
  }

  const resortGrid = document.getElementById('ds-resort-grid');
  if (resortGrid && state.index?.resorts) {
    resortGrid.innerHTML = state.index.resorts
      .map(
        (r) =>
          `<button type="button" class="ds-choice" data-slug="${esc(r.slug)}" aria-pressed="${r.slug === state.resort}">${esc(r.name)}</button>`,
      )
      .join('');
    resortGrid.querySelectorAll('.ds-choice').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.resort = btn.dataset.slug;
        state.selectedHour = null;
        persistState();
        hidePopover('ds-resort-pop');
        await loadAndRender();
      });
    });
  }

  const dateGrid = document.getElementById('ds-date-grid');
  if (dateGrid) {
    dateGrid.innerHTML = vm.dayOptions
      .map(
        (d) =>
          `<button type="button" class="ds-choice" data-date="${esc(d.date)}" aria-pressed="${d.date === vm.date.date}">${esc(d.shortLabel)}</button>`,
      )
      .join('');
    dateGrid.querySelectorAll('.ds-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.date = btn.dataset.date;
        state.explicitDate = true;
        state.selectedHour = null;
        hidePopover('ds-date-pop');
        renderAll();
      });
    });
  }
}

function formatSignedMin(val) {
  if (!Number.isFinite(val)) return '--';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(1)}m`;
}

function renderPostmortemRow(title, meta, pm) {
  const cause = pm?.cause_label || 'Postmortem';
  const code = pm?.cause_code || '';
  const pillCls = code === 'ON_TARGET' ? 'ds-pm-tag ds-pm-tag--ok' : (code === 'FALSE_CLOSURE_DETOUR' || code === 'MISSED_CLOSURE_OR_CRASH' ? 'ds-pm-tag ds-pm-tag--alert' : 'ds-pm-tag');
  const expl = pm?.explanation ? `<span class="ds-pm-expl">${esc(pm.explanation)}</span>` : '';
  return (
    `<div class="ds-receipt-row">` +
      `<div class="ds-pm-head"><strong>${esc(title)}</strong><span class="${pillCls}">${esc(cause)}</span></div>` +
      `<span class="ds-pm-meta">${esc(meta)}</span>` +
      expl +
    `</div>`
  );
}

async function renderReceiptsSheet() {
  const body = document.getElementById('ds-receipts-body');
  if (!body) return;
  const receipts = await ensureReceiptsFeed();
  if (!receipts) {
    body.textContent = 'Receipts feed unavailable right now.';
    return;
  }
  const sum = receipts.summary || {};
  const diag = receipts.postmortem_diagnostics || {};
  const selfImp = receipts.self_improvement || null;
  const hourly = receipts.hourly_postmortems || [];
  const graded = receipts.graded_receipts || [];
  const pending = receipts.pending_calls || [];
  const bench = receipts.baseline_benchmark || null;

  const scopeBadge = diag.scope === 'pre_fix_archive' ? ' (pre-fix archive)' : (sum.model_rev ? ` (build ${sum.model_rev})` : '');
  const head =
    `<div class="ds-kv"><span>Mean abs error${esc(scopeBadge)}</span><strong>${Number.isFinite(sum.mae_min) ? esc(`+/- ${sum.mae_min.toFixed(1)} min`) : 'pending'}</strong></div>` +
    (Number.isFinite(sum.mean_bias_min)
      ? `<div class="ds-kv"><span>Signed bias</span><strong>${esc(`${formatSignedMin(sum.mean_bias_min)} (${sum.mean_bias_min < 0 ? 'ran high' : (sum.mean_bias_min > 0 ? 'ran low' : 'balanced')})`)}</strong></div>`
      : '') +
    (Number.isFinite(sum.within_15m_pct)
      ? `<div class="ds-kv"><span>Within 15 min</span><strong>${esc(`${sum.within_15m_pct}%`)}</strong></div>`
      : '') +
    `<div class="ds-kv"><span>Postmortems logged</span><strong>${esc(`${sum.current_build_count ?? 0} current · ${sum.archive_count ?? 0} archive`)}</strong></div>` +
    (sum.false_closure_count > 0
      ? `<div class="ds-kv"><span>False closure alerts</span><strong>${esc(`${sum.false_closure_count}${diag.scope === 'pre_fix_archive' ? ' (pre-fix)' : ''}`)}</strong></div>`
      : '');

  let selfImpHtml = '';
  if (selfImp) {
    const l1 = selfImp.loop1_calibration || {};
    const l2 = selfImp.loop2_triage || {};
    const gainTxt = Number.isFinite(l1.last_replay_mae_delta_min) ? ` · replay ${formatSignedMin(l1.last_replay_mae_delta_min)}` : '';
    const l1Meta = `rev ${l1.cal_rev || 'base'} · overlap ${(l1.weather_otis_overlap_factor ?? 1).toFixed(2)}x · wx ${(l1.weather_delay_scale ?? 1).toFixed(2)}x · peak ${(l1.bpr_peak_scale ?? 1).toFixed(2)}x${gainTxt}`;
    const l2Meta = `${l2.open_structural_issues ?? 0} open · ${l2.candidate_fixes_pending_review ?? 0} candidate fix · ${l2.auto_resolved_issues ?? 0} resolved`;
    selfImpHtml =
      `<div class="ds-section-label">Self-Improvement Loops</div>` +
      `<div class="ds-receipt-row"><strong>Loop 1 · Bounded Bayesian Calibration</strong><span class="ds-pm-meta">${esc(l1Meta)}</span></div>` +
      `<div class="ds-receipt-row"><strong>Loop 2 · Structural Triage</strong><span class="ds-pm-meta">${esc(l2Meta)}</span></div>`;
  }

  const tuning = (diag.tuning_recommendations || []).slice(0, 3);
  const tuningHtml = tuning.length > 0
    ? `<div class="ds-section-label">Tuning Signals</div>` +
      `<div class="ds-note-box">${tuning.map((t) => `<div>• ${esc(t)}</div>`).join('')}</div>`
    : '';

  // Prioritize the currently selected resort so graph spikes are explained first.
  const sortedHourly = [...hourly].sort((a, b) => {
    const aMatch = a.slug === state.resort ? 0 : 1;
    const bMatch = b.slug === state.resort ? 0 : 1;
    return aMatch - bMatch;
  });
  const hourlyHtml = sortedHourly.length > 0
    ? `<div class="ds-section-label">Hourly Curve Postmortems</div>` +
      sortedHourly.slice(0, 8).map((item) => {
        const title = `${item.label || item.slug} · ${item.hour_label || `${item.hour}:00`}`;
        const errPart = Number.isFinite(item.error_min) ? ` (${formatSignedMin(item.error_min)})` : '';
        const mphPart = Number.isFinite(item.actual_mean_mph) ? ` · ${Math.round(item.actual_mean_mph)} mph` : '';
        const meta = `${item.target_date} · pred ${item.predicted_human || '--'} vs actual ${item.actual_human || '--'}${errPart}${mphPart}`;
        return renderPostmortemRow(title, meta, item.postmortem);
      }).join('')
    : '';

  const gradedHtml = graded.length > 0
    ? `<div class="ds-section-label">Graded Best-Window Calls</div>` +
      graded.slice(0, 8).map((item) => {
        const title = `${item.label || item.slug} (${item.freeze_tag || 'frozen'})`;
        const predH = item.predicted_trunk_human || item.predicted_duration_human || '--';
        const actH = item.actual_trunk_human || '--';
        const errPart = Number.isFinite(item.error_min) ? ` (${formatSignedMin(item.error_min)})` : '';
        const mphPart = Number.isFinite(item.actual_mean_mph) ? ` · ${Math.round(item.actual_mean_mph)} mph` : '';
        const meta = `${item.target_date} ${item.best_window || ''} · pred ${predH} vs actual ${actH}${errPart}${mphPart}`;
        return renderPostmortemRow(title, meta, item.postmortem);
      }).join('')
    : (pending.length > 0
      ? `<div class="ds-section-label">Pending Frozen Calls</div>` +
        pending.slice(0, 6).map((item) => {
          const title = `${item.label || item.slug} (${item.freeze_tag || 'frozen'})`;
          const meta = `${item.target_date} · call ${item.best_window || '--'} · pred ${item.predicted_trunk_human || '--'} (${item.verdict || 'pending'})`;
          return `<div class="ds-receipt-row"><strong>${esc(title)}</strong><span class="ds-pm-meta">${esc(meta)}</span></div>`;
        }).join('')
      : '');

  const matchups = bench?.radar_matchups || [];
  const benchHtml = matchups.length > 0
    ? `<div class="ds-section-label">Baseline Benchmark (CDOT Radar)</div>` +
      matchups.map((m) => {
        const name = m.label || 'CDOT OTIS Seasonal';
        const detail = `Drive.Ski ${m.drive_ski_error} vs ${name} ${m.baseline_error} (delta ${m.delta}, n=${m.common_observations})`;
        return `<div class="ds-receipt-row"><strong>vs ${esc(name)}</strong><span class="ds-pm-meta">${esc(detail)}</span></div>`;
      }).join('') +
      (bench.drive_ski_refinement_gain && bench.drive_ski_refinement_gain !== 'n/a'
        ? `<p class="ds-hint">Horizon refinement (6-24h to 1-6h): ${esc(bench.drive_ski_refinement_gain)} tighter as departure nears.</p>`
        : '')
    : '';

  body.innerHTML =
    `<div>${head}</div>` +
    `<p class="ds-hint">Every frozen forecast and settled hour is graded against CDOT Wavetronix radar with automatic root-cause postmortems.</p>` +
    tuningHtml +
    selfImpHtml +
    hourlyHtml +
    gradedHtml +
    benchHtml +
    `<div class="ds-links-row"><a href="api/v1/receipts.json" target="_blank" rel="noopener">Full receipts.json</a></div>`;
}

function selectHour(hr) {
  if (!state.vm) return;
  const next = hr === state.vm.bestHour && !state.vm.pastWindow ? null : hr;
  if (next !== state.selectedHour) {
    state.selectedHour = next;
    renderAll();
  }
}

function renderAll() {
  const resortFeed = state.resortCache.get(state.resort);
  if (!resortFeed) return;

  const vm = buildTripViewModel({
    resortFeed,
    feeders: state.feeders,
    geohash: state.geohash,
    dir: state.dir,
    dateIso: state.explicitDate ? state.date : null,
  });
  if (!vm) return;
  state.vm = vm;
  state.date = vm.date.date;

  const freshEl = document.getElementById('ds-fresh');
  if (freshEl) freshEl.textContent = formatFreshClock(vm.localTime);

  const activeHour = state.selectedHour !== null ? state.selectedHour : vm.bestHour;
  const activePt =
    (activeHour !== null ? vm.hourly.find((h) => h.hour === activeHour) : null) ||
    (!vm.pastWindow ? vm.hourly[0] : null);

  renderMadlib(vm);
  renderHero(vm, activePt);
  state.curvePoints = renderWaveCurve({
    host: document.getElementById('ds-wave-host'),
    axis: document.getElementById('ds-axis'),
    vm,
    activePt,
    isScrubbed: state.selectedHour !== null,
    onSelectHour: selectHour,
  });
  renderConfidence(vm, activePt);
  renderPickers(vm);
  renderWhySheet(vm, activePt);
  syncBrowserUrl(vm);
  document.title = `${vm.origin.displayLabel} -> ${vm.resort.short} | drive.ski`;
}

async function loadAndRender() {
  try {
    await getResortFeed(state.resort);
    renderAll();
  } catch {
    const statEl = document.getElementById('ds-stat');
    if (statEl) statEl.textContent = 'Unable to load corridor feed.';
  }
}

function wireOriginSearch() {
  const input = document.getElementById('ds-address-input');
  const suggest = document.getElementById('ds-suggest');
  const gpsBtn = document.getElementById('ds-gps-btn');
  if (!input || !suggest) return;

  const selectZone = (gh) => {
    state.geohash = gh;
    state.selectedHour = null;
    input.value = '';
    suggest.hidden = true;
    suggest.innerHTML = '';
    persistState();
    hidePopover('ds-origin-pop');
    renderAll();
    showToast(`Anonymous zone ${state.geohash}`);
  };

  const runOptInStreetLookup = async (q) => {
    suggest.innerHTML = '<div class="ds-suggest__item"><span>Searching OpenStreetMap...</span></div>';
    suggest.hidden = false;
    try {
      const res = await fetch(`${PHOTON_URL}?q=${encodeURIComponent(q)}&bbox=${CO_BBOX}&limit=5`);
      if (!res.ok) throw new Error('photon');
      const data = await res.json();
      const feats = (data.features || []).filter((f) => Array.isArray(f.geometry?.coordinates));
      if (feats.length === 0) {
        suggest.innerHTML = '<div class="ds-suggest__item"><span>No street matches found in Colorado</span></div>';
        return;
      }
      suggest.innerHTML = feats
        .map((f, idx) => {
          const [lon, lat] = f.geometry.coordinates;
          const gh = encodeGeohash(lat, lon, 6);
          const p = f.properties || {};
          const label = [p.housenumber && p.street ? `${p.housenumber} ${p.street}` : p.name || p.street, p.city || p.county]
            .filter(Boolean)
            .slice(0, 2)
            .join(', ') || 'Colorado';
          return `<button type="button" class="ds-suggest__item" data-idx="${idx}" role="option"><span>${esc(label)}</span><span class="ds-suggest__sub">${gh}</span></button>`;
        })
        .join('');
      suggest.querySelectorAll('.ds-suggest__item').forEach((btn) => {
        btn.addEventListener('click', () => {
          const [lon, lat] = feats[Number(btn.dataset.idx)].geometry.coordinates;
          selectZone(encodeGeohash(lat, lon, 6));
        });
      });
    } catch {
      suggest.innerHTML = '<div class="ds-suggest__item"><span>Street lookup unavailable; pick a city or ZIP</span></div>';
    }
  };

  input.addEventListener('input', () => {
    const q = input.value.trim();
    if (q.length < 2) {
      suggest.hidden = true;
      suggest.innerHTML = '';
      return;
    }

    const direct = parseLatLonString(q);
    if (direct) {
      const gh = encodeGeohash(direct.lat, direct.lon, 6);
      suggest.innerHTML = `<button type="button" class="ds-suggest__item" role="option"><span>Use coordinates</span><span class="ds-suggest__sub">${gh}</span></button>`;
      suggest.hidden = false;
      suggest.querySelector('button').addEventListener('click', () => selectZone(gh));
      return;
    }

    const matches = searchLocalPlaces(state.places, q, 6);
    const itemsHtml = matches
      .map(
        (m, idx) =>
          `<button type="button" class="ds-suggest__item" data-local="${idx}" role="option"><span>${esc(m.label)} <span style="color:var(--muted);font-weight:400;">· ${esc(m.sub)}</span></span><span class="ds-suggest__sub">${m.geohash}</span></button>`,
      )
      .join('');

    const showStreetOptIn = looksLikeStreetQuery(q) || (matches.length === 0 && q.length >= 4);
    const optInHtml = showStreetOptIn
      ? `<button type="button" class="ds-suggest__item" data-street="1" role="option"><span>Search exact street via OpenStreetMap →</span><span class="ds-suggest__sub">opt-in</span></button>`
      : '';

    if (!itemsHtml && !optInHtml) {
      suggest.hidden = true;
      suggest.innerHTML = '';
      return;
    }

    suggest.innerHTML = itemsHtml + optInHtml;
    suggest.hidden = false;
    suggest.querySelectorAll('[data-local]').forEach((btn) => {
      btn.addEventListener('click', () => selectZone(matches[Number(btn.dataset.local)].geohash));
    });
    suggest.querySelector('[data-street]')?.addEventListener('click', () => runOptInStreetLookup(q));
  });

  gpsBtn?.addEventListener('click', () => {
    if (!navigator.geolocation) return showToast('Location unavailable');
    navigator.geolocation.getCurrentPosition(
      (pos) => selectZone(encodeGeohash(pos.coords.latitude, pos.coords.longitude, 6)),
      () => showToast('Location permission denied'),
      { enableHighAccuracy: false, timeout: 7000 },
    );
  });
}

function wireControls() {
  document.getElementById('ds-flip-dir')?.addEventListener('click', () => {
    state.dir = state.dir === 'wb' ? 'eb' : 'wb';
    state.selectedHour = null;
    persistState();
    renderAll();
  });

  document.getElementById('ds-reset-best')?.addEventListener('click', (e) => {
    if (e.currentTarget.dataset.action === 'tomorrow' && state.vm) {
      const tmrw = state.vm.dayOptions.find((d) => d.key === 'tomorrow');
      if (tmrw) {
        state.date = tmrw.date;
        state.explicitDate = true;
      }
    }
    state.selectedHour = null;
    renderAll();
  });

  const getShareUrl = () => {
    const shortPath = buildShortPath({
      resort: state.resort,
      dir: state.dir,
      geohash: state.geohash,
      date: state.date,
      includeDate: state.vm?.date?.key === 'outlook',
    });
    return `https://drive.ski/${shortPath}`;
  };

  document.getElementById('ds-copy-btn')?.addEventListener('click', async () => {
    const url = getShareUrl();
    try {
      await navigator.clipboard.writeText(url);
      showToast('Copied anonymous link');
    } catch {
      showToast(url);
    }
  });

  document.getElementById('ds-share-btn')?.addEventListener('click', async () => {
    const url = getShareUrl();
    const vm = state.vm;
    const text = vm
      ? `${vm.origin.displayLabel} ${vm.dir === 'wb' ? '->' : '<-'} ${vm.resort.short} (${vm.date.shortLabel})`
      : 'drive.ski';
    if (navigator.share) {
      try {
        await navigator.share({ title: 'drive.ski', text, url });
        return;
      } catch { /* cancelled */ }
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast('Copied share link');
    } catch {
      showToast(url);
    }
  });

  document.getElementById('ds-receipts-pop')?.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open') renderReceiptsSheet();
  });

  const installBtn = document.getElementById('ds-install-btn');
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredPrompt = e;
    if (installBtn) installBtn.hidden = false;
  });
  installBtn?.addEventListener('click', async () => {
    if (!state.deferredPrompt) return;
    state.deferredPrompt.prompt();
    await state.deferredPrompt.userChoice;
    state.deferredPrompt = null;
    installBtn.hidden = true;
  });

  attachCurveScrub(document.getElementById('ds-wave-host'), () => state.curvePoints, selectHour);
  wireOriginSearch();
}

async function init() {
  const saved = loadSavedState();
  const parsed = parseRouteUrl(window.location.search, window.location.hash, window.location.pathname);

  state.resort = normalizeResortSlug(parsed.resort) || normalizeResortSlug(saved.resort) || 'breck';
  state.dir = normalizeDirection(parsed.dir) || normalizeDirection(saved.dir) || 'wb';
  state.geohash =
    (isValidGeohash(parsed.geohash) && parsed.geohash) ||
    (isValidGeohash(saved.geohash) && saved.geohash) ||
    DEFAULT_HUB_GEOHASH;
  if (parsed.date) {
    state.date = parsed.date;
    state.explicitDate = true;
  }

  wireControls();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  try {
    const [indexData, feedersData, placesData] = await Promise.all([
      fetchJson('api/v1/index.json'),
      fetchJson('api/v1/feeders.json').catch(() => null),
      fetchJson('api/v1/places.json').catch(() => null),
      getResortFeed(state.resort),
    ]);
    state.index = indexData;
    state.feeders = feedersData;
    state.places = placesData;
    renderAll();
  } catch {
    const statEl = document.getElementById('ds-stat');
    if (statEl) statEl.textContent = 'Unable to load live feed.';
  }
}

init();
