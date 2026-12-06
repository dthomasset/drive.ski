/**
 * drive.ski - Visual "Why This Call" Sheet Builder
 *
 * Replaces flat key-value rows and contradictory corridor averages with:
 *   1. Per-zone live corridor ribbon cropped to the user's resort exit
 *   2. Highest-severity NWS alert + CDOT Traction/Chain law pills + weather
 *   3. Visual route comparison bars + tappable better-window Jump button
 */

import {
  formatHourParts,
  formatSnowInHr,
  formatTempF,
  hasPrimaryClosureAtHour,
  isAlertActiveAtHour,
  resolveDetourNotice,
} from './view_model.js';

const I70_WEST_EXIT_MP = {
  wp: 232,
  loveland: 216,
  abasin: 216,
  keystone: 205,
  breck: 205,
  copper: 195,
  vail: 176,
  bc: 167,
};

const I70_EAST_GATEWAY_MP = 259;

const I70_LANDMARKS = [
  [167, 'Avon'],
  [176, 'Vail'],
  [190, 'Vail Pass'],
  [195, 'Copper'],
  [205, 'Silverthorne'],
  [214, 'Eisenhower'],
  [228, 'Georgetown'],
  [232, 'Empire'],
  [240, 'Idaho Springs'],
  [244, 'Floyd Hill'],
  [252, 'El Rancho'],
  [259, 'C-470'],
];

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function nearestLandmark(mp) {
  let best = I70_LANDMARKS[0];
  let bestD = Infinity;
  for (const lm of I70_LANDMARKS) {
    const d = Math.abs(lm[0] - mp);
    if (d < bestD) {
      bestD = d;
      best = lm;
    }
  }
  return best[1];
}

function nameCorridorStretch(corridorId, mpLo, mpHi, dir) {
  if (corridorId !== 'I-70') {
    return `${corridorId} MP ${Math.round(mpLo)}-${Math.round(mpHi)}`;
  }
  const mid = (mpLo + mpHi) / 2;
  if (mpHi - mpLo <= 4) {
    return nearestLandmark(mid);
  }
  const startName = nearestLandmark(dir === 'wb' ? mpHi : mpLo);
  const endName = nearestLandmark(dir === 'wb' ? mpLo : mpHi);
  return startName === endName ? startName : `${startName} → ${endName}`;
}

function normalizeStatus(st) {
  const s = String(st || '').toUpperCase();
  if (s === 'CLOSED') return 'CLOSED';
  if (s === 'STOPPED') return 'STOPPED';
  if (s === 'SLOW' || s === 'CONGESTED') return 'SLOW';
  if (s === 'FLOWING' || s === 'OPEN') return 'FLOWING';
  return 'NO_DATA';
}

function formatFreshAge(freshnessS) {
  if (!Number.isFinite(freshnessS)) return 'Live';
  if (freshnessS < 60) return 'Just now';
  return `${Math.round(freshnessS / 60)}m ago`;
}

function corridorClipBounds(resort) {
  const isI70 = (resort?.corridorId || 'I-70') === 'I-70';
  return {
    isI70,
    clipLo: isI70 ? (I70_WEST_EXIT_MP[resort?.slug] ?? 205) : -Infinity,
    clipHi: isI70 ? I70_EAST_GATEWAY_MP : Infinity,
  };
}

function clipInterval(a, b, clipLo, clipHi) {
  const rawLo = Math.min(Number(a), Number(b));
  const rawHi = Math.max(Number(a), Number(b));
  if (!Number.isFinite(rawLo) || !Number.isFinite(rawHi)) return null;
  if (rawHi < clipLo || rawLo > clipHi) return null;
  return [Math.max(clipLo, rawLo), Math.min(clipHi, rawHi)];
}

function mergeIntervals(items) {
  if (items.length <= 1) return items;
  const sorted = items.slice().sort((a, b) => a.mpLo - b.mpLo);
  const merged = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    if (cur.mpLo <= prev.mpHi + 0.05) {
      prev.mpHi = Math.max(prev.mpHi, cur.mpHi);
      if (cur.status === 'CLOSED') prev.status = 'CLOSED';
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

/**
 * Slice and order live CDOT stretches strictly along the user's corridor trip.
 */
export function buildCorridorSegments(liveDir, resort, dir = 'wb') {
  if (!liveDir) return null;
  const corridorId = resort?.corridorId || 'I-70';
  const cov = Number(liveDir.coverage_pct ?? 0);
  const hasClosure = Boolean(liveDir.has_closure);

  if (cov <= 0 && !hasClosure && !(liveDir.blocked_stretches || []).length) {
    return {
      unmeasured: true,
      corridorId,
      freshLabel: formatFreshAge(liveDir.freshness_s),
      message: `No live CDOT radar speed sensors on ${corridorId}`,
      ribbon: [],
      highlights: [],
    };
  }

  const { isI70, clipLo, clipHi } = corridorClipBounds(resort);

  const raw = [];
  for (const s of liveDir.worst_stretches || []) {
    if (s.provenance === 'NO_DATA') continue;
    const clipped = clipInterval(s.mp_from, s.mp_to, clipLo, clipHi);
    if (!clipped || clipped[1] - clipped[0] < 0.3) continue;
    raw.push({
      mpLo: clipped[0],
      mpHi: clipped[1],
      status: normalizeStatus(s.status),
      meanMph: Number.isFinite(s.mean_speed_mph) ? Math.round(s.mean_speed_mph) : null,
      minMph: Number.isFinite(s.min_speed_mph) ? Math.round(s.min_speed_mph) : null,
    });
  }

  const rawBlocked = [];
  for (const b of liveDir.blocked_stretches || []) {
    const clipped = clipInterval(b.mp_from, b.mp_to, clipLo, clipHi);
    if (!clipped || clipped[1] - clipped[0] < 0.3) continue;
    rawBlocked.push({
      mpLo: clipped[0],
      mpHi: clipped[1],
      status: hasClosure ? 'CLOSED' : 'STOPPED',
      meanMph: 0,
      minMph: 0,
    });
  }
  const blocked = mergeIntervals(rawBlocked);

  let pieces = raw;
  for (const blk of blocked) {
    const next = [];
    for (const p of pieces) {
      if (p.mpHi <= blk.mpLo || p.mpLo >= blk.mpHi) {
        next.push(p);
      } else {
        if (p.mpLo < blk.mpLo - 0.2) next.push({ ...p, mpHi: blk.mpLo });
        if (p.mpHi > blk.mpHi + 0.2) next.push({ ...p, mpLo: blk.mpHi });
      }
    }
    pieces = next;
  }

  const all = [...pieces, ...blocked].filter((s) => s.status !== 'NO_DATA');
  if (all.length === 0) return null;

  all.sort((a, b) => (dir === 'wb' ? b.mpHi - a.mpHi : a.mpLo - b.mpLo));

  const ribbon = all.map((s) => ({
    ...s,
    lenMi: Math.max(0.1, s.mpHi - s.mpLo),
  }));

  // Pick up to 3 high-signal zone highlights: stopped/closed first, longest slow, longest flowing
  const bad = all.filter((s) => s.status === 'CLOSED' || s.status === 'STOPPED');
  const slow = all.filter((s) => s.status === 'SLOW').sort((a, b) => (b.mpHi - b.mpLo) - (a.mpHi - a.mpLo));
  const flow = all.filter((s) => s.status === 'FLOWING').sort((a, b) => (b.mpHi - b.mpLo) - (a.mpHi - a.mpLo));

  const picked = [];
  if (bad.length > 0) picked.push(bad[0]);
  if (slow.length > 0) picked.push(slow[0]);
  if (slow.length > 1 && picked.length < 2) picked.push(slow[1]);
  if (flow.length > 0 && picked.length < 3) picked.push(flow[0]);

  const highlights = picked.map((s) => {
    const label = nameCorridorStretch(corridorId, s.mpLo, s.mpHi, dir);
    const mpRange = `MP ${Math.round(s.mpLo)}-${Math.round(s.mpHi)}`;
    let speedText;
    if (s.status === 'CLOSED') speedText = 'Closed';
    else if (s.status === 'STOPPED') speedText = 'Standstill';
    else if (s.status === 'SLOW') {
      speedText =
        s.minMph !== null && s.meanMph !== null && s.meanMph - s.minMph >= 5
          ? `${s.minMph}-${s.meanMph} mph`
          : s.meanMph !== null
            ? `${s.meanMph} mph slow`
            : 'Slow';
    } else {
      speedText = s.meanMph !== null ? `${s.meanMph} mph flowing` : 'Flowing';
    }
    return { label, mpRange, status: s.status, speedText };
  });

  const minMp = Math.min(...all.map((s) => s.mpLo));
  const maxMp = Math.max(...all.map((s) => s.mpHi));
  const eastEnd = isI70 ? `${nearestLandmark(maxMp)} (MP ${Math.round(maxMp)})` : `MP ${Math.round(maxMp)}`;
  const westEnd = isI70 ? `${nearestLandmark(minMp)} (MP ${Math.round(minMp)})` : `MP ${Math.round(minMp)}`;
  const midLabel = isI70 && maxMp >= 244 && minMp <= 240 ? 'Floyd Hill' : '';

  return {
    unmeasured: false,
    corridorId,
    dirLabel: dir === 'wb' ? 'Westbound' : 'Eastbound',
    freshLabel: formatFreshAge(liveDir.freshness_s),
    leftLabel: dir === 'wb' ? eastEnd : westEnd,
    midLabel,
    rightLabel: dir === 'wb' ? westEnd : eastEnd,
    ribbon,
    highlights,
  };
}

function formatEndClock(isoStr) {
  if (!isoStr) return '';
  const m = String(isoStr).match(/T(\d{2}):(\d{2})/);
  if (!m) return '';
  const h24 = Number(m[1]);
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `til ${h12}${m[2] === '00' ? '' : `:${m[2]}`} ${ampm}`;
}

function alertSeverityRank(alert) {
  const ev = String(alert?.event || '');
  if (/blizzard|emergency|closure/i.test(ev)) return 4;
  if (/warning/i.test(ev)) return 3;
  if (/watch/i.test(ev)) return 2;
  return 1;
}

/**
 * Build compact road-rules, alert, and weather pills (deduplicated, severity-ranked).
 */
export function extractRoadPills(vm, activePt) {
  const pills = [];
  const isToday = !vm.date || vm.date.key === 'today';
  const hourHasClosure = hasPrimaryClosureAtHour(vm, activePt);

  // 1. Highest-severity NWS alert active for the selected departure hour
  const alerts = (vm.activeAlerts || [])
    .filter((a) => (activePt ? isAlertActiveAtHour(a, vm.date?.date, activePt.hour) : true))
    .slice()
    .sort((a, b) => alertSeverityRank(b) - alertSeverityRank(a));
  if (alerts.length > 0) {
    const top = alerts[0];
    const til = formatEndClock(top.ends);
    const tone = alertSeverityRank(top) >= 3 ? 'red' : 'warn';
    pills.push({ text: `${top.event || 'Winter Alert'}${til ? ` · ${til}` : ''}`, tone });
  }

  // 2. Active CDOT closures, Traction Law (Code 15), and CMV Chain Law (Code 18) strictly on the user's stretch (Today only)
  const { clipLo, clipHi } = corridorClipBounds(vm.resort);

  let tractionRange = null;
  let hasChainLaw = false;
  let closureMp = null;

  for (const inc of isToday ? vm.liveCorridor?.incidents || [] : []) {
    const clipped = clipInterval(inc.mp ?? 0, inc.end_mp ?? inc.mp ?? 0, clipLo, clipHi);
    if (!clipped) continue;
    const [cLo, cHi] = [Math.round(clipped[0]), Math.round(clipped[1])];
    const t = String(inc.type || '');
    if (inc.is_closure && hourHasClosure && closureMp === null) {
      const rawMp = Number(inc.mp ?? cLo);
      closureMp = Math.round(Math.max(clipLo, Math.min(clipHi, rawMp)));
    } else if (/traction law/i.test(t)) {
      if (!tractionRange || cHi - cLo > tractionRange[1] - tractionRange[0]) {
        tractionRange = [cLo, cHi];
      }
    } else if (/chain law/i.test(t)) {
      hasChainLaw = true;
    }
  }

  if (closureMp !== null) {
    pills.push({ text: `Closure near MP ${closureMp}`, tone: 'red' });
  }
  if (tractionRange) {
    const span = tractionRange[1] > tractionRange[0] ? ` (MP ${tractionRange[0]}-${tractionRange[1]})` : '';
    pills.push({ text: `Traction Law Code 15${span}`, tone: 'warn' });
  }
  if (hasChainLaw) {
    pills.push({ text: 'CMV Chain Law', tone: 'warn' });
  }

  // 3. Selected-hour corridor weather
  if (activePt) {
    const wx = [formatTempF(activePt.tempC), formatSnowInHr(activePt.snowMmH)].filter(Boolean);
    if (wx.length > 0) {
      pills.push({ text: wx.join(' · '), tone: 'neutral' });
    }
  }

  return pills;
}

function pickBetterJumpOption(vm, activePt) {
  if (!activePt) return null;
  const curS = activePt.durationS;
  if (!Number.isFinite(curS)) return null;

  // Prefer a named strategy option that saves >= 10 minutes vs selected hour
  let bestOpt = null;
  let bestSaveMin = 9;
  for (const st of vm.strategyOptions || []) {
    if (st.hour === activePt.hour) continue;
    const matchPt = (vm.hourly || []).find((h) => h.hour === st.hour);
    if (!matchPt || matchPt.past || matchPt.closed) continue;
    const saveMin = Math.round((curS - matchPt.durationS) / 60);
    if (saveMin > bestSaveMin) {
      bestSaveMin = saveMin;
      const parts = formatHourParts(st.hour);
      bestOpt = {
        hour: st.hour,
        label: st.hour > activePt.hour ? `Wait until ${parts.main} ${parts.ampm}` : `Leave at ${parts.main} ${parts.ampm}`,
        durationHuman: matchPt.durationHuman,
        saveMin,
      };
    }
  }
  return bestOpt;
}

export function renderWhySheetContent({ titleEl, subEl, bodyEl, vm, activePt, onJumpHour }) {
  if (!bodyEl || !vm) return;

  const hrLabel = activePt ? activePt.label : vm.date.shortLabel;
  if (titleEl) {
    titleEl.textContent =
      vm.dir === 'wb'
        ? `${vm.origin.displayLabel} → ${vm.resort.short} · ${hrLabel}`
        : `${vm.resort.short} → ${vm.origin.displayLabel} · ${hrLabel}`;
  }
  if (subEl) {
    const detour = resolveDetourNotice(vm, activePt);
    const delayTxt =
      activePt && activePt.delayMin >= 3
        ? `+${activePt.delayMin}m above free-flow`
        : 'Near free-flow';
    subEl.textContent = detour
      ? `Detour: ${detour.detourName} · ${detour.closedLabel}`
      : `Zone ${vm.origin.geohash} · ${delayTxt}`;
  }

  const sections = [];

  // 1. Live Per-Zone Corridor Ribbon (shown only when viewing Today)
  const segModel =
    !vm.date || vm.date.key === 'today' ? buildCorridorSegments(vm.liveCorridor, vm.resort, vm.dir) : null;
  if (segModel && !segModel.unmeasured && segModel.ribbon.length > 0) {
    const segBars = segModel.ribbon
      .map((s) => {
        const cls = s.status === 'CLOSED' || s.status === 'STOPPED' ? 'stop' : s.status === 'SLOW' ? 'slow' : 'flow';
        return `<div class="ds-seg ds-seg--${cls}" style="flex:${s.lenMi.toFixed(1)}"></div>`;
      })
      .join('');
    const zoneRows = segModel.highlights
      .map((z) => {
        const cls = z.status === 'CLOSED' || z.status === 'STOPPED' ? 'stop' : z.status === 'SLOW' ? 'slow' : 'flow';
        return (
          `<div class="ds-zone-row">` +
          `<span class="ds-zone-name"><span class="ds-dot ds-dot--${cls}"></span>${esc(z.label)} <span class="ds-zone-mp">${esc(z.mpRange)}</span></span>` +
          `<span class="ds-zone-val ds-zone-val--${cls}">${esc(z.speedText)}</span>` +
          `</div>`
        );
      })
      .join('');

    const dirTitle = vm.dir === 'wb' ? `Live ${segModel.corridorId} ${segModel.dirLabel} to ${vm.resort.short}` : `Live ${segModel.corridorId} ${segModel.dirLabel} from ${vm.resort.short}`;
    sections.push(
      `<div>` +
      `<div class="ds-sec-lbl"><span>${esc(dirTitle)}</span><span class="ds-sec-lbl__meta">${esc(segModel.freshLabel)}</span></div>` +
      `<div class="ds-ribbon-ends"><span>${esc(segModel.leftLabel)}</span>${segModel.midLabel ? `<span>${esc(segModel.midLabel)}</span>` : ''}<span>${esc(segModel.rightLabel)}</span></div>` +
      `<div class="ds-ribbon" role="img" aria-label="Live corridor speed breakdown">${segBars}</div>` +
      `<div class="ds-zones">${zoneRows}</div>` +
      `</div>`,
    );
  } else if (segModel?.unmeasured) {
    sections.push(
      `<div>` +
      `<div class="ds-sec-lbl"><span>Live ${esc(segModel.corridorId)} Sensors</span><span class="ds-sec-lbl__meta">${esc(segModel.freshLabel)}</span></div>` +
      `<div class="ds-note-box">${esc(segModel.message)}</div>` +
      `</div>`,
    );
  }

  // 2. Road Rules & Weather Pills
  const pills = extractRoadPills(vm, activePt);
  if (pills.length > 0) {
    const pillHtml = pills
      .map((p) => {
        const cls = p.tone === 'red' ? 'ds-pill ds-pill--red' : p.tone === 'warn' ? 'ds-pill ds-pill--warn' : 'ds-pill';
        return `<span class="${cls}">${esc(p.text)}</span>`;
      })
      .join('');
    sections.push(
      `<div><div class="ds-sec-lbl"><span>Road Rules &amp; Weather</span></div><div class="ds-pills">${pillHtml}</div></div>`,
    );
  }

  // 3. Visual Route Comparison Bars
  const cands = (activePt?.candidates || []).filter((c, idx) => idx <= 1 || c.closed || c.deltaMin <= 60);
  if (cands.length > 0) {
    const maxS = Math.max(...cands.map((c) => c.totalS || 1));
    const routeRows = cands
      .map((c, idx) => {
        const isWin = idx === 0 && !c.closed;
        const pct = Math.max(20, Math.round(((c.totalS || maxS) / maxS) * 100));
        const rightTxt = c.closed ? 'Closed' : isWin ? `${c.durationHuman} · Fastest` : `${c.durationHuman} (+${c.deltaMin}m)`;
        const cls = c.closed ? ' ds-route-item--closed' : isWin ? ' ds-route-item--win' : '';
        return (
          `<div class="ds-route-item${cls}">` +
          `<div class="ds-route-top"><span class="ds-route-name">${esc(c.route)}</span><span class="ds-route-time">${esc(rightTxt)}</span></div>` +
          `<div class="ds-bar-track"><div class="ds-bar-fill" style="width:${pct}%"></div></div>` +
          `</div>`
        );
      })
      .join('');
    sections.push(
      `<div><div class="ds-sec-lbl"><span>Routes at ${esc(hrLabel)}</span></div><div class="ds-routes">${routeRows}</div></div>`,
    );
  }

  // 4. Tappable Better-Time Jump Action
  const jump = pickBetterJumpOption(vm, activePt);
  if (jump) {
    sections.push(
      `<button type="button" class="ds-jump-row" data-jump-hour="${jump.hour}">` +
      `<span><strong>${esc(jump.label)}</strong> · ${esc(jump.durationHuman)} (saves ${jump.saveMin}m)</span>` +
      `<span class="ds-jump-cta">Jump →</span>` +
      `</button>`,
    );
  }

  // Only show honest data-coverage caveats (e.g. Eldora unmeasured canyon); omit self-evident route prose
  if (vm.resort.caveat) {
    sections.push(`<div class="ds-note-box"><strong>Data coverage:</strong> ${esc(vm.resort.caveat)}</div>`);
  }

  sections.push(
    `<div class="ds-why-foot">` +
    `<div class="ds-links-row">` +
    `<a href="api/v1/resorts/${esc(vm.resort.slug)}.json" target="_blank" rel="noopener">resort.json</a>` +
    `<a href="api/v1/feeders.json" target="_blank" rel="noopener">feeders.json</a>` +
    `<a href="llms.txt" target="_blank" rel="noopener">llms.txt</a>` +
    `</div>` +
    `<a class="ds-cotrip-link" href="https://www.cotrip.org/" target="_blank" rel="noopener">COtrip.org ↗</a>` +
    `</div>`,
  );

  bodyEl.innerHTML = sections.join('');
  bodyEl.querySelector('[data-jump-hour]')?.addEventListener('click', (e) => {
    const hr = Number(e.currentTarget.dataset.jumpHour);
    if (Number.isFinite(hr) && typeof onJumpHour === 'function') {
      onJumpHour(hr);
    }
  });
}
