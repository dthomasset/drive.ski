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
  formatSnowInHr,
  formatTempF,
} from './view_model.js';
import { attachCurveScrub, renderWaveCurve } from './curve.js';
import { looksLikeStreetQuery, searchLocalPlaces } from './places_search.js';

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
  const resetBtn = document.getElementById('ds-reset-best');

  const isScrubbed = state.selectedHour !== null;
  timeEl.classList.remove('ds-time--danger', 'ds-time--muted');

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
}

function renderConfidence(vm, activePt) {
  const bar = document.getElementById('ds-conf-bar');
  const txt = document.getElementById('ds-conf-text');
  const alertEl = document.getElementById('ds-alert-text');

  const confPct = Math.round(activePt?.confidence ?? vm.confidencePct);
  const confTier = confPct >= 70 ? 'high' : confPct >= 45 ? 'mid' : 'low';

  bar.value = confPct;
  bar.classList.remove('ds-hairline--mid', 'ds-hairline--low');
  if (confTier === 'mid') bar.classList.add('ds-hairline--mid');
  if (confTier === 'low') bar.classList.add('ds-hairline--low');

  const sourceTag = vm.resort.dataQuality === 'low_unmeasured' ? 'Baseline + NWS' : 'CDOT + NWS';
  txt.textContent = `${confPct}% · ${sourceTag}`;

  alertEl.className = '';
  if (vm.alertHeadline) {
    alertEl.textContent = vm.alertHeadline;
    alertEl.className = vm.alertTone === 'danger' ? 'ds-meta-danger' : 'ds-meta-warn';
  } else {
    alertEl.textContent = '';
  }
}

function renderWhySheet(vm, activePt) {
  const body = document.getElementById('ds-why-body');
  if (!body) return;

  const rows = [
    `<div class="ds-kv"><span>Origin zone</span><strong>${esc(vm.origin.fullLabel)}</strong></div>`,
  ];

  // Live multi-gateway comparison for this exact location & selected departure hour
  const cands = (activePt?.candidates || []).filter((c, idx) => idx <= 1 || c.closed || c.deltaMin <= 60);
  if (cands.length > 0) {
    cands.forEach((c, idx) => {
      const tag = idx === 0 ? 'Fastest route' : `Alt route ${idx}`;
      const val = c.closed
        ? `${c.route} · CLOSED`
        : idx === 0
          ? `${c.route} · ${c.durationHuman}`
          : `${c.route} · ${c.durationHuman} (+${c.deltaMin}m)`;
      rows.push(`<div class="ds-kv"><span>${esc(tag)}</span><strong>${esc(val)}</strong></div>`);
    });
  } else {
    rows.push(`<div class="ds-kv"><span>Recommended route</span><strong>${esc(vm.recommendedRoute || vm.resort.corridorId)}</strong></div>`);
    if (vm.altRoute) {
      const deltaTxt = Number.isFinite(vm.altDeltaMin) && vm.altDeltaMin > 0 ? ` (+${vm.altDeltaMin}m slower)` : '';
      rows.push(`<div class="ds-kv"><span>Alternate route</span><strong>${esc(vm.altRoute)}${esc(deltaTxt)}</strong></div>`);
    }
  }

  if (activePt) {
    const wxBits = [formatTempF(activePt.tempC), formatSnowInHr(activePt.snowMmH)].filter(Boolean);
    rows.push(
      `<div class="ds-kv"><span>Selected hour (${esc(activePt.label)})</span><strong>${esc(activePt.durationHuman)}${activePt.delayMin > 0 ? ` (+${activePt.delayMin}m)` : ''}</strong></div>`,
    );
    if (wxBits.length > 0) rows.push(`<div class="ds-kv"><span>Corridor weather</span><strong>${esc(wxBits.join(' · '))}</strong></div>`);
    if (activePt.reason) rows.push(`<div class="ds-kv"><span>Driver</span><strong>${esc(activePt.reason)}</strong></div>`);
  }
  if (vm.liveCorridor) {
    const mph = Number.isFinite(vm.liveCorridor.mean_mph) ? ` · ${Math.round(vm.liveCorridor.mean_mph)} mph avg` : '';
    rows.push(
      `<div class="ds-kv"><span>Live ${esc(vm.resort.corridorId)} ${vm.dir.toUpperCase()}</span><strong>${esc(vm.liveCorridor.status)}${esc(mph)}</strong></div>`,
    );
  }
  for (const st of vm.strategyOptions) {
    const saveTxt = st.savesMin ? ` (saves ${st.savesMin}m)` : '';
    rows.push(
      `<div class="ds-kv"><span>${esc(st.label)}</span><strong>${esc(st.window)} · ${esc(st.durationHuman)}${esc(saveTxt)}</strong></div>`,
    );
  }

  let notes = '';
  if (vm.resort.caveat) notes += `<div class="ds-note-box"><strong>Data coverage:</strong> ${esc(vm.resort.caveat)}</div>`;
  if (vm.resort.escapeNote) notes += `<div class="ds-note-box"><strong>Route note:</strong> ${esc(vm.resort.escapeNote)}</div>`;
  if (vm.activeAlerts.length > 0) {
    notes += `<div class="ds-note-box"><strong>NWS Alert:</strong> ${esc(vm.activeAlerts[0].headline || vm.activeAlerts[0].event)}</div>`;
  }

  const links =
    `<div class="ds-links-row">` +
    `<a href="api/v1/resorts/${esc(vm.resort.slug)}.json" target="_blank" rel="noopener">resort.json</a>` +
    `<a href="api/v1/feeders.json" target="_blank" rel="noopener">feeders.json</a>` +
    `<a href="api/v1/index.json" target="_blank" rel="noopener">index.json</a>` +
    `<a href="llms.txt" target="_blank" rel="noopener">llms.txt</a>` +
    `<a href="openapi.json" target="_blank" rel="noopener">openapi.json</a>` +
    `<a href="https://www.cotrip.org/" target="_blank" rel="noopener">COtrip.org</a>` +
    `</div>`;

  body.innerHTML = `<div>${rows.join('')}</div>${notes}${links}`;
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

async function renderReceiptsSheet() {
  const body = document.getElementById('ds-receipts-body');
  if (!body) return;
  const receipts = await ensureReceiptsFeed();
  if (!receipts) {
    body.textContent = 'Receipts feed unavailable right now.';
    return;
  }
  const sum = receipts.summary || {};
  const graded = receipts.graded_receipts || [];
  const pending = receipts.pending_calls || [];
  const head =
    `<div class="ds-kv"><span>Graded forecasts</span><strong>${sum.graded_count ?? graded.length}</strong></div>` +
    `<div class="ds-kv"><span>Pending calls</span><strong>${sum.pending_count ?? pending.length}</strong></div>` +
    (Number.isFinite(sum.mae_min)
      ? `<div class="ds-kv"><span>Mean abs error</span><strong>${sum.mae_min}m</strong></div>`
      : '') +
    (Number.isFinite(sum.within_15m_pct)
      ? `<div class="ds-kv"><span>Within 15m accuracy</span><strong>${sum.within_15m_pct}%</strong></div>`
      : '');

  const rows = (graded.length > 0 ? graded.slice(0, 8) : pending.slice(0, 6)).map((item) => {
    const title = item.label || `${item.slug} ${item.direction}`;
    const detail = item.actual_mean_mph
      ? `${item.target_date} · pred ${item.predicted_duration_human || '--'} vs radar ${Math.round(item.actual_mean_mph)} mph`
      : `${item.target_date} · call ${item.best_window || '--'} (${item.verdict || 'pending'})`;
    return `<div class="ds-receipt-row"><strong>${esc(title)}</strong><span>${esc(detail)}</span></div>`;
  });

  body.innerHTML =
    `<div>${head}</div>` +
    `<p class="ds-hint">Predictions freeze ahead of ski windows and grade automatically against CDOT Wavetronix radar speeds.</p>` +
    rows.join('') +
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
