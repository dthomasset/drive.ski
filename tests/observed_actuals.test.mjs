import test from 'node:test';
import assert from 'node:assert/strict';

import { lookupObservedBin, parseFeedNowMin, resolveObservedActual } from '../js/core/observed_actuals.js';
import { buildWaveCurveSvg } from '../js/curve.js';
import { encodeGeohash } from '../js/geohash.js';
import { buildTripViewModel } from '../js/view_model.js';
import { executeTool } from '../mcp/tools.mjs';

function makeFrontRangeFeeders() {
  // 2x2 grid covering Golden (SW, 7m), Denver (SE, 22m), Boulder (NW, 45m), Fort Collins (NE, 72m)
  return {
    bounds: { lat_min: 39.7, lat_max: 40.1, lon_min: -105.3, lon_max: -104.9, step_deg: 0.4, rows: 2, cols: 2 },
    gateways: [{ id: 'g_i70_morrison', short: 'I-70 Floyd Hill' }],
    places: [
      { id: 'golden', label: 'Golden', lat: 39.7, lon: -105.3 },
      { id: 'denver', label: 'Denver', lat: 39.7, lon: -104.9 },
      { id: 'boulder', label: 'Boulder', lat: 40.1, lon: -105.3 },
      { id: 'fort-collins', label: 'Fort Collins', lat: 40.1, lon: -104.9 },
    ],
    dur_min: [7, 22, 45, 72],
    dist_km: [10, 24, 47, 105],
  };
}

function makeFeedAt(localTime, { wbObsBins = null, wbRow = {}, ebRow = null } = {}) {
  const wbHours = [
    {
      h: 5,
      m_s: 4300,
      lo_s: 4000,
      hi_s: 4600,
      d_m: 2,
      st: 'OPEN',
      cl: false,
      cf: 82,
      sn: 0,
      tc: -12,
      r: 'winter tire rules',
      past: true,
      act_s: 4700,
      act_st: 'settled',
      act_cov: 77,
      act_mph: 55.2,
      ...wbRow,
    },
    {
      h: 6,
      m_s: 4200,
      lo_s: 4050,
      hi_s: 4450,
      d_m: 0,
      st: 'OPEN',
      cl: false,
      cf: 90,
      sn: 0,
      tc: -12,
      r: 'clear window',
      past: false,
    },
  ];
  const wbGw = { route: 'I-70 Floyd Hill', dist_m: 108400, hours: wbHours };
  if (wbObsBins) wbGw.obs_bins = wbObsBins;
  const ebBlock = ebRow
    ? {
        g_i70_morrison: {
          route: 'I-70 Floyd Hill',
          dist_m: 108400,
          hours: [
            {
              h: 14,
              m_s: 4500,
              lo_s: 4200,
              hi_s: 4900,
              d_m: 5,
              st: 'OPEN',
              cl: false,
              cf: 85,
              sn: 0,
              tc: -5,
              r: 'afternoon traffic',
              past: true,
              ...ebRow,
            },
            {
              h: 16,
              m_s: 4800,
              lo_s: 4400,
              hi_s: 5200,
              d_m: 10,
              st: 'SLOW',
              cl: false,
              cf: 80,
              sn: 0,
              tc: -6,
              r: 'peak return',
              past: false,
            },
          ],
        },
      }
    : {};

  return {
    schema_version: '2.0',
    generated_at_utc: '2026-12-08T13:57:00Z',
    local_time: localTime,
    resort: {
      slug: 'breck',
      name: 'Breckenridge',
      short: 'Breck',
      corridor_id: 'I-70',
      lat: 39.4802,
      lon: -106.0667,
      resort_type: 'destination_town',
      has_evening_town: true,
      lift_open: '08:55',
      lift_close: '16:00',
      data_provenance: { data_quality: 'high', traffic_model: 'live_radar_and_historical_counts' },
    },
    active_alerts: [],
    route_days: [
      {
        date: '2026-12-08',
        day_label: 'Tue Dec 08',
        horizon_days: 0,
        day_kind: 'weekday',
        is_holiday: false,
        wb: { g_i70_morrison: wbGw },
        eb: ebBlock,
      },
    ],
  };
}

test('parseFeedNowMin enforces calendar-date parity and rejects malformed clocks', () => {
  assert.equal(parseFeedNowMin('2026-12-08 06:57 MST', '2026-12-08'), 417);
  assert.equal(parseFeedNowMin('2026-12-08 15:30 MDT', '2026-12-08'), 930);
  assert.equal(parseFeedNowMin('2026-12-05 21:35 MST', '2026-12-06'), null);
  assert.equal(parseFeedNowMin('', '2026-12-08'), null);
});

test('WB obs_bins separates Denver settled from Boulder inflight at 06:57 MST and suppresses pre-gateway origins', () => {
  const feeders = makeFrontRangeFeeders();
  const obsBins = {
    step_m: 10,
    entries: {
      300: { s: 4680, st: 'settled', cov: 78, mph: 55.8 },
      310: { s: 4690, st: 'settled', cov: 78, mph: 55.6 },
      320: { s: 4700, st: 'settled', cov: 77, mph: 55.2 },
      330: { s: 4740, st: 'settled', cov: 77, mph: 54.8 },
      340: { s: 4900, st: 'inflight', cov: 76, mph: 52.0 },
      350: { s: 5100, st: 'inflight', cov: 75, mph: 49.0 },
    },
  };

  // 06:57 MST: Denver (22m feeder, enters 5:22) settled at ~6:40; Boulder (45m feeder, enters 5:45) arrives ~7:08 -> inflight!
  const feed0657 = makeFeedAt('2026-12-08 06:57 MST', { wbObsBins: obsBins });
  const denverVm = buildTripViewModel({
    resortFeed: feed0657,
    feeders,
    geohash: encodeGeohash(39.7, -104.9, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });
  const boulderVm = buildTripViewModel({
    resortFeed: feed0657,
    feeders,
    geohash: encodeGeohash(40.1, -105.3, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });

  const denH5 = denverVm.hourly.find((h) => h.hour === 5);
  const bldH5 = boulderVm.hourly.find((h) => h.hour === 5);

  // Denver interpolates 5:20 (4700s) & 5:30 (4740s) at 5:22 -> ~4708s + 1320s = 6028s (1h40m), settled
  assert.equal(denH5.actualState, 'settled');
  assert.ok(Math.abs(denH5.actualS - (1320 + 4708)) <= 10);

  // Boulder interpolates 5:40 (4900s) & 5:50 (5100s) at 5:45 -> ~5000s + 2700s = 7700s (2h08m), strictly inflight!
  assert.equal(bldH5.actualState, 'inflight');
  assert.ok(Math.abs(bldH5.actualS - (2700 + 5000)) <= 15);
  assert.equal(bldH5.actualMeanMph, 51);
  assert.equal(bldH5.actualCovPct, 75); // conservative min of bracketing bins

  // Curve renders en route label + hollow dot when default and hollow ring when scrubbed
  const defaultSvg = buildWaveCurveSvg({ vm: boulderVm, activePt: boulderVm.hourly[1], isScrubbed: false }).svg;
  assert.match(defaultSvg, /en route</);
  assert.doesNotMatch(defaultSvg, /actual</);
  const scrubbedSvg = buildWaveCurveSvg({ vm: boulderVm, activePt: bldH5, isScrubbed: true }).svg;
  assert.match(scrubbedSvg, /r="6\.8" fill="#faf9f6" stroke="#475569" stroke-width="2\.6"/);

  // At 06:05 MST, Fort Collins (72m feeder, enters 6:12 > 6:05) has NOT reached Morrison -> suppressed completely!
  const feed0605 = makeFeedAt('2026-12-08 06:05 MST', { wbObsBins: obsBins });
  const focoVm = buildTripViewModel({
    resortFeed: feed0605,
    feeders,
    geohash: encodeGeohash(40.1, -104.9, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });
  const focoH5 = focoVm.hourly.find((h) => h.hour === 5);
  assert.equal(focoH5.actualS, null);
  assert.equal(focoH5.actualState, null);
  assert.equal(focoVm.hasObservedActuals, false);

  // At 06:57 MST, Fort Collins (enters 6:12 = 372m) has NO bin near 370/380 in obsBins -> NEVER falls back to Denver act_s!
  const focoLateVm = buildTripViewModel({
    resortFeed: feed0657,
    feeders,
    geohash: encodeGeohash(40.1, -104.9, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });
  assert.equal(focoLateVm.hourly.find((h) => h.hour === 5).actualS, null);

  // At 07:10 MST once both 340 and 350 settle and arrival (07:08) <= 07:10, Boulder transitions cleanly to settled
  const settledBins = {
    step_m: 10,
    entries: {
      340: { s: 4900, st: 'settled', cov: 76, mph: 52.0 },
      350: { s: 5100, st: 'settled', cov: 76, mph: 49.0 },
    },
  };
  const boulder0710 = buildTripViewModel({
    resortFeed: makeFeedAt('2026-12-08 07:10 MST', { wbObsBins: settledBins }),
    feeders,
    geohash: encodeGeohash(40.1, -105.3, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });
  assert.equal(boulder0710.hourly.find((h) => h.hour === 5).actualState, 'settled');
});

test('EB return trips and legacy feeds without obs_bins enforce door-to-door arrival causality', () => {
  const feeders = makeFrontRangeFeeders();

  // EB 2:00 PM departure: mountain leg act_s = 4740s (1h19m -> exited I-70 Morrison at 15:19, server marked settled)
  const ebRow = { act_s: 4740, act_st: 'settled', act_cov: 82, act_mph: 54.0 };
  const feed1530 = makeFeedAt('2026-12-08 15:30 MST', { ebRow });

  // Golden (7m feeder -> arrives 15:26 <= 15:30) settles; Boulder (45m feeder -> arrives 16:04 > 15:30) stays inflight!
  const goldenEb = buildTripViewModel({
    resortFeed: feed1530,
    feeders,
    geohash: encodeGeohash(39.7, -105.3, 6),
    dir: 'eb',
    dateIso: '2026-12-08',
  });
  const boulderEb1530 = buildTripViewModel({
    resortFeed: feed1530,
    feeders,
    geohash: encodeGeohash(40.1, -105.3, 6),
    dir: 'eb',
    dateIso: '2026-12-08',
  });
  assert.equal(goldenEb.hourly.find((h) => h.hour === 14).actualState, 'settled');
  assert.equal(boulderEb1530.hourly.find((h) => h.hour === 14).actualState, 'inflight');

  // At 16:05 MST, Boulder has arrived (16:04 <= 16:05) -> settled!
  const boulderEb1605 = buildTripViewModel({
    resortFeed: makeFeedAt('2026-12-08 16:05 MST', { ebRow }),
    feeders,
    geohash: encodeGeohash(40.1, -105.3, 6),
    dir: 'eb',
    dateIso: '2026-12-08',
  });
  assert.equal(boulderEb1605.hourly.find((h) => h.hour === 14).actualState, 'settled');

  // Legacy WB feed without obs_bins still enforces pre-gateway suppression + arrival causality
  const legacyRes = resolveObservedActual({
    dir: 'wb',
    hour: 5,
    feederS: 2700,
    row: { past: true, act_s: 4750, act_st: 'settled', act_cov: 77 },
    obsBins: null,
    feedNowMin: 6 * 60 + 57, // 06:57 MST vs 07:04 arrival
  });
  assert.equal(legacyRes.actualS, 7450);
  assert.equal(legacyRes.actualState, 'inflight');
});

test('lookupObservedBin handles closure brackets without interpolating durations and ignores future bins', () => {
  const bins = {
    step_m: 10,
    entries: {
      340: { s: 4800, st: 'settled', cov: 78, mph: 54.0 },
      350: { cl: true, cov: 78 },
      420: { s: 4100, st: 'settled', cov: 80, mph: 60.0 },
    },
  };
  // Closer to 340 (open) -> open duration; closer to 350 (closed) -> closure, never blended
  const nearOpen = lookupObservedBin(bins, 343, 417);
  assert.equal(nearOpen.closed, false);
  assert.equal(nearOpen.mountainS, 4800);

  const nearClosed = lookupObservedBin(bins, 348, 417);
  assert.equal(nearClosed.closed, true);
  assert.equal(nearClosed.mountainS, null);

  // Future bin 420 ignored when feedNowMin is 417
  assert.equal(lookupObservedBin(bins, 419, 417), null);
});

test('MCP get_ski_departure exposes honest actual_state (inflight for Boulder vs settled for Denver at 06:57)', async () => {
  const feeders = makeFrontRangeFeeders();
  const obsBins = {
    step_m: 10,
    entries: {
      320: { s: 4700, st: 'settled', cov: 77, mph: 55.2 },
      330: { s: 4740, st: 'settled', cov: 77, mph: 54.8 },
      340: { s: 4900, st: 'inflight', cov: 76, mph: 52.0 },
      350: { s: 5100, st: 'inflight', cov: 75, mph: 49.0 },
    },
  };
  const resortFeed = makeFeedAt('2026-12-08 06:57 MST', { wbObsBins: obsBins });
  const fetchImpl = async (url) => {
    const s = String(url);
    const body = s.includes('feeders.json') ? feeders : resortFeed;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const boulderRes = await executeTool(
    'get_ski_departure',
    { resort: 'breck', origin: encodeGeohash(40.1, -105.3, 6), direction: 'wb', date: '2026-12-08' },
    { baseUrl: 'https://drive.ski', fetchImpl },
  );
  const denverRes = await executeTool(
    'get_ski_departure',
    { resort: 'breck', origin: encodeGeohash(39.7, -104.9, 6), direction: 'wb', date: '2026-12-08' },
    { baseUrl: 'https://drive.ski', fetchImpl },
  );

  assert.equal(boulderRes.hourly[0].actual_state, 'inflight');
  assert.equal(denverRes.hourly[0].actual_state, 'settled');
  assert.ok(boulderRes.hourly[0].actual_s > denverRes.hourly[0].actual_s);
  assert.equal(boulderRes.hourly[1].actual_state, null);
});
