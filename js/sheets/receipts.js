/**
 * drive.ski - Simplified "How We Did" Accuracy Sheet Renderer (Scale B)
 *
 * Zero internal ML/infra jargon:
 *   - Tappable gold-underlined range switcher (Today / Last week / Last month)
 *   - <= 15 observations: 10-minute globbed target dot-plot over +/-15m green band
 *   - > 15 observations: 5-minute rounded target histogram (scales cleanly to 100s+)
 */

import {
  RANGE_META,
  filterItemsByRange,
  formatShortIsoDay,
  normalizeReceiptItems,
  resolveTodayIso,
  shortTripTitle,
  summarizeReceiptsScope,
} from './receipts_data.js';
import { buildReceiptsPlotSvg } from './receipts_supplements.js';

export { buildReceiptsPlotSvg };

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCorridorSummaryRows(items) {
  const byGroup = new Map();
  for (const it of items) {
    const arr = byGroup.get(it.groupLabel) || [];
    arr.push(it);
    byGroup.set(it.groupLabel, arr);
  }
  return [...byGroup.entries()]
    .map(([group, arr]) => {
      const hits = arr.filter((x) => x.within15).length;
      const pct = Math.round((hits / arr.length) * 100);
      const mae = Math.round(arr.reduce((s, x) => s + Math.abs(x.errorMin), 0) / arr.length);
      const tagCls = pct >= 70 ? 'ds-rc-tag ds-rc-tag--ok' : 'ds-rc-tag ds-rc-tag--warn';
      return (
        `<div class="ds-rc-row">` +
        `<div class="ds-rc-left"><strong>${esc(group)}</strong><span>${pct}% within 15m · typical miss ±${mae}m</span></div>` +
        `<span class="${tagCls}">${pct}%</span>` +
        `</div>`
      );
    })
    .join('');
}

function renderPendingRows(pendingRaw, todayIso, maxRows = 4) {
  const rows = [];
  const seen = new Set();
  for (const p of pendingRaw || []) {
    const title = shortTripTitle(p.label || p.slug, p.best_window);
    const key = `${p.target_date || ''}|${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (rows.length >= maxRows) break;
    const dayPrefix = p.target_date && p.target_date !== todayIso ? `${formatShortIsoDay(p.target_date)} · ` : '';
    rows.push(
      `<div class="ds-rc-row">` +
      `<div class="ds-rc-left"><strong>${esc(title)}</strong><span>${esc(dayPrefix)}${esc(p.predicted_trunk_human || '--')} predicted</span></div>` +
      `<span class="ds-rc-tag ds-rc-tag--wait">Locked</span>` +
      `</div>`,
    );
  }
  return rows.join('');
}

function renderTodayRows(items, pendingRaw, todayIso, { includePending = true } = {}) {
  const rows = [];
  for (const it of items) {
    if (rows.length >= 6) break;
    const tagTxt = it.within15 ? 'On target' : it.errorMin < 0 ? 'Ran fast' : 'Ran slow';
    const tagCls = it.within15 ? 'ds-rc-tag ds-rc-tag--ok' : 'ds-rc-tag ds-rc-tag--warn';
    rows.push(
      `<div class="ds-rc-row">` +
      `<div class="ds-rc-left"><strong>${esc(it.title)}</strong><span>${esc(it.actualHuman)} actual (called ${esc(it.predictedHuman)})</span></div>` +
      `<span class="${tagCls}">${tagTxt}</span>` +
      `</div>`,
    );
  }

  if (includePending && rows.length < 6) {
    const pendHtml = renderPendingRows(pendingRaw, todayIso, 6 - rows.length);
    if (pendHtml) rows.push(pendHtml);
  }
  return rows.join('');
}

export function buildReceiptsViewModel(receipts, rangeKey = 'today') {
  const safeRange = RANGE_META[rangeKey] ? rangeKey : 'today';
  const todayIso = resolveTodayIso(receipts);
  const scope = summarizeReceiptsScope(receipts);
  const allItems = normalizeReceiptItems(receipts);
  const currentPool = allItems.filter((it) => it.isCurrentBuild);
  const archivePool = allItems.filter((it) => !it.isCurrentBuild);
  const showingArchive = currentPool.length === 0 && archivePool.length > 0;
  const activePool = showingArchive ? archivePool : currentPool;
  const items = filterItemsByRange(activePool, safeRange, todayIso);
  const errors = items.map((x) => x.errorMin);
  const plot = buildReceiptsPlotSvg(errors, safeRange);

  const count = items.length;
  const within15Count = items.filter((x) => x.within15).length;
  const within15Pct = count > 0 ? Math.round((within15Count / count) * 100) : null;
  const maeMin = count > 0 ? Math.round(items.reduce((s, x) => s + Math.abs(x.errorMin), 0) / count) : null;

  return {
    rangeKey: safeRange,
    rangeLabel: RANGE_META[safeRange].label,
    todayIso,
    scope,
    showingArchive,
    items,
    count,
    within15Count,
    within15Pct,
    maeMin,
    plotMode: plot.mode,
    plotSvg: plot.svg,
  };
}

export function renderReceiptsSheetContent({
  rangeBtn,
  subEl,
  bodyEl,
  receipts,
  rangeKey = 'today',
  showPicker = false,
  onSelectRange,
  onTogglePicker,
}) {
  if (!bodyEl) return;
  const vm = buildReceiptsViewModel(receipts, rangeKey);
  const { scope } = vm;
  const isAwaiting = scope.mode === 'awaiting_current_build';
  const isArchiveDominant = scope.mode === 'archive_dominant';

  if (rangeBtn) {
    rangeBtn.textContent = vm.rangeLabel;
    rangeBtn.setAttribute('aria-expanded', String(Boolean(showPicker)));
    rangeBtn.onclick = () => {
      if (typeof onTogglePicker === 'function') onTogglePicker();
    };
  }
  if (subEl) {
    if (isAwaiting) {
      subEl.textContent =
        scope.pendingCount > 0
          ? `Updated model live · ${scope.pendingCount} locked ${scope.pendingCount === 1 ? 'call' : 'calls'} pending`
          : 'Updated model live · awaiting first settled trips';
    } else if (isArchiveDominant) {
      subEl.textContent = `${scope.currentBuildCount} updated-model ${scope.currentBuildCount === 1 ? 'check' : 'checks'} · ${scope.archiveCount} pre-fix archived`;
    } else {
      subEl.textContent =
        vm.rangeKey === 'today'
          ? 'Locked calls vs. actual highway times'
          : `${vm.count} graded ${vm.count === 1 ? 'trip' : 'trips'} · locked before departure`;
    }
  }

  const pickerHtml = showPicker
    ? `<div class="ds-grid-pills ds-rc-picker" role="group" aria-label="Accuracy time range">` +
      Object.entries(RANGE_META)
        .map(
          ([k, meta]) =>
            `<button type="button" class="ds-choice" data-rc-range="${k}" aria-pressed="${k === vm.rangeKey}">${esc(meta.label)}</button>`,
        )
        .join('') +
      `</div>`
    : '';

  const scopeBannerHtml =
    scope.statusNote
      ? `<div class="ds-note-box ds-rc-scope-note">` +
        `<strong>${isAwaiting ? 'Updated model tracking live.' : 'Early updated-model sample.'}</strong> ` +
        `${esc(scope.statusNote)}` +
        `</div>`
      : '';

  const pendingCalls = Array.isArray(receipts?.pending_calls) ? receipts.pending_calls : [];
  const showSeparatePending = isAwaiting && pendingCalls.length > 0;
  const pendingSectionHtml = showSeparatePending
    ? `<div class="ds-rc-locked-sec">` +
      `<div class="ds-sec-lbl"><span>Locked Ahead · Updated Model</span><span class="ds-sec-lbl__meta">${pendingCalls.length} pending</span></div>` +
      renderPendingRows(pendingCalls, vm.todayIso, 4) +
      `</div>`
    : '';

  const archiveHeaderMeta =
    vm.showingArchive && scope.archiveCount > 0
      ? `${scope.archiveCount} legacy${scope.archiveFalseClosures > 0 ? ` · ${scope.archiveFalseClosures} false closures` : ''}`
      : '';
  const plotSectionHead = vm.showingArchive
    ? `<div class="ds-sec-lbl"><span>Pre-Fix Archive</span>${archiveHeaderMeta ? `<span class="ds-sec-lbl__meta">${esc(archiveHeaderMeta)}</span>` : ''}</div>`
    : '';

  let sumLeft = 'Awaiting settled trips';
  let sumRight = `${pendingCalls.length} locked ahead`;
  if (vm.count > 0) {
    const scopeTag = vm.showingArchive ? ' (pre-fix archive)' : '';
    sumLeft =
      vm.rangeKey === 'today'
        ? `<strong>${vm.within15Count} of ${vm.count}</strong> within 15m${scopeTag}`
        : `<strong>${vm.within15Pct}%</strong> within 15m${scopeTag}`;
    sumRight = `Typical miss ±${vm.maeMin}m`;
  }

  const baseListTitle = vm.rangeKey === 'today' ? 'Latest Checks' : 'By Corridor';
  const listTitle = vm.showingArchive ? `Pre-Fix Archive · ${baseListTitle}` : baseListTitle;
  const rowsHtml =
    vm.rangeKey === 'today'
      ? renderTodayRows(vm.items, pendingCalls, vm.todayIso, { includePending: !showSeparatePending })
      : vm.count > 0
        ? renderCorridorSummaryRows(vm.items)
        : `<p class="ds-hint">No graded trips in this window yet.</p>`;

  bodyEl.innerHTML =
    pickerHtml +
    scopeBannerHtml +
    pendingSectionHtml +
    `<div class="ds-rc-plot-sec">` +
    plotSectionHead +
    `<div class="ds-rc-plot">${vm.plotSvg}</div>` +
    `<div class="ds-rc-sum${vm.showingArchive ? ' ds-rc-sum--archive' : ''}"><span>${sumLeft}</span><span>${esc(sumRight)}</span></div>` +
    `</div>` +
    `<div>` +
    `<div class="ds-sec-lbl"><span>${esc(listTitle)}</span></div>` +
    (rowsHtml || `<p class="ds-hint">Upcoming calls lock automatically before departure.</p>`) +
    `</div>` +
    `<div class="ds-why-foot">` +
    `<div class="ds-links-row"><a href="api/v1/receipts.json" target="_blank" rel="noopener">receipts.json</a></div>` +
    `</div>`;

  bodyEl.querySelectorAll('[data-rc-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (typeof onSelectRange === 'function') onSelectRange(btn.dataset.rcRange);
    });
  });
}
