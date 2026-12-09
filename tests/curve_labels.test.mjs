import test from 'node:test';
import assert from 'node:assert/strict';

import { buildWaveCurveSvg } from '../js/curve.js';
import { computeAsymmetricUncertaintyBands, computeGoldenWindows } from '../js/uncertainty.js';

function parseSvgTextBoxes(svg) {
  const boxes = [];
  for (const m of svg.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)) {
    const attrs = m[1];
    const text = m[2].trim();
    if (!text) continue;
    const x = Number((attrs.match(/\bx="([^"]+)"/) || [])[1]);
    const y = Number((attrs.match(/\by="([^"]+)"/) || [])[1]);
    const fontSize = Number((attrs.match(/\bfont-size="([^"]+)"/) || [])[1]) || 10.5;
    const anchor = (attrs.match(/\btext-anchor="([^"]+)"/) || [])[1] || 'start';
    const w = text.length * fontSize * 0.62;
    const left = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2;
    boxes.push({
      text,
      x,
      y,
      left,
      right: left + w,
      top: y - fontSize * 0.85,
      bottom: y + fontSize * 0.25,
    });
  }
  return boxes;
}

function findOverlappingPairs(svg) {
  const boxes = parseSvgTextBoxes(svg);
  const hits = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
        hits.push([a, b]);
      }
    }
  }
  return hits;
}

function makeHour({
  hour,
  durationS,
  delayMin,
  past = false,
  actualS = null,
  actualState = null,
  loS = undefined,
  hiS = undefined,
  rel = undefined,
}) {
  const fmt = (s) => {
    const m = Math.round(s / 60);
    return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
  };
  return {
    hour,
    label: `${hour > 12 ? hour - 12 : hour}:00 ${hour >= 12 ? 'PM' : 'AM'}`,
    shortAxis: `${hour > 12 ? hour - 12 : hour}${hour >= 12 ? 'p' : 'a'}`,
    durationS,
    curveForecastS: durationS,
    durationHuman: fmt(durationS),
    delayMin,
    curveDelayMin: delayMin,
    status: delayMin >= 33 ? 'CLOSED' : delayMin >= 15 ? 'CONGESTED' : 'CLEAR',
    closed: false,
    past,
    actualS,
    actualHuman: actualS !== null ? fmt(actualS) : null,
    actualState,
    ...(loS !== undefined ? { loS } : {}),
    ...(hiS !== undefined ? { hiS } : {}),
    ...(rel !== undefined ? { rel } : {}),
  };
}

test('clamped left-edge observed label never overlaps adjacent 6a past forecast peak (BC/Vail scenario)', () => {
  const hourly = [
    makeHour({ hour: 5, durationS: 8940, delayMin: 13, past: true, actualS: 9300, actualState: 'settled' }),
    makeHour({ hour: 6, durationS: 9180, delayMin: 15, past: true }),
    makeHour({ hour: 7, durationS: 8160, delayMin: 0 }),
    makeHour({ hour: 8, durationS: 8220, delayMin: 1 }),
    makeHour({ hour: 9, durationS: 8280, delayMin: 2 }),
    makeHour({ hour: 10, durationS: 8340, delayMin: 3 }),
    makeHour({ hour: 11, durationS: 8460, delayMin: 5 }),
  ];
  const vm = { hourly, confidencePct: 75, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const { svg } = buildWaveCurveSvg({ vm, activePt: hourly[2], isScrubbed: false });

  assert.match(svg, />2h35m actual</);
  assert.doesNotMatch(svg, />2h33m</, 'colliding 6a past peak label must relocate off the observed label');
  assert.match(svg, />2h21m</, 'peak label should relocate cleanly to the future forecast peak');
  assert.deepEqual(findOverlappingPairs(svg), []);
});

test('fast observed actual placed below curve avoids colliding with Free flow reference label', () => {
  const hourly = [
    makeHour({ hour: 5, durationS: 6000, delayMin: 10, past: true, actualS: 6120, actualState: 'settled' }),
    makeHour({ hour: 6, durationS: 5880, delayMin: 10, past: true, actualS: 5760, actualState: 'settled' }),
    makeHour({ hour: 7, durationS: 5400, delayMin: 0 }),
    makeHour({ hour: 8, durationS: 5460, delayMin: 1 }),
    makeHour({ hour: 9, durationS: 5460, delayMin: 1 }),
    makeHour({ hour: 10, durationS: 5520, delayMin: 2 }),
    makeHour({ hour: 11, durationS: 5520, delayMin: 2 }),
  ];
  const vm = { hourly, confidencePct: 80, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const { svg } = buildWaveCurveSvg({ vm, activePt: hourly[2], isScrubbed: false });

  assert.match(svg, />1h36m actual</);
  assert.match(svg, />Free flow /);
  assert.deepEqual(findOverlappingPairs(svg), []);
});

test('in-flight en route label, Now divider, and all-past peak labels never collide', () => {
  const inflightHourly = [
    makeHour({ hour: 5, durationS: 7200, delayMin: 18, past: true, actualS: 7500, actualState: 'inflight' }),
    makeHour({ hour: 6, durationS: 7440, delayMin: 22, past: true }),
    makeHour({ hour: 7, durationS: 6900, delayMin: 13 }),
    makeHour({ hour: 8, durationS: 6120, delayMin: 0 }),
    makeHour({ hour: 9, durationS: 6240, delayMin: 2 }),
  ];
  const vmInflight = { hourly: inflightHourly, confidencePct: 65, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const inflightSvg = buildWaveCurveSvg({ vm: vmInflight, activePt: inflightHourly[3], isScrubbed: false }).svg;
  assert.match(inflightSvg, />2h05m en route</);
  assert.deepEqual(findOverlappingPairs(inflightSvg), []);

  const allPastHourly = [
    makeHour({ hour: 5, durationS: 8940, delayMin: 13, past: true, actualS: 9300, actualState: 'settled' }),
    makeHour({ hour: 6, durationS: 9180, delayMin: 15, past: true }),
    makeHour({ hour: 7, durationS: 8160, delayMin: 0, past: true }),
  ];
  const vmPast = { hourly: allPastHourly, confidencePct: 80, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const pastSvg = buildWaveCurveSvg({ vm: vmPast, activePt: null, isScrubbed: false }).svg;
  assert.match(pastSvg, />2h35m actual</);
  assert.deepEqual(findOverlappingPairs(pastSvg), []);
});

test('extreme storm uncertainty suppresses yellow golden window and keeps band Y inside viewBox without crushing actuals', () => {
  const stormHourly = computeAsymmetricUncertaintyBands([
    makeHour({ hour: 6, durationS: 7200, delayMin: 12, past: true, actualS: 7800, actualState: 'settled', hiS: 8400, loS: 6600 }),
    makeHour({ hour: 7, durationS: 7260, delayMin: 13, past: true, actualS: 8580, actualState: 'settled', hiS: 8700, loS: 6600 }),
    makeHour({ hour: 8, durationS: 7200, delayMin: 12, past: true, actualS: 8100, actualState: 'inflight', hiS: 9000, loS: 6600 }),
    makeHour({ hour: 9, durationS: 7140, delayMin: 10, hiS: 12540, loS: 6540, rel: 'low' }),
    makeHour({ hour: 10, durationS: 7200, delayMin: 11, hiS: 12600, loS: 6540, rel: 'low' }),
    makeHour({ hour: 11, durationS: 7260, delayMin: 12, hiS: 12660, loS: 6600, rel: 'low' }),
  ], { confidencePct: 75, dataQuality: 'high', horizonDays: 0 });

  // High-volatility storm slots (+45m+ upper bound) must not get highlighted as Golden windows
  assert.deepEqual(computeGoldenWindows(stormHourly, { dir: 'wb' }), []);

  const vm = { hourly: stormHourly, confidencePct: 75, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const { svg, pts } = buildWaveCurveSvg({ vm, activePt: stormHourly[3], isScrubbed: false });
  assert.doesNotMatch(svg, /ds-golden-band/);
  // All rendered band Y coords must respect the [yTop-2, yBot+2] clamp ([48, 160]), and extreme s2HiY hits the top clamp
  let hitTopClamp = false;
  for (const p of pts) {
    if (p.s1HiY !== null) assert.ok(p.s1HiY >= 48 && p.s1HiY <= 160, `s1HiY out of clamp: ${p.s1HiY}`);
    if (p.s2HiY !== null) {
      assert.ok(p.s2HiY >= 48 && p.s2HiY <= 160, `s2HiY out of clamp: ${p.s2HiY}`);
      if (p.s2HiY <= 48.5) hitTopClamp = true;
    }
  }
  assert.ok(hitTopClamp, 'extreme storm s2HiY should clamp cleanly at yTop-2 ceiling');
  // 2h23m observed peak at 7a stays above Y=104 (with s1HiS left in coreDurs it was crushed to ~110.2)
  const pt7 = pts.find((p) => p.hour === 7);
  assert.ok(pt7 && pt7.actY < 104, `Observed peak was crushed by s1HiS: actY=${pt7?.actY}`);
});
