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
  buildReceiptsSupplements,
  buildReliabilityMeter,
  buildTripViewModel,
  formatHeroDuration,
  formatHourParts,
  resolveDetourNotice,
  resolveFeedFreshness,
  resolveHourAlert,
} from './view_model.js';
import { attachCurveScrub, renderWaveCurve } from './curve.js';
import { looksLikeStreetQuery, searchLocalPlaces } from './places_search.js';
import { renderWhySheetContent } from './why_sheet.js';
import { renderReceiptsSheetContent } from './sheets/receipts.js';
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
};

function buildTripProps(vm, activePt = null) {
  if (!vm) return {};
  const pt = activePt || (vm.bestHour !== null ? vm.hourly.find((h) => h.hour === vm.bestHour) : vm.hourly[0]) || null;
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

  const durTxt = formatHeroDuration(displayPt);
  const routeTxt = displayPt.routeShort || vm.recommendedRouteShort || vm.resort.corridorId;
  statEl.innerHTML =
    `<strong>${esc(durTxt)}</strong>` +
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
  const bar = document.getElementById('ds-conf-bar');
  const txt = document.getElementById('ds-conf-text');
  const alertEl = document.getElementById('ds-alert-text');

  const meter = buildReliabilityMeter(vm, activePt);
  bar.value = meter.value;
  bar.classList.remove('ds-hairline--mid', 'ds-hairline--low', 'ds-conf-bar--muted');
  if (meter.barClass) bar.classList.add(meter.barClass);
  bar.setAttribute('aria-valuetext', meter.text);
  txt.textContent = meter.text;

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
        `<button type="button" class="ds-choice" data-geohash="${h.geohash}" aria-pressed="${vm.origin.snapped && vm.origin.hubId === h.id}">${esc(h.short)}</button>`,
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
  const { horizons, closureNotice, dailySummaries } = buildReceiptsSupplements(receipts);

  const horizonHtml =
    horizons.length > 0
      ? `<div class="ds-rc-horizons">` +
        horizons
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
          .join('') +
        `</div>`
      : '';

  const closureHtml = closureNotice
    ? `<div class="ds-note-box ds-rc-closure">${esc(closureNotice)}</div>`
    : '';

  const dailyHtml =
    dailySummaries.length > 0
      ? `<div>` +
        `<div class="ds-sec-lbl"><span>Daily Summary</span></div>` +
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

  const { horizonHtml, closureHtml, dailyHtml } = renderReceiptsSupplementsHtml(receipts);
  const plotWrap = body.querySelector('.ds-rc-plot')?.parentElement;
  if (horizonHtml && plotWrap) {
    plotWrap.insertAdjacentHTML('beforebegin', horizonHtml);
  } else if (horizonHtml) {
    body.insertAdjacentHTML('afterbegin', horizonHtml);
  }
  const foot = body.querySelector('.ds-why-foot');
  const tailHtml = `${closureHtml}${dailyHtml}`;
  if (tailHtml && foot) {
    foot.insertAdjacentHTML('beforebegin', tailHtml);
  } else if (tailHtml) {
    body.insertAdjacentHTML('beforeend', tailHtml);
  }
}

function selectHour(hr) {
  if (!state.vm) return;
  const next = hr === state.vm.bestHour && !state.vm.pastWindow ? null : hr;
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

  const freshEl = document.getElementById('ds-fresh');
  if (freshEl) {
    const fresh = resolveFeedFreshness({
      generatedAtUtc: vm.generatedAtUtc,
      localTime: vm.localTime,
    });
    freshEl.textContent = fresh.text;
    freshEl.classList.toggle('ds-fresh--stale', fresh.isStale);
  }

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
  trackTripView(vm, activePt);
}

async function loadAndRender() {
  try {
    await getResortFeed(state.resort);
    renderAll();
  } catch (err) {
    trackClientError('resort_load', err);
    const statEl = document.getElementById('ds-stat');
    if (statEl) statEl.textContent = 'Unable to load corridor feed.';
  }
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
          selectZone(encodeGeohash(lat, lon, 6), 'street_optin');
        });
      });
    } catch (err) {
      trackClientError('photon_lookup', err);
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
      suggest.querySelector('button').addEventListener('click', () => selectZone(gh, 'coords'));
      return;
    }

    const matches = searchLocalPlaces(state.places, q, 6);
    if (matches.length === 0 && q.length >= 3) {
      trackDebouncedSearchMiss(analytics, state.searchMissTimer, state.lastSearchMissKey, {
        query: q, hasStreetOptIn: looksLikeStreetQuery(q) || q.length >= 4, resort: state.resort,
      });
    } else {
      clearTimeout(state.searchMissTimer.id);
    }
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
      btn.addEventListener('click', () => selectZone(matches[Number(btn.dataset.local)].geohash, 'local_place'));
    });
    suggest.querySelector('[data-street]')?.addEventListener('click', () => runOptInStreetLookup(q));
  });

  gpsBtn?.addEventListener('click', () => {
    if (!navigator.geolocation) return showToast('Location unavailable');
    navigator.geolocation.getCurrentPosition(
      (pos) => selectZone(encodeGeohash(pos.coords.latitude, pos.coords.longitude, 6), 'gps'),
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

  document.getElementById('ds-reset-best')?.addEventListener('click', (e) => {
    if (e.currentTarget.dataset.action === 'tomorrow' && state.vm) {
      const tmrw = state.vm.dayOptions.find((d) => d.key === 'tomorrow');
      if (tmrw) {
        state.date = tmrw.date;
        state.explicitDate = true;
        state.pendingTripTrigger = 'reset_tomorrow';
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
    analytics.track('link_shared', { ...buildTripProps(state.vm), share_method: 'copy_link' });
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
      const activeHour = state.selectedHour !== null ? state.selectedHour : state.vm.bestHour;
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
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredPrompt = e;
    if (installBtn) installBtn.hidden = false;
  });
  installBtn?.addEventListener('click', async () => {
    if (!state.deferredPrompt) return;
    state.deferredPrompt.prompt();
    const choice = await state.deferredPrompt.userChoice;
    analytics.track('pwa_installed', { outcome: choice?.outcome || 'unknown' });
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

  const hadUrlRoute = Boolean(parsed.resort || parsed.geohash || parsed.dir || parsed.date);
  const hadSavedState = Boolean(saved.resort || saved.geohash || saved.dir);
  analytics.trackSessionStart({ hadUrlRoute, hadSavedState });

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
    state.pendingTripTrigger = 'initial';
    renderAll();
  } catch (err) {
    trackClientError('feed_load', err);
    const statEl = document.getElementById('ds-stat');
    if (statEl) statEl.textContent = 'Unable to load live feed.';
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  init();
}
