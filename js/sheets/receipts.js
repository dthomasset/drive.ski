/**
 * drive.ski - Simplified "How We Did" Accuracy Sheet Renderer (Scale B)
 *
 * Zero internal ML/infra jargon:
 *   - Tappable gold-underlined range switcher (Today / Last week / Last month)
 *   - <= 15 observations: 10-minute globbed target dot-plot over +/-15m green band
 *   - > 15 observations: 5-minute rounded target histogram (scales cleanly to 100s+)
 */

import {
  AXIS_LIMIT_MIN,
  HISTOGRAM_MIN_OBS,
  RANGE_META,
  buildErrorHistogramBins,
  clusterDotObservations,
  filterItemsByRange,
  normalizeReceiptItems,
  resolveTodayIso,
  shortTripTitle,
} from './receipts_data.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wrapPlotSvg(height, label, bandH, axisY, innerSvg) {
  const lblY = height - 4;
  return (
    `<svg viewBox="0 0 320 ${height}" width="320" height="${height}" role="img" aria-label="${label}">` +
    `<rect x="88" y="6" width="144" height="${bandH}" rx="6" fill="#ecfdf5"/>` +
    `<line x1="160" y1="6" x2="160" y2="${6 + bandH}" stroke="#0f766e" stroke-width="1.3" stroke-dasharray="2.5 2.5" opacity="0.5"/>` +
    `<line x1="12" y1="${axisY}" x2="308" y2="${axisY}" stroke="#d6d3cb" stroke-width="1.3"/>` +
    innerSvg +
    `<text x="160" y="${lblY}" text-anchor="middle" fill="#0f766e" font-size="9.5" font-weight="700">Exact</text>` +
    `<text x="12" y="${lblY}" text-anchor="start" fill="#8b909a" font-size="9">30m faster</text>` +
    `<text x="308" y="${lblY}" text-anchor="end" fill="#8b909a" font-size="9">30m slower</text>` +
    `</svg>`
  );
}

export function buildReceiptsPlotSvg(errorsMin, rangeKey) {
  const valid = errorsMin.filter((v) => Number.isFinite(v));
  const useHistogram = rangeKey !== 'today' && valid.length >= HISTOGRAM_MIN_OBS;

  if (valid.length === 0) {
    return { mode: 'empty', svg: wrapPlotSvg(56, 'Awaiting graded trips', 32, 22, '') };
  }

  if (useHistogram) {
    const bins = buildErrorHistogramBins(valid);
    const maxCnt = Math.max(1, ...bins.map((b) => b.count));
    const barsMarkup = bins
      .map((b) => {
        if (b.count === 0) return '';
        const cx = 160 + (b.center / AXIS_LIMIT_MIN) * 144;
        const bw = 18.5;
        const bh = Math.max(4, (b.count / maxCnt) * 48);
        const by = 58 - bh;
        const fill = b.inTarget ? '#0f766e' : '#d97706';
        return `<rect x="${(cx - bw / 2).toFixed(1)}" y="${by.toFixed(1)}" width="${bw}" height="${bh.toFixed(1)}" rx="3.5" fill="${fill}" opacity="${b.inTarget ? '0.86' : '0.72'}"/>`;
      })
      .join('');
    return {
      mode: 'histogram',
      svg: wrapPlotSvg(74, 'Forecast accuracy histogram across 5-minute bins', 52, 58, barsMarkup),
    };
  }

  const bubbles = clusterDotObservations(valid);
  const dotsMarkup = bubbles
    .map((b) => {
      const fill = b.inTarget ? '#0f766e' : '#d97706';
      const countLbl =
        b.count >= 2
          ? `<text x="${b.x.toFixed(1)}" y="29.4" text-anchor="middle" fill="#ffffff" font-size="9.5" font-weight="700">${b.count}</text>`
          : '';
      return `<circle cx="${b.x.toFixed(1)}" cy="26" r="${b.r.toFixed(1)}" fill="${fill}" stroke="#ffffff" stroke-width="2"/>${countLbl}`;
    })
    .join('');

  return {
    mode: 'dots',
    svg: wrapPlotSvg(62, 'Forecast accuracy dot plot', 38, 26, dotsMarkup),
  };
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

function renderTodayRows(items, pendingRaw, todayIso) {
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

  const seenPend = new Set();
  for (const p of pendingRaw || []) {
    if (p.target_date && p.target_date !== todayIso) continue;
    const title = shortTripTitle(p.label || p.slug, p.best_window);
    if (seenPend.has(title)) continue;
    seenPend.add(title);
    if (rows.length >= 6) break;
    rows.push(
      `<div class="ds-rc-row">` +
      `<div class="ds-rc-left"><strong>${esc(title)}</strong><span>${esc(p.predicted_trunk_human || '--')} predicted</span></div>` +
      `<span class="ds-rc-tag ds-rc-tag--wait">Locked</span>` +
      `</div>`,
    );
  }
  return rows.join('');
}

export function buildReceiptsViewModel(receipts, rangeKey = 'today') {
  const safeRange = RANGE_META[rangeKey] ? rangeKey : 'today';
  const todayIso = resolveTodayIso(receipts);
  const allItems = normalizeReceiptItems(receipts);
  const items = filterItemsByRange(allItems, safeRange, todayIso);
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

  if (rangeBtn) {
    rangeBtn.textContent = vm.rangeLabel;
    rangeBtn.setAttribute('aria-expanded', String(Boolean(showPicker)));
    rangeBtn.onclick = () => {
      if (typeof onTogglePicker === 'function') onTogglePicker();
    };
  }
  if (subEl) {
    subEl.textContent =
      vm.rangeKey === 'today'
        ? 'Locked calls vs. actual highway times'
        : `${vm.count} graded ${vm.count === 1 ? 'trip' : 'trips'} · locked before departure`;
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

  let sumLeft = 'Awaiting settled trips';
  let sumRight = `${(receipts?.pending_calls || []).length} locked ahead`;
  if (vm.count > 0) {
    sumLeft =
      vm.rangeKey === 'today'
        ? `<strong>${vm.within15Count} of ${vm.count}</strong> within 15m`
        : `<strong>${vm.within15Pct}%</strong> within 15m`;
    sumRight = `Typical miss ±${vm.maeMin}m`;
  }

  const listTitle = vm.rangeKey === 'today' ? 'Latest Checks' : 'By Corridor';
  const rowsHtml =
    vm.rangeKey === 'today'
      ? renderTodayRows(vm.items, receipts?.pending_calls, vm.todayIso)
      : vm.count > 0
        ? renderCorridorSummaryRows(vm.items)
        : `<p class="ds-hint">No graded trips in this window yet.</p>`;

  bodyEl.innerHTML =
    pickerHtml +
    `<div>` +
    `<div class="ds-rc-plot">${vm.plotSvg}</div>` +
    `<div class="ds-rc-sum"><span>${sumLeft}</span><span>${esc(sumRight)}</span></div>` +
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
