/**
 * drive.ski - Bare Edge-to-Edge Interactive Curve Renderer (Hybrid A)
 */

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

export function renderWaveCurve({ host, axis, vm, activePt, isScrubbed, onSelectHour }) {
  const hourly = vm.hourly || [];
  if (hourly.length === 0) {
    host.innerHTML = '';
    axis.innerHTML = '';
    return [];
  }

  const W = 412;
  const H = 178;
  const padX = 26;
  const yTop = 36;
  const yBot = 148;
  const yBase = 166;

  const durs = hourly.map((h) => h.durationS);
  const minDur = Math.min(...durs);
  const maxDur = Math.max(...durs);
  const span = Math.max(1200, maxDur - minDur);

  const pts = hourly.map((h, i) => {
    const frac = hourly.length > 1 ? i / (hourly.length - 1) : 0.5;
    const x = padX + frac * (W - padX * 2);
    const norm = (h.durationS - minDur) / span;
    const y = yBot - norm * (yBot - yTop);
    return { ...h, x, y, frac };
  });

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

  let peakMarkup = '';
  if (maxDur - minDur >= 300) {
    const peakPt = pts.reduce((best, p) => (p.durationS > best.durationS ? p : best), pts[0]);
    const px = Math.max(44, Math.min(W - 44, peakPt.x));
    const py = Math.max(17, peakPt.y - 12);
    const peakFill = peakPt.delayMin >= 30 ? '#b91c1c' : '#b45309';
    peakMarkup = `<text x="${px.toFixed(1)}" y="${py.toFixed(1)}" text-anchor="middle" fill="${peakFill}" font-size="11.5" font-weight="600">${esc(peakPt.durationHuman)}</text>`;
  }

  const selPt = activePt ? pts.find((p) => p.hour === activePt.hour) : null;
  const markerColor = selPt && isScrubbed && selPt.delayMin >= 33 ? '#dc2626' : '#0f766e';
  const markerMarkup = selPt
    ? `<line x1="${selPt.x.toFixed(1)}" y1="28" x2="${selPt.x.toFixed(1)}" y2="${yBase}" stroke="${markerColor}" stroke-width="1.5" stroke-dasharray="3 3" opacity="0.6"/>` +
      `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.y.toFixed(1)}" r="7.5" fill="${markerColor}" stroke="#faf9f6" stroke-width="3"/>`
    : '';

  host.innerHTML =
    `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Hourly drive time curve">` +
    `<defs>` +
    `<linearGradient id="dsFill" x1="0" y1="0" x2="1" y2="0">${fillStops}</linearGradient>` +
    `<linearGradient id="dsStroke" x1="0" y1="0" x2="1" y2="0">${strokeStops}</linearGradient>` +
    `</defs>` +
    `<path d="${areaD}" fill="url(#dsFill)"/>` +
    `<path d="${lineD}" fill="none" stroke="url(#dsStroke)" stroke-width="3.5" stroke-linecap="round"/>` +
    peakMarkup +
    markerMarkup +
    `</svg>`;

  axis.innerHTML = pts
    .map((p) => {
      const isOn = selPt && p.hour === selPt.hour;
      const cls = `ds-axis-btn${isOn ? ' ds-axis-btn--on' : ''}${p.past ? ' ds-axis-btn--past' : ''}`;
      return `<button type="button" class="${cls}" data-hour="${p.hour}" aria-label="Leave at ${esc(p.label)} (${esc(p.durationHuman)})">${esc(p.shortAxis)}</button>`;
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
