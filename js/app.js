/**
 * drive.ski - Pure Paper + Bare Interactive Curve Controller (Hybrid A)
 *
 * Thin static PWA over precomputed v2.0 JSON (/api/v1/index.json,
 * /api/v1/feeders.json, and /api/v1/resorts/{slug}.json). Colorado ZIP codes,
 * cities, and GPS resolve 100% locally into an anonymous 6-char geohash (~0.4 mi).
 */

import {
  buildShortPath,
  encodeGeohash,
  hasOutOfRangeGeohashParam,
  isInColoradoBounds,
  isInColoradoGeohash,
  normalizeDirection,
  normalizeResortSlug,
  parseLatLonString,
  parseRouteUrl,
} from './geohash.js';
import {
  CANONICAL_HUBS,
  DEFAULT_HUB_GEOHASH,
  buildReceiptsSupplements,
  buildReliabilityMeter,
  buildTripViewModel,
  formatHeroBounds,
  formatHourParts,
  resolveDefaultActiveHour,
  resolveDetourNotice,
  resolveFeedFreshness,
  resolveHourAlert,
} from './view_model.js';
import { attachCurveScrub, renderWaveCurve } from './curve.js';
import { looksLikeStreetQuery, searchLocalPlaces } from './places_search.js';
import { renderWhySheetContent } from './why_sheet.js';
import { renderReceiptsSheetContent } from './sheets/receipts.js';
import {
  LIVE_REFRESH_INTERVAL_MS,
  RECEIPTS_CACHE_TTL_MS,
  RESORT_CACHE_TTL_MS,
  VISIBILITY_REFRESH_MIN_AGE_MS,
  bindLiveRefreshLifecycle,
  createTtlFeedCache,
  isPickerPopoverOpen,
  isPopoverOpen,
} from './core/live_refresh.js';
import {
  analytics,
  bindAppLinkAndErrorTracking,
  buildTripEventProps,
  isOriginOutsideGrid,
  sanitizeErrorSource,
  toCoarseOriginZone,
  trackDebouncedSearchMiss,
} from './analytics.js';

const STORAGE_KEY = 'drive_ski_state_v2';

const state = {
  index: null,
  feeders: null,
  places: null,
  resortCache: createTtlFeedCache({ ttlMs: RESORT_CACHE_TTL_MS }),
  receiptsCache: createTtlFeedCache({ ttlMs: RECEIPTS_CACHE_TTL_MS }),
  resort: 'breck',
  dir: 'wb',
  geohash: DEFAULT_HUB_GEOHASH,
  date: null,
  explicitDate: false,
  selectedHour: null,
  receiptsRange: 'today',
  receiptsPickerOpen: false,
  deferredPrompt: null,
  vm: null,
  curvePoints: [],
  pendingTripTrigger: 'initial',
  lastTripEventKey: '',
  scrubTimer: null,
  searchMissTimer: { id: null },
  lastSearchMissKey: { value: '' },
  liveRefresh: null,
  pendingRefreshRender: false,
  lastRenderedHour: null,
  swRegistration: null,
};

function buildTripProps(vm, activePt = null) {
  if (!vm) return {};
  const defHr = resolveDefaultActiveHour(vm);
  const pt = activePt || (defHr !== null ? vm.hourly.find((h) => h.hour === defHr) : vm.hourly[0]) || null;
  return buildTripEventProps({
    vm,
    activePt: pt,
    feeders: state.feeders,
    resortFeed: state.resortCache.get(state.resort),
    fallbackResort: state.resort,
    fallbackDir: state.dir,
    fallbackGeohash: state.geohash,
    detourActive: Boolean(pt && resolveDetourNotice(vm, pt)),
    hasAlert: Boolean(resolveHourAlert(vm, pt).headline),
  });
}

function trackOriginChoice(method) {
  analytics.track('origin_selected', {
    method,
    origin_zone: toCoarseOriginZone(state.geohash),
    origin_hub_id: state.vm?.origin?.hubId || null,
    origin_snapped: Boolean(state.vm?.origin?.snapped),
    origin_outside_grid: isOriginOutsideGrid(state.vm?.origin, state.feeders),
  });
}

function trackClientError(errorKind, err, sourceFile = 'js/app.js', line = null) {
  analytics.track('client_error', {
    error_kind: errorKind,
    error_name: err?.name || 'Error',
    source_file: sanitizeErrorSource(sourceFile),
    line,
    resort: state.resort,
  });
}

function trackTripView(vm, activePt) {
  const trigger = state.pendingTripTrigger;
  if (!trigger || !vm) return;
  state.pendingTripTrigger = null;
  const props = buildTripProps(vm, activePt);
  const key = `${props.resort}|${props.dir}|${props.target_date}|${props.origin_zone}|${trigger}`;
  if (key === state.lastTripEventKey && trigger !== 'initial') return;
  state.lastTripEventKey = key;
  analytics.track('trip_viewed', { ...props, trigger });
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

async function fetchJson(url, { cache = 'no-cache' } = {}) {
  const res = await fetch(url, { cache });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function getResortFeed(slug, { force = false, fallbackToStale = true } = {}) {
  return state.resortCache.load(
    slug,
    () => fetchJson(`api/v1/resorts/${slug}.json`),
    { force, fallbackToStale },
  );
}

async function ensureReceiptsFeed({ force = false } = {}) {
  try {
    return await state.receiptsCache.load(
      'receipts',
      () => fetchJson('api/v1/receipts.json'),
      { force, fallbackToStale: true },
    );
  } catch {
    return state.receiptsCache.get('receipts');
  }
}

function updateFreshnessIndicator(vm) {
  const freshEl = document.getElementById('ds-fresh');
  if (!freshEl || !vm) return;
  const fresh = resolveFeedFreshness({
    generatedAtUtc: vm.generatedAtUtc,
    localTime: vm.localTime,
  });
  freshEl.hidden = !fresh.isStale;
  freshEl.classList.toggle('ds-fresh--stale', fresh.isStale);
  freshEl.textContent = fresh.isStale ? fresh.text : '';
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

  const isScrubbed = state.selectedHour !== null;
  timeEl.classList.remove('ds-time--danger', 'ds-time--muted');
  if (detourEl) detourEl.hidden = true;

  if (!isScrubbed && vm.verdict === 'DONT_GO') {
    timeEl.textContent = 'Stay in Bed';
    timeEl.classList.add('ds-time--danger');
    statEl.innerHTML = `<strong>Closure active</strong><span>· ${esc(vm.resort.corridorId)}</span>`;
    return;
  }

  if (!isScrubbed && vm.pastWindow) {
    timeEl.textContent = 'Passed';
    timeEl.classList.add('ds-time--muted');
    statEl.innerHTML = `<span>${vm.date?.key === 'today' ? "Today's ski window passed" : 'No viable ski window'}</span>`;
    return;
  }

  const displayPt = activePt || vm.hourly[0];
  if (!displayPt) {
    timeEl.textContent = '--:--';
    statEl.textContent = 'No timing available';
    return;
  }

  const parts = formatHourParts(displayPt.hour);
  timeEl.innerHTML = `${esc(parts.main)}<span class="ds-ampm">${esc(parts.ampm)}</span>`;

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

  const baseDur = displayPt.durationHuman || '';
  const boundsTxt = formatHeroBounds(displayPt);
  const boundsHtml = boundsTxt ? ` <span class="ds-bounds">${esc(boundsTxt)}</span>` : '';
  const routeTxt = displayPt.routeShort || vm.recommendedRouteShort || vm.resort.corridorId;
  statEl.innerHTML =
    `<strong>${esc(baseDur)}</strong>${boundsHtml}` +
    `<span>· ${esc(routeTxt)}</span>`;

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
  const secEl = document.getElementById('ds-meta-section');
  const obsEl = document.getElementById('ds-obs-text');
  const alertEl = document.getElementById('ds-alert-text');
  if (!secEl || !obsEl || !alertEl) return;

  const isPastView = Boolean((!activePt && vm?.pastWindow) || activePt?.past);
  const obsText = isPastView ? buildReliabilityMeter(vm, activePt).text : '';
  obsEl.textContent = obsText;

  const hourAlert = resolveHourAlert(vm, activePt);
  alertEl.className = '';
  if (hourAlert.headline) {
    alertEl.textContent = hourAlert.headline;
    alertEl.className = hourAlert.tone === 'danger' ? 'ds-meta-danger' : 'ds-meta-warn';
  } else {
    alertEl.textContent = '';
  }
  secEl.hidden = !obsText && !hourAlert.headline;
}

function renderWhySheet(vm, activePt) {
  renderWhySheetContent({
    titleEl: document.getElementById('ds-why-title'),
    subEl: document.getElementById('ds-why-sub'),
    bodyEl: document.getElementById('ds-why-body'),
    vm,
    activePt,
    onJumpHour: (hr) => {
      const fromHour = state.selectedHour !== null ? state.selectedHour : (state.vm?.bestHour ?? null);
      analytics.track('why_hour_jumped', {
        ...buildTripProps(state.vm, activePt),
        from_hour: fromHour,
        to_hour: hr,
      });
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
        `<button type="button" class="ds-choice" data-geohash="${esc(h.geohash)}" aria-pressed="${vm.origin.snapped && vm.origin.hubId === h.id}">${esc(h.short)}</button>`,
    ).join('');
    hubGrid.querySelectorAll('.ds-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.geohash = btn.dataset.geohash;
        state.selectedHour = null;
        state.pendingTripTrigger = 'origin_pick';
        persistState();
        hidePopover('ds-origin-pop');
        renderAll();
        trackOriginChoice('hub_pill');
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
        const nextSlug = btn.dataset.slug;
        const prevSlug = state.resort;
        const prevVm = state.vm;
        state.resort = nextSlug;
        state.selectedHour = null;
        state.pendingTripTrigger = 'resort_pick';
        if (nextSlug && nextSlug !== prevSlug && prevVm) {
          const prevPt = prevVm.bestHour !== null ? prevVm.hourly.find((h) => h.hour === prevVm.bestHour) : prevVm.hourly[0];
          analytics.track('resort_switched', {
            ...buildTripProps(prevVm, prevPt),
            from_resort: prevSlug,
            to_resort: nextSlug,
            from_verdict: prevVm.verdict || null,
            from_detour_active: Boolean(prevPt && resolveDetourNotice(prevVm, prevPt)),
          });
        }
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
        state.pendingTripTrigger = 'date_pick';
        hidePopover('ds-date-pop');
        renderAll();
      });
    });
  }
}

export function renderReceiptsSupplementsHtml(receipts) {
  const { horizons, horizonsAreArchive, closureNotice, dailySummaries, dailyAreArchive } = buildReceiptsSupplements(receipts);

  const horizonPills = horizons
    .map((h) => {
      const parts = [];
      if (Number.isFinite(h.within15Pct)) parts.push(`${h.within15Pct}% within 15m`);
      if (Number.isFinite(h.maeMin)) parts.push(`±${h.maeMin}m`);
      return (
        `<div class="ds-rc-horizon-pill">` +
        `<span class="ds-rc-horizon-lbl">${esc(h.label)}</span>` +
        `<strong class="ds-rc-horizon-val">${esc(parts.join(' · ') || `${h.count} graded`)}</strong>` +
        `</div>`
      );
    })
    .join('');

  const horizonHtml =
    horizons.length > 0
      ? (horizonsAreArchive
          ? `<div><div class="ds-sec-lbl"><span>Pre-Fix Archive · By Horizon</span></div><div class="ds-rc-horizons">${horizonPills}</div></div>`
          : `<div class="ds-rc-horizons">${horizonPills}</div>`)
      : '';

  const closureHtml = closureNotice
    ? `<div class="ds-note-box ds-rc-closure">${esc(closureNotice)}</div>`
    : '';

  const dailyHeading = dailyAreArchive ? 'Pre-Fix Archive · Daily Summary' : 'Daily Summary';
  const dailyHtml =
    dailySummaries.length > 0
      ? `<div>` +
        `<div class="ds-sec-lbl"><span>${esc(dailyHeading)}</span></div>` +
        dailySummaries
          .map((d) =>
            `<div class="ds-rc-row ds-rc-daily-row">` +
            `<div class="ds-rc-left">${d.title ? `<strong>${esc(d.title)}</strong>` : ''}<span>${esc(d.sentence)}</span></div>` +
            `</div>`,
          )
          .join('') +
        `</div>`
      : '';

  return { horizonHtml, closureHtml, dailyHtml };
}

async function renderReceiptsSheet() {
  const body = document.getElementById('ds-receipts-body');
  if (!body) return;
  const receipts = await ensureReceiptsFeed();
  if (!receipts) {
    body.textContent = 'Accuracy data unavailable right now.';
    return;
  }
  renderReceiptsSheetContent({
    rangeBtn: document.getElementById('ds-receipts-range'),
    subEl: document.getElementById('ds-receipts-sub'),
    bodyEl: body,
    receipts,
    rangeKey: state.receiptsRange,
    showPicker: state.receiptsPickerOpen,
    onTogglePicker: () => {
      state.receiptsPickerOpen = !state.receiptsPickerOpen;
      renderReceiptsSheet();
    },
    onSelectRange: (nextRange) => {
      state.receiptsRange = nextRange;
      state.receiptsPickerOpen = false;
      renderReceiptsSheet();
    },
  });
}

function selectHour(hr) {
  if (!state.vm) return;
  const next = hr;
  if (next !== state.selectedHour) {
    state.selectedHour = next;
    renderAll();
    clearTimeout(state.scrubTimer);
    state.scrubTimer = setTimeout(() => {
      if (!state.vm) return;
      const scrubbedPt = state.vm.hourly.find((h) => h.hour === hr);
      if (!scrubbedPt) return;
      const baseProps = buildTripProps(state.vm, scrubbedPt);
      analytics.track('curve_scrubbed', {
        ...baseProps,
        scrub_hour: hr,
        hour_offset: Number.isFinite(state.vm.bestHour) ? hr - state.vm.bestHour : null,
        scrub_duration_s: Number.isFinite(scrubbedPt.durationS) ? Math.round(scrubbedPt.durationS) : null,
        is_past_observed: Boolean(scrubbedPt.past && (Number.isFinite(scrubbedPt.actualS) || scrubbedPt.actualClosed)),
        scrub_confidence_pct: Number.isFinite(scrubbedPt.confidence) ? Math.round(scrubbedPt.confidence) : null,
      });
    }, 400);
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
  state.pendingRefreshRender = false;
  state.lastRenderedHour = new Date().getHours();

  updateFreshnessIndicator(vm);

  const activeHour = state.selectedHour !== null ? state.selectedHour : resolveDefaultActiveHour(vm);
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
  trackTripView(vm, activePt);
}

async function loadAndRender() {
  const requestedSlug = state.resort;
  try {
    await getResortFeed(requestedSlug);
    if (requestedSlug !== state.resort) return;
    renderAll();
    state.liveRefresh?.markFresh();
  } catch (err) {
    if (requestedSlug !== state.resort) return;
    trackClientError('resort_load', err);
    const statEl = document.getElementById('ds-stat');
    if (statEl) statEl.textContent = 'Unable to load corridor feed.';
  }
}

function safeRenderPreservingWhyScroll() {
  const whyBody = document.getElementById('ds-why-body');
  const savedWhyScroll = whyBody ? whyBody.scrollTop : 0;
  try {
    renderAll();
    if (whyBody && savedWhyScroll > 0) whyBody.scrollTop = savedWhyScroll;
  } catch (err) {
    trackClientError('render', err);
  }
}

async function refreshLiveData() {
  const slug = state.resort;
  const prevGen = state.vm?.generatedAtUtc || null;
  const [indexRes, resortRes] = await Promise.allSettled([
    fetchJson('api/v1/index.json'),
    getResortFeed(slug, { force: true, fallbackToStale: false }),
  ]);
  if (indexRes.status === 'fulfilled' && indexRes.value) {
    state.index = indexRes.value;
  }
  if (resortRes.status !== 'fulfilled') {
    updateFreshnessIndicator(state.vm);
    return false;
  }
  if (slug !== state.resort) return true;

  const nextGen = resortRes.value?.generated_at_utc || null;
  const hourNow = new Date().getHours();
  const shouldRerender = !state.vm || prevGen !== nextGen || state.lastRenderedHour !== hourNow;
  if (!shouldRerender) {
    updateFreshnessIndicator(state.vm);
  } else if (isPickerPopoverOpen()) {
    state.pendingRefreshRender = true;
  } else {
    safeRenderPreservingWhyScroll();
  }

  if (isPopoverOpen('ds-receipts-pop') && !state.receiptsCache.isFresh('receipts')) {
    void renderReceiptsSheet();
  }
  return true;
}

function wireOriginSearch() {
  const input = document.getElementById('ds-address-input');
  const suggest = document.getElementById('ds-suggest');
  const gpsBtn = document.getElementById('ds-gps-btn');
  if (!input || !suggest) return;

  const selectZone = (gh, method = 'local_place') => {
    state.geohash = gh;
    state.selectedHour = null;
    state.pendingTripTrigger = 'origin_pick';
    input.value = '';
    suggest.hidden = true;
    suggest.innerHTML = '';
    persistState();
    hidePopover('ds-origin-pop');
    renderAll();
    trackOriginChoice(method);
    showToast(`Anonymous zone ${state.geohash}`);
  };

  let latestTopChoice = null;

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && latestTopChoice) {
      e.preventDefault();
      selectZone(latestTopChoice.gh, latestTopChoice.method);
    }
  });

  input.addEventListener('input', () => {
    const q = input.value.trim();
    latestTopChoice = null;
    if (q.length < 2) {
      suggest.hidden = true;
      suggest.innerHTML = '';
      return;
    }

    const direct = parseLatLonString(q);
    if (direct) {
      const gh = encodeGeohash(direct.lat, direct.lon, 6);
      latestTopChoice = { gh, method: 'coords' };
      suggest.innerHTML = `<button type="button" class="ds-suggest__item" role="option"><span>Use coordinates</span><span class="ds-suggest__sub">${esc(gh)}</span></button>`;
      suggest.hidden = false;
      suggest.querySelector('button').addEventListener('click', () => selectZone(gh, 'coords'));
      return;
    }

    const matches = searchLocalPlaces(state.places, q, 6);
    if (matches.length === 0 && q.length >= 3) {
      trackDebouncedSearchMiss(analytics, state.searchMissTimer, state.lastSearchMissKey, {
        query: q, hasStreetOptIn: false, resort: state.resort,
      });
    } else {
      clearTimeout(state.searchMissTimer.id);
    }

    if (matches.length > 0) {
      latestTopChoice = { gh: matches[0].geohash, method: 'local_place' };
      suggest.innerHTML = matches
        .map(
          (m, idx) =>
            `<button type="button" class="ds-suggest__item" data-local="${idx}" role="option"><span>${esc(m.label)} <span class="ds-suggest__meta">· ${esc(m.sub)}</span></span><span class="ds-suggest__sub">${esc(m.geohash)}</span></button>`,
        )
        .join('');
      suggest.hidden = false;
      suggest.querySelectorAll('[data-local]').forEach((btn) => {
        btn.addEventListener('click', () => selectZone(matches[Number(btn.dataset.local)].geohash, 'local_place'));
      });
      return;
    }

    if (looksLikeStreetQuery(q)) {
      suggest.innerHTML = '<div class="ds-suggest__item"><span>Enter your 5-digit Colorado ZIP code, city, or tap GPS</span></div>';
      suggest.hidden = false;
      return;
    }

    if (q.length >= 3) {
      suggest.innerHTML = '<div class="ds-suggest__item"><span>No Colorado ZIP or city match; try a 5-digit ZIP or GPS</span></div>';
      suggest.hidden = false;
      return;
    }

    suggest.hidden = true;
    suggest.innerHTML = '';
  });

  gpsBtn?.addEventListener('click', () => {
    if (!navigator.geolocation) return showToast('Location unavailable');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords || {};
        if (!isInColoradoBounds(latitude, longitude)) {
          state.geohash = DEFAULT_HUB_GEOHASH;
          state.selectedHour = null;
          persistState();
          hidePopover('ds-origin-pop');
          renderAll();
          showToast('Outside Colorado coverage; showing Denver');
          return;
        }
        selectZone(encodeGeohash(latitude, longitude, 6), 'gps');
      },
      () => {
        trackClientError('gps_denied', { name: 'GeolocationError' });
        showToast('Location permission denied');
      },
      { enableHighAccuracy: false, timeout: 7000 },
    );
  });
}

function wireControls() {
  document.getElementById('ds-flip-dir')?.addEventListener('click', () => {
    state.dir = state.dir === 'wb' ? 'eb' : 'wb';
    state.selectedHour = null;
    state.pendingTripTrigger = 'dir_flip';
    persistState();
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

  document.getElementById('ds-share-btn')?.addEventListener('click', async () => {
    const url = getShareUrl();
    const vm = state.vm;
    const text = vm
      ? `${vm.origin.displayLabel} ${vm.dir === 'wb' ? '->' : '<-'} ${vm.resort.short} (${vm.date.shortLabel})`
      : 'drive.ski';
    if (navigator.share) {
      try {
        await navigator.share({ title: 'drive.ski', text, url });
        analytics.track('link_shared', { ...buildTripProps(state.vm), share_method: 'native_share' });
        return;
      } catch { /* cancelled */ }
    }
    analytics.track('link_shared', { ...buildTripProps(state.vm), share_method: 'clipboard_share' });
    try {
      await navigator.clipboard.writeText(url);
      showToast('Copied share link');
    } catch {
      showToast(url);
    }
  });

  document.getElementById('ds-why-pop')?.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open' && state.vm) {
      const activeHour = state.selectedHour !== null ? state.selectedHour : resolveDefaultActiveHour(state.vm);
      const activePt = activeHour !== null ? state.vm.hourly.find((h) => h.hour === activeHour) : null;
      analytics.track('why_opened', buildTripProps(state.vm, activePt));
    }
  });

  document.getElementById('ds-receipts-pop')?.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open') {
      analytics.track('receipts_opened', {
        resort: state.resort,
        dir: state.dir,
        target_date: state.vm?.date?.date || null,
      });
      renderReceiptsSheet();
    }
  });

  bindAppLinkAndErrorTracking(analytics, () => buildTripProps(state.vm));

  const installBtn = document.getElementById('ds-install-btn');
  const installSep = document.getElementById('ds-install-sep');
  const setInstallVisible = (show) => {
    if (installBtn) installBtn.hidden = !show;
    if (installSep) installSep.hidden = !show;
  };
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredPrompt = e;
    setInstallVisible(true);
  });
  installBtn?.addEventListener('click', async () => {
    if (!state.deferredPrompt) return;
    state.deferredPrompt.prompt();
    const choice = await state.deferredPrompt.userChoice;
    analytics.track('pwa_installed', { outcome: choice?.outcome || 'unknown' });
    state.deferredPrompt = null;
    setInstallVisible(false);
  });

  attachCurveScrub(document.getElementById('ds-wave-host'), () => state.curvePoints, selectHour);
  wireOriginSearch();
}

async function init() {
  const saved = loadSavedState();
  const parsed = parseRouteUrl(window.location.search, window.location.hash, window.location.pathname);
  const urlGeohashOutOfRange =
    !parsed.geohash && hasOutOfRangeGeohashParam(window.location.search, window.location.hash, window.location.pathname);

  state.resort = normalizeResortSlug(parsed.resort) || normalizeResortSlug(saved.resort) || 'breck';
  state.dir = normalizeDirection(parsed.dir) || normalizeDirection(saved.dir) || 'wb';
  state.geohash =
    (isInColoradoGeohash(parsed.geohash) && parsed.geohash) ||
    (!urlGeohashOutOfRange && isInColoradoGeohash(saved.geohash) && saved.geohash) ||
    DEFAULT_HUB_GEOHASH;
  if (parsed.date) {
    state.date = parsed.date;
    state.explicitDate = true;
  }

  const hadUrlRoute = Boolean(parsed.resort || parsed.geohash || parsed.dir || parsed.date);
  const hadSavedState = Boolean(saved.resort || saved.geohash || saved.dir);
  analytics.trackSessionStart({ hadUrlRoute, hadSavedState });

  wireControls();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => { state.swRegistration = reg; })
      .catch(() => {});
  }

  let indexData;
  let feedersData;
  let placesData;
  try {
    [indexData, feedersData, placesData] = await Promise.all([
      fetchJson('api/v1/index.json'),
      fetchJson('api/v1/feeders.json', { cache: 'default' }).catch(() => null),
      fetchJson('api/v1/places.json', { cache: 'default' }).catch(() => null),
      getResortFeed(state.resort),
    ]);
  } catch (err) {
    trackClientError('feed_load', err);
    const statEl = document.getElementById('ds-stat');
    if (statEl) statEl.textContent = 'Unable to load live feed.';
    return;
  }

  state.index = indexData;
  state.feeders = feedersData;
  state.places = placesData;
  state.pendingTripTrigger = 'initial';
  try {
    renderAll();
    if (urlGeohashOutOfRange) {
      showToast('Outside Colorado coverage; showing Denver');
    }
  } catch (err) {
    trackClientError('render', err);
    const statEl = document.getElementById('ds-stat');
    if (statEl) statEl.textContent = 'Display error. Reload to refresh.';
  }

  state.liveRefresh = bindLiveRefreshLifecycle({
    refresh: refreshLiveData,
    getSwRegistration: () => state.swRegistration,
    onPendingRenderRelease: () => {
      if (!state.pendingRefreshRender) return;
      state.pendingRefreshRender = false;
      safeRenderPreservingWhyScroll();
    },
    intervalMs: LIVE_REFRESH_INTERVAL_MS,
    minVisibilityAgeMs: VISIBILITY_REFRESH_MIN_AGE_MS,
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  init();
}
