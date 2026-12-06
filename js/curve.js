/**
 * drive.ski - Bare Edge-to-Edge Interactive Curve Renderer (Hybrid A)
 *
 * When earlier departures on Today carry CDOT Wavetronix radar actuals, renders
 * observed reality as the solid slate curve in the past with the pre-departure
 * forecast ghosted quietly behind it, while the vivid colored forecast continues
 * forward from Now.
 */

import { isVolatileRange } from './view_model.js';

const MIN_FREE_FLOW_S = 1800;
const Y_MIN_FREE_FLOW_RATIO = 0.72;
const Y_MIN_SPAN_S = 3600;
const Y_SPAN_FREE_FLOW_RATIO = 0.85;
const Y_TOP_PAD_S = 300;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pointColor(pt) {
  if (pt.status === 'CLOSED' || pt.delayMin >= 33) {
    return { stroke: '#dc2626', fill: '#dc2626', op: '0.18' };
  }
  if (pt.delayMin >= 15 || pt.status === 'CONGESTED') {
    return { stroke: '#d97706', fill: '#d97706', op: '0.14' };
  }
  return { stroke: '#0f766e', fill: '#10b981', op: '0.22' };
}

function buildSmoothCurvePath(pts, yTop, yBot) {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  const clampY = (y) => Math.max(yTop - 2, Math.min(yBot + 2, y));
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const t = 0.22;
    const cp1x = p1.x + (p2.x - p0.x) * t;
    const cp1y = clampY(p1.y + (p2.y - p0.y) * t);
    const cp2x = p2.x - (p3.x - p1.x) * t;
    const cp2y = clampY(p2.y - (p3.y - p1.y) * t);
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function buildSegmentPath(pts, idx, yTop, yBot) {
  const clampY = (y) => Math.max(yTop - 2, Math.min(yBot + 2, y));
  const p0 = pts[Math.max(0, idx - 1)];
  const p1 = pts[idx];
  const p2 = pts[idx + 1];
  const p3 = pts[Math.min(pts.length - 1, idx + 2)];
  const t = 0.22;
  const cp1x = p1.x + (p2.x - p0.x) * t;
  const cp1y = clampY(p1.y + (p2.y - p0.y) * t);
  const cp2x = p2.x - (p3.x - p1.x) * t;
  const cp2y = clampY(p2.y - (p3.y - p1.y) * t);
  return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
}

function groupContiguousObserved(pts) {
  const runs = [];
  let cur = [];
  for (const p of pts) {
    if (p.past && p.actY !== null) {
      cur.push({
        x: p.x,
        y: p.actY,
        fcY: p.y,
        hour: p.hour,
        actualS: p.actualS,
        actualHuman: p.actualHuman,
        actualState: p.actualState,
      });
    } else if (cur.length > 0) {
      runs.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) runs.push(cur);
  return runs;
}

function groupContiguousVolatile(pts) {
  const runs = [];
  let cur = [];
  for (const p of pts) {
    if (p.volatile && p.loY !== null && p.hiY !== null) {
      cur.push(p);
    } else if (cur.length > 0) {
      runs.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) runs.push(cur);
  return runs;
}

function buildUncertaintyRibbonMarkup(pts, yTop, yBot) {
  const runs = groupContiguousVolatile(pts);
  if (runs.length === 0) return '';
  let markup = '';
  for (const run of runs) {
    if (run.length >= 2) {
      const hiPts = run.map((p) => ({ x: p.x, y: p.hiY }));
      const loPts = run.slice().reverse().map((p) => ({ x: p.x, y: p.loY }));
      const topD = buildSmoothCurvePath(hiPts, yTop, yBot);
      const botD = buildSmoothCurvePath(loPts, yTop, yBot).replace(/^M\s+/, 'L ');
      markup += `<path class="ds-uncertainty-ribbon" d="${topD} ${botD} Z" fill="#b45309" opacity="0.11"/>`;
    } else {
      const p = run[0];
      const top = Math.min(p.hiY, p.loY);
      const h = Math.max(4, Math.abs(p.loY - p.hiY));
      markup += `<rect class="ds-uncertainty-ribbon" x="${(p.x - 10).toFixed(1)}" y="${top.toFixed(1)}" width="20.0" height="${h.toFixed(1)}" rx="6" fill="#b45309" opacity="0.12"/>`;
    }
  }
  return markup;
}

function formatRefHuman(seconds) {
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h${String(m).padStart(2, '0')}m`;
}

export function buildWaveCurveSvg({ vm, activePt, isScrubbed }) {
  const hourly = vm?.hourly || [];
  if (hourly.length === 0) {
    return { svg: '', pts: [], hasObserved: false };
  }

  const hasObserved = hourly.some((h) => h.past && Number.isFinite(h.actualS));
  const W = 412;
  const H = hasObserved ? 194 : 178;
  const padX = 26;
  const yTop = hasObserved ? 50 : 36;
  const yBot = hasObserved ? 158 : 148;
  const yBase = hasObserved ? 176 : 166;

  const allDurs = hourly.map((h) => (Number.isFinite(h.curveForecastS) ? h.curveForecastS : h.durationS));
  for (const h of hourly) {
    if (hasObserved && h.past && Number.isFinite(h.actualS)) allDurs.push(h.actualS);
    if (isVolatileRange(h)) {
      allDurs.push(h.loS, h.hiS);
    }
  }
  const minDur = Math.min(...allDurs);
  const maxDur = Math.max(...allDurs);
  // Anchor the Y-axis proportionally to free-flow drive time so a 30-45m error on a 2h30m
  // mountain trip looks proportional (~25-30%) instead of filling the full chart height.
  const freeFlowS = Math.min(
    ...hourly.map((h) => Math.max(MIN_FREE_FLOW_S, h.durationS - Math.max(0, Number(h.delayMin) || 0) * 60)),
  );
  const yMin = Math.max(0, Math.min(minDur, freeFlowS) * Y_MIN_FREE_FLOW_RATIO);
  const minProportionalSpan = Math.max(Y_MIN_SPAN_S, freeFlowS * Y_SPAN_FREE_FLOW_RATIO);
  const yMax = Math.max(maxDur + Y_TOP_PAD_S, yMin + minProportionalSpan);
  const span = Math.max(Y_MIN_SPAN_S, yMax - yMin);

  const pts = hourly.map((h, i) => {
    const frac = hourly.length > 1 ? i / (hourly.length - 1) : 0.5;
    const x = padX + frac * (W - padX * 2);
    const plotForecastS = Number.isFinite(h.curveForecastS) ? h.curveForecastS : h.durationS;
    const norm = (plotForecastS - yMin) / span;
    const y = yBot - norm * (yBot - yTop);
    const actY =
      hasObserved && h.past && Number.isFinite(h.actualS)
        ? yBot - ((h.actualS - yMin) / span) * (yBot - yTop)
        : null;
    const volatile = isVolatileRange(h);
    const loY = volatile ? yBot - ((h.loS - yMin) / span) * (yBot - yTop) : null;
    const hiY = volatile ? yBot - ((h.hiS - yMin) / span) * (yBot - yTop) : null;
    return { ...h, plotForecastS, x, y, actY, volatile, loY, hiY, frac };
  });

  const ffY = yBot - ((freeFlowS - yMin) / span) * (yBot - yTop);
  const refLineMarkup =
    ffY >= yTop + 14 && ffY <= yBot + 4
      ? `<g opacity="0.52">` +
        `<line x1="${padX}" y1="${ffY.toFixed(1)}" x2="${W - padX}" y2="${ffY.toFixed(1)}" ` +
        `stroke="#9ca3af" stroke-width="1" stroke-dasharray="2 3.5"/>` +
        `<text x="${padX}" y="${Math.min(yBase - 2, ffY + 11).toFixed(1)}" text-anchor="start" fill="#6b7280" ` +
        `font-size="9" font-weight="500">Free flow ${esc(formatRefHuman(freeFlowS))}</text>` +
        `</g>`
      : '';

  const lineD = buildSmoothCurvePath(pts, yTop, yBot);
  const areaD = `${lineD} L ${pts[pts.length - 1].x.toFixed(1)} ${yBase} L ${pts[0].x.toFixed(1)} ${yBase} Z`;

  const strokeStops = pts
    .map((p) => `<stop offset="${(p.frac * 100).toFixed(1)}%" stop-color="${pointColor(p).stroke}"/>`)
    .join('');
  const fillStops = pts
    .map((p) => {
      const c = pointColor(p);
      return `<stop offset="${(p.frac * 100).toFixed(1)}%" stop-color="${c.fill}" stop-opacity="${c.op}"/>`;
    })
    .join('');

  const selPt = activePt ? pts.find((p) => p.hour === activePt.hour) : null;
  const selIsPastObs = Boolean(hasObserved && selPt && selPt.past && selPt.actY !== null);
  const obsPts = pts.filter((p) => p.past && p.actY !== null);

  let peakMarkup = '';
  const forecastRange = Math.max(...pts.map((p) => p.plotForecastS)) - Math.min(...pts.map((p) => p.plotForecastS));
  if (forecastRange >= 300 || (hasObserved && maxDur - minDur >= 300)) {
    const futurePts = pts.filter((p) => !p.past);
    let peakPt = pts.reduce((best, p) => (p.plotForecastS > best.plotForecastS ? p : best), pts[0]);
    let px = Math.max(44, Math.min(W - 44, peakPt.x));
    let py = Math.max(hasObserved ? 35 : 17, peakPt.y - 12);

    if (hasObserved) {
      const obsAboveNearPeak = obsPts.some((o) => Math.abs(o.x - px) < 44 && o.actY < peakPt.y + 10);
      if (obsAboveNearPeak && futurePts.length > 0) {
        peakPt = futurePts.reduce((best, p) => (p.plotForecastS > best.plotForecastS ? p : best), futurePts[0]);
        px = Math.max(44, Math.min(W - 44, peakPt.x + 18));
        py = Math.max(35, peakPt.y - 12);
      }
    }
    const peakFill = peakPt.delayMin >= 30 ? '#b91c1c' : '#b45309';
    const peakLabel = peakPt.plotForecastS === peakPt.durationS ? peakPt.durationHuman : formatRefHuman(peakPt.plotForecastS);
    peakMarkup = `<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" text-anchor="middle" fill="${peakFill}" font-size="11.5" font-weight="600">${esc(peakLabel)}</text>`;
  }

  const ribbonMarkup = buildUncertaintyRibbonMarkup(pts, yTop, yBot);
  let defsExtra = '';
  let bodyMarkup = '';

  if (!hasObserved) {
    bodyMarkup =
      `<path d="${areaD}" fill="url(#dsFill)"/>` +
      ribbonMarkup +
      `<path d="${lineD}" fill="none" stroke="url(#dsStroke)" stroke-width="3.5" stroke-linecap="round"/>` +
      peakMarkup;
  } else {
    const firstFutureIdx = pts.findIndex((p) => !p.past);
    const splitX = firstFutureIdx >= 0 ? pts[firstFutureIdx].x : W;
    defsExtra =
      `<clipPath id="dsClipPast"><rect x="0" y="0" width="${splitX.toFixed(1)}" height="${H}"/></clipPath>` +
      `<clipPath id="dsClipFuture"><rect x="${splitX.toFixed(1)}" y="0" width="${Math.max(0, W - splitX).toFixed(1)}" height="${H}"/></clipPath>`;

    // 1. Ghosted original forecast behind past hours
    let layers =
      `<g clip-path="url(#dsClipPast)">` +
      `<path d="${lineD}" fill="none" stroke="url(#dsStroke)" stroke-width="1.8" stroke-dasharray="4 3.5" stroke-linecap="round" opacity="0.44"/>` +
      `</g>`;

    // 2. Solid slate observed reality for contiguous measured past runs
    const runs = groupContiguousObserved(pts);
    for (const run of runs) {
      if (run.length >= 2) {
        const obsD = buildSmoothCurvePath(run, yTop, yBot);
        const obsAreaD = `${obsD} L ${run[run.length - 1].x.toFixed(1)} ${yBase} L ${run[0].x.toFixed(1)} ${yBase} Z`;
        layers += `<path d="${obsAreaD}" fill="#475569" opacity="0.08"/>`;
        for (let i = 0; i < run.length - 1; i += 1) {
          const segD = buildSegmentPath(run, i, yTop, yBot);
          const touchesInflight = run[i].actualState === 'inflight' || run[i + 1].actualState === 'inflight';
          if (touchesInflight) {
            layers += `<path d="${segD}" fill="none" stroke="#475569" stroke-width="2.4" stroke-dasharray="4 3" stroke-linecap="round" opacity="0.68"/>`;
          } else {
            layers += `<path d="${segD}" fill="none" stroke="#334155" stroke-width="3.0" stroke-linecap="round"/>`;
          }
        }
      }
      for (const o of run) {
        if (o.actualState === 'inflight') {
          layers += `<circle cx="${o.x.toFixed(1)}" cy="${o.y.toFixed(1)}" r="3.4" fill="#faf9f6" stroke="#475569" stroke-width="1.8"/>`;
        } else {
          layers += `<circle cx="${o.x.toFixed(1)}" cy="${o.y.toFixed(1)}" r="3.5" fill="#334155" stroke="#faf9f6" stroke-width="1.8"/>`;
        }
      }
    }

    // 3. Quiet inline value label on latest settled (or latest observed) point, placed on open side of curve
    const settledPts = obsPts.filter((p) => p.actualState !== 'inflight');
    const anchorPt = settledPts.length > 0 ? settledPts[settledPts.length - 1] : obsPts[obsPts.length - 1];
    if (anchorPt && !(selIsPastObs && selPt && selPt.hour === anchorPt.hour)) {
      const ancIdx = obsPts.indexOf(anchorPt);
      const prevObs = ancIdx > 0 ? obsPts[ancIdx - 1] : null;
      const nextObs = ancIdx >= 0 && ancIdx < obsPts.length - 1 ? obsPts[ancIdx + 1] : null;
      const slowerThanForecast = anchorPt.actY < anchorPt.y;
      const risingIntoAnchor = Boolean(prevObs && prevObs.actY > anchorPt.actY + 6 && !nextObs);
      const roomAboveUnderForecast = anchorPt.actY - anchorPt.y >= 24 && anchorPt.actY >= 46;
      const placeAbove = slowerThanForecast || (risingIntoAnchor && roomAboveUnderForecast);

      const lblY = placeAbove
        ? Math.max(32, anchorPt.actY - (slowerThanForecast ? 13 : 11))
        : Math.min(yBase - 2, anchorPt.actY + 15.5);
      const nudgeLeft = slowerThanForecast && nextObs && nextObs.actY < anchorPt.actY;
      const lblX = Math.max(54, Math.min(W - 54, nudgeLeft ? anchorPt.x - 10 : anchorPt.x));
      const suffix = anchorPt.actualState === 'inflight' ? ' en route' : ' actual';
      layers +=
        `<text x="${lblX.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle" fill="#334155" ` +
        `font-size="10.5" font-weight="600" paint-order="stroke" stroke="#faf9f6" stroke-width="3.5" stroke-linejoin="round">${esc(anchorPt.actualHuman + suffix)}</text>`;
    }

    // 4. Vivid colored forecast from Now forward (plus storm-only uncertainty ribbon when spread > 20m)
    if (firstFutureIdx >= 0) {
      layers +=
        `<g clip-path="url(#dsClipFuture)">` +
        `<path d="${areaD}" fill="url(#dsFill)"/>` +
        ribbonMarkup +
        `<path d="${lineD}" fill="none" stroke="url(#dsStroke)" stroke-width="3.5" stroke-linecap="round"/>` +
        `</g>`;

      // Quiet "Now" divider only when active selector is not already sitting on splitX
      if (!selPt || Math.abs(selPt.x - splitX) > 24) {
        layers +=
          `<line x1="${splitX.toFixed(1)}" y1="35" x2="${splitX.toFixed(1)}" y2="${yBase}" ` +
          `stroke="#9ca3af" stroke-width="1" stroke-dasharray="2 3" opacity="0.45"/>` +
          `<text x="${splitX.toFixed(1)}" y="28" text-anchor="middle" fill="#9ca3af" ` +
          `font-size="9.5" font-weight="600">Now</text>`;
      }
    }

    // 5. Borderless top-left micro-key tucked cleanly in the upper band (y=11)
    layers +=
      `<g opacity="0.82" font-size="10.5" font-weight="500" fill="#6b7280">` +
      `<line x1="26" y1="11" x2="38" y2="11" stroke="#334155" stroke-width="2.5" stroke-linecap="round"/>` +
      `<text x="43" y="14.5">Observed</text>` +
      `<line x1="103" y1="11" x2="115" y2="11" stroke="#d97706" stroke-width="1.8" stroke-dasharray="3 2.5"/>` +
      `<text x="120" y="14.5">Forecast</text>` +
      `</g>`;

    bodyMarkup = layers + peakMarkup;
  }

  let markerMarkup = '';
  const lineTopY = hasObserved ? 34 : 28;
  if (selPt) {
    if (selIsPastObs) {
      markerMarkup =
        `<line x1="${selPt.x.toFixed(1)}" y1="${lineTopY}" x2="${selPt.x.toFixed(1)}" y2="${yBase}" stroke="#475569" stroke-width="1.5" stroke-dasharray="3 3" opacity="0.55"/>` +
        `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.y.toFixed(1)}" r="5.5" fill="#faf9f6" stroke="${pointColor(selPt).stroke}" stroke-width="2" opacity="0.80"/>` +
        `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.actY.toFixed(1)}" r="7.5" fill="#334155" stroke="#faf9f6" stroke-width="3"/>`;
    } else {
      const markerColor = isScrubbed && selPt.delayMin >= 33 ? '#dc2626' : '#0f766e';
      markerMarkup =
        `<line x1="${selPt.x.toFixed(1)}" y1="${lineTopY}" x2="${selPt.x.toFixed(1)}" y2="${yBase}" stroke="${markerColor}" stroke-width="1.5" stroke-dasharray="3 3" opacity="0.6"/>` +
        `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.y.toFixed(1)}" r="7.5" fill="${markerColor}" stroke="#faf9f6" stroke-width="3"/>`;
    }
  }

  const ariaLabel = hasObserved
    ? 'Hourly drive time curve with solid observed actuals for earlier departures and forecast curve ahead'
    : 'Hourly drive time curve';

  const svg =
    `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${ariaLabel}">` +
    `<defs>` +
    `<linearGradient id="dsFill" x1="0" y1="0" x2="1" y2="0">${fillStops}</linearGradient>` +
    `<linearGradient id="dsStroke" x1="0" y1="0" x2="1" y2="0">${strokeStops}</linearGradient>` +
    defsExtra +
    `</defs>` +
    refLineMarkup +
    bodyMarkup +
    markerMarkup +
    `</svg>`;

  return { svg, pts, hasObserved };
}

export function renderWaveCurve({ host, axis, vm, activePt, isScrubbed, onSelectHour }) {
  const { svg, pts } = buildWaveCurveSvg({ vm, activePt, isScrubbed });
  if (pts.length === 0) {
    host.innerHTML = '';
    axis.innerHTML = '';
    return [];
  }

  host.innerHTML = svg;
  const selPt = activePt ? pts.find((p) => p.hour === activePt.hour) : null;

  axis.innerHTML = pts
    .map((p) => {
      const isOn = selPt && p.hour === selPt.hour;
      const cls = `ds-axis-btn${isOn ? ' ds-axis-btn--on' : ''}${p.past ? ' ds-axis-btn--past' : ''}`;
      let detail = p.durationHuman;
      if (p.past && p.actualHuman) {
        const tag = p.actualState === 'inflight' ? 'en route' : 'actual';
        const fcHuman = p.actualForecastHuman || p.durationHuman;
        detail = `${p.actualHuman} ${tag}, forecast ${fcHuman}`;
      }
      return `<button type="button" class="${cls}" data-hour="${p.hour}" aria-label="Leave at ${esc(p.label)} (${esc(detail)})">${esc(p.shortAxis)}</button>`;
    })
    .join('');

  axis.querySelectorAll('.ds-axis-btn').forEach((btn) => {
    btn.addEventListener('click', () => onSelectHour(Number(btn.dataset.hour)));
  });

  return pts;
}

export function attachCurveScrub(host, getPoints, onSelectHour) {
  if (!host) return;
  let dragging = false;

  const pickAtClientX = (clientX) => {
    const pts = getPoints();
    if (!pts.length) return;
    const rect = host.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((clientX - rect.left) / rect.width) * 412;
    let nearest = pts[0];
    let bestD = Infinity;
    for (const pt of pts) {
      const d = Math.abs(pt.x - svgX);
      if (d < bestD) {
        bestD = d;
        nearest = pt;
      }
    }
    onSelectHour(nearest.hour);
  };

  host.addEventListener('pointerdown', (e) => {
    dragging = true;
    host.setPointerCapture(e.pointerId);
    pickAtClientX(e.clientX);
  });
  host.addEventListener('pointermove', (e) => {
    if (dragging) pickAtClientX(e.clientX);
  });
  const stop = () => { dragging = false; };
  host.addEventListener('pointerup', stop);
  host.addEventListener('pointercancel', stop);
}
