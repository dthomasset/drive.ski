import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildShortPath,
  decodeGeohash,
  encodeGeohash,
  haversineKm,
  isValidGeohash,
  normalizeDirection,
  normalizeResortSlug,
  parseLatLonString,
  parseRouteUrl,
} from '../js/geohash.js';
import {
  buildTripViewModel,
  formatDurationHuman,
  formatHourParts,
  hasPrimaryClosureAtHour,
  interpFeeders,
  resolveDefaultDate,
  resolveDetourNotice,
  resolveHourAlert,
  shortRouteLabel,
} from '../js/view_model.js';
import { looksLikeStreetQuery, searchLocalPlaces } from '../js/places_search.js';
import { buildCorridorSegments, extractRoadPills } from '../js/why_sheet.js';
import { buildWaveCurveSvg } from '../js/curve.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeSyntheticFeeders() {
  // 2x2 synthetic grid:
  // (0,0) SW (Littleton/Morrison): closer to US-285 (8m) than I-70 (18m) & US-6 (24m), closer to CO-72 (22m) than CO-119 (40m)
  // (0,1) SE (Parker/COS): closer to US-24 (12m)
  // (1,0) NW (Boulder): closer to US-6 (22m) than I-70 (32m), closer to CO-119 (5m) than CO-72 (20m)
  // (1,1) NE (Denver/DIA): closer to I-70 (20m) than US-6 (26m)
  return {
    bounds: { lat_min: 39.5, lat_max: 40.0, lon_min: -105.3, lon_max: -104.8, step_deg: 0.5, rows: 2, cols: 2 },
    gateways: [
      { id: 'g_i70_morrison', short: 'I-70 Floyd Hill' },
      { id: 'g_us6_golden', short: 'US-6 Clear Creek' },
      { id: 'g_us285_morrison', short: 'US-285 Hoosier' },
      { id: 'g_co119_boulder', short: 'CO-119 Boulder Cyn' },
      { id: 'g_co72_arvada', short: 'CO-72 Coal Creek' },
      { id: 'g_us24_cos', short: 'US-24 Ute Pass' },
    ],
    places: [
      { id: 'boulder', label: 'Boulder', lat: 40.0, lon: -105.3 },
      { id: 'littleton', label: 'Littleton / Englewood', lat: 39.5, lon: -105.3 },
      { id: 'denver', label: 'Denver', lat: 40.0, lon: -104.8 },
    ],
    dur_min: [
      18, 24, 8, 40, 22, 60,   // (0,0) SW Littleton
      40, 48, 35, 70, 55, 12,  // (0,1) SE South/COS
      32, 22, 42, 5, 20, 90,   // (1,0) NW Boulder
      20, 26, 28, 35, 24, 65,  // (1,1) NE Denver
    ],
    dist_km: [
      20, 28, 10, 45, 25, 70,
      45, 55, 40, 80, 65, 15,
      36, 24, 48, 6, 22, 105,
      24, 30, 32, 40, 28, 75,
    ],
  };
}

function makeSyntheticResortFeed(overrides = {}) {
  return {
    schema_version: '2.0',
    local_time: '2026-12-05 21:35 MST',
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
      escape_note: 'US-285 via Hoosier Pass is only viable if I-70 is closed.',
      data_provenance: {
        data_quality: 'high',
        traffic_model: 'live_radar_and_historical_counts',
        caveat: '',
      },
      ...(overrides.resort || {}),
    },
    live_corridor: {
      wb: { status: 'FLOWING', has_closure: false, mean_mph: 58.0, coverage_pct: 95.0 },
      eb: { status: 'SLOW', has_closure: false, mean_mph: 42.0, coverage_pct: 91.0 },
    },
    active_alerts: overrides.active_alerts ?? [
      { event: 'Winter Storm Warning', headline: 'Winter Storm Warning until 11 AM' },
    ],
    route_days: overrides.route_days ?? [
      {
        date: '2026-12-05',
        day_label: 'Sat Dec 05',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 6, m_s: 6000, lo_s: 5700, hi_s: 6400, d_m: 30, st: 'CONGESTED', cl: false, cf: 85, sn: 2.0, tc: -8.0, r: 'peak', past: true },
            ],
          },
        },
        eb: {},
      },
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 1,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          // At 6 AM I-70 is jammed (+45m, 7200s); US-285 is 7300s (so Littleton flips to US-285!);
          // At 7 AM I-70 clears to 5400s (so Littleton switches back to I-70!)
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 6, m_s: 7200, lo_s: 6800, hi_s: 7800, d_m: 45, st: 'CONGESTED', cl: false, cf: 82, sn: 4.0, tc: -10.0, r: 'peak surge', past: false },
              { h: 7, m_s: 5400, lo_s: 5100, hi_s: 5800, d_m: 15, st: 'SLOW', cl: false, cf: 82, sn: 1.0, tc: -9.0, r: 'snow', past: false },
            ],
          },
          g_us6_golden: {
            route: 'US-6 Clear Creek',
            dist_m: 98000,
            hours: [
              { h: 6, m_s: 7260, lo_s: 6900, hi_s: 7850, d_m: 44, st: 'CONGESTED', cl: false, cf: 82, sn: 4.0, tc: -10.0, r: 'peak surge', past: false },
              { h: 7, m_s: 5460, lo_s: 5150, hi_s: 5850, d_m: 14, st: 'SLOW', cl: false, cf: 82, sn: 1.0, tc: -9.0, r: 'snow', past: false },
            ],
          },
          g_us285_morrison: {
            route: 'US-285 Hoosier',
            dist_m: 131200,
            hours: [
              { h: 6, m_s: 7300, lo_s: 6900, hi_s: 7900, d_m: 20, st: 'SLOW', cl: false, cf: 80, sn: 3.0, tc: -10.0, r: 'snow', past: false },
              { h: 7, m_s: 7200, lo_s: 6800, hi_s: 7700, d_m: 18, st: 'SLOW', cl: false, cf: 80, sn: 2.0, tc: -9.0, r: 'snow', past: false },
            ],
          },
          g_us24_cos: {
            route: 'US-24 Ute Pass',
            dist_m: 154500,
            hours: [
              { h: 6, m_s: 8400, lo_s: 7600, hi_s: 9500, d_m: 20, st: 'SLOW', cl: false, cf: 30, sn: 2.0, tc: -10.0, r: 'snow', past: false },
              { h: 7, m_s: 8400, lo_s: 7600, hi_s: 9500, d_m: 20, st: 'SLOW', cl: false, cf: 30, sn: 2.0, tc: -9.0, r: 'snow', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  };
}

test('geohash round-trip and Front Range accuracy', () => {
  const hash = encodeGeohash(40.015, -105.2705, 6);
  assert.equal(hash.length, 6);
  assert.equal(isValidGeohash(hash), true);
  assert.equal(isValidGeohash('invalid!'), false);

  const pt = decodeGeohash(hash);
  assert.ok(haversineKm(40.015, -105.2705, pt.lat, pt.lon) < 0.8);
});

test('short URL parser and builder cover anonymous geohash formats', () => {
  const parsed = parseRouteUrl('?breck/eb/9xj5ss/2026-12-07', '', '/');
  assert.deepEqual(parsed, { resort: 'breck', dir: 'eb', geohash: '9xj5ss', date: '2026-12-07' });

  const queryForm = parseRouteUrl('?to=winter-park&dir=home&at=9xj64f', '', '/');
  assert.equal(queryForm.resort, 'wp');
  assert.equal(queryForm.dir, 'eb');
  assert.equal(queryForm.geohash, '9xj64f');

  assert.equal(
    buildShortPath({ resort: 'breck', dir: 'wb', geohash: '9xj5ss', date: '2026-12-06', includeDate: false }),
    '?breck/wb/9xj5ss',
  );
  assert.equal(
    buildShortPath({ resort: 'breck', dir: 'eb', geohash: '9xj5ss', date: '2026-12-07', includeDate: true }),
    '?breck/eb/9xj5ss/2026-12-07',
  );

  assert.equal(normalizeResortSlug('breckenridge'), 'breck');
  assert.equal(normalizeDirection('home'), 'eb');
  assert.deepEqual(parseLatLonString('40.015, -105.27'), { lat: 40.015, lon: -105.27 });
  assert.equal(parseLatLonString('0, 0'), null);
});

test('per-location OSRM feeder + route_days dynamically adapts routes by location AND hour', () => {
  const feeders = makeSyntheticFeeders();
  const feed = makeSyntheticResortFeed();

  // Boulder NW (40.0, -105.3): picks US-6 Clear Creek
  const boulderHash = encodeGeohash(40.0, -105.3, 6);
  assert.equal(resolveDefaultDate(feed, 'wb', boulderHash, feeders), '2026-12-06');
  const vmBoulder = buildTripViewModel({ resortFeed: feed, feeders, geohash: boulderHash, dir: 'wb' });
  assert.equal(vmBoulder.origin.displayLabel, 'Boulder');
  assert.equal(vmBoulder.date.shortLabel, 'Tomorrow');
  assert.equal(vmBoulder.hourly[0].routeShort, 'US-6');
  assert.ok(vmBoulder.hourly[0].candidates.length >= 3);

  // Denver NE (40.0, -104.8): picks I-70 Floyd Hill
  const denverHash = encodeGeohash(40.0, -104.8, 6);
  const vmDenver = buildTripViewModel({ resortFeed: feed, feeders, geohash: denverHash, dir: 'wb' });
  assert.equal(vmDenver.hourly[0].routeShort, 'I-70');

  // Littleton SW (39.5, -105.3): dynamically flips to US-285 at jammed 6 AM, then switches back to I-70 at clear 7 AM!
  const littletonHash = encodeGeohash(39.5, -105.3, 6);
  const vmLittleton = buildTripViewModel({ resortFeed: feed, feeders, geohash: littletonHash, dir: 'wb' });
  assert.equal(vmLittleton.origin.displayLabel, 'Littleton');
  assert.equal(vmLittleton.hourly[0].hour, 6);
  assert.equal(vmLittleton.hourly[0].routeShort, 'US-285');
  assert.equal(vmLittleton.hourly[1].hour, 7);
  assert.equal(vmLittleton.hourly[1].routeShort, 'I-70');
});

test('closed primary gateway automatically fails over to fastest open alternate', () => {
  const feeders = makeSyntheticFeeders();
  const feed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 1,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_us6_golden: {
            route: 'US-6 Clear Creek',
            dist_m: 98000,
            hours: [{ h: 7, m_s: 5400, lo_s: 5100, hi_s: 5800, d_m: 10, st: 'CLOSED', cl: true, cf: 45, sn: 2, tc: -8, r: 'closure', past: false }],
          },
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [{ h: 7, m_s: 5800, lo_s: 5400, hi_s: 6200, d_m: 15, st: 'SLOW', cl: false, cf: 82, sn: 2, tc: -8, r: 'snow', past: false }],
          },
        },
        eb: {},
      },
    ],
  });

  const boulderHash = encodeGeohash(40.0, -105.3, 6);
  const vm = buildTripViewModel({ resortFeed: feed, feeders, geohash: boulderHash, dir: 'wb', dateIso: '2026-12-06' });
  assert.equal(vm.verdict, 'GO');
  assert.equal(vm.hourly[0].routeShort, 'I-70');
  assert.equal(vm.hourly[0].candidates[1].closed, true);

  // Detour notice clarifies open detour route ONLY when the primary corridor is closed
  const detourVm = { date: { key: 'today' }, resort: { corridorId: 'I-70' }, liveCorridor: { has_closure: true }, verdict: 'GO' };
  const detour = resolveDetourNotice(
    detourVm,
    { route: 'US-285 Hoosier', routeShort: 'US-285', closed: false, candidates: [{ route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: true }] },
  );
  assert.deepEqual(detour, { detourName: 'Hoosier Pass', closedLabel: 'I-70 Closure Active' });
  assert.equal(resolveDetourNotice({ date: { key: 'today' }, verdict: 'DONT_GO' }, { closed: true }), null);
  // When primary I-70 wins and ONLY an alternate (e.g. US-285 or US-6) is closed, MUST NOT show a detour!
  assert.equal(resolveDetourNotice(vm, vm.hourly[0]), null);
  assert.equal(
    resolveDetourNotice(detourVm, {
      hour: 8,
      route: 'I-70 Floyd Hill',
      routeShort: 'I-70',
      closed: false,
      candidates: [
        { route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: false },
        { route: 'US-285 Hoosier', routeShort: 'US-285', closed: true },
      ],
    }),
    null,
  );
  assert.equal(
    hasPrimaryClosureAtHour(detourVm, {
      hour: 8,
      route: 'I-70 Floyd Hill',
      routeShort: 'I-70',
      closed: false,
      candidates: [
        { route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: false },
        { route: 'US-285 Hoosier', routeShort: 'US-285', closed: true },
      ],
    }),
    false,
  );
  // Future open hour (e.g. 5 PM EB) with no closed candidate MUST NOT claim closure active!
  assert.equal(
    resolveDetourNotice(detourVm, {
      hour: 17,
      route: 'I-70 Floyd Hill',
      routeShort: 'I-70',
      closed: false,
      candidates: [{ route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: false }],
    }),
    null,
  );

  // Hour-accurate alert suppresses morning closure & expired morning warning at 5 PM,
  // while matching mid-hour onsets cleanly
  const alertVm = {
    date: { key: 'today', date: '2026-12-06' },
    resort: { corridorId: 'I-70', dataQuality: 'high' },
    liveCorridor: { has_closure: true },
    verdict: 'GO',
    activeAlerts: [{ event: 'Winter Storm Warning', onset: '2026-12-06T08:15:00-07:00', ends: '2026-12-06T11:00:00-07:00' }],
  };
  assert.equal(resolveHourAlert(alertVm, { hour: 7, closed: false }).headline, '');
  assert.equal(resolveHourAlert(alertVm, { hour: 8, closed: false }).headline, 'Winter Storm Warning');
  assert.equal(resolveHourAlert(alertVm, { hour: 11, closed: false }).headline, '');
  assert.equal(resolveHourAlert(alertVm, { hour: 17, closed: false }).headline, '');
  assert.equal(resolveHourAlert(alertVm, { hour: 8, closed: true }).headline, 'I-70 Closure Active');
});

test('bilinear feeder interpolation agrees smoothly across grid interior', () => {
  const feeders = makeSyntheticFeeders();
  const mid = interpFeeders(feeders, 39.75, -105.05);
  assert.ok(mid.g_i70_morrison.feederS > 18 * 60 && mid.g_i70_morrison.feederS < 40 * 60);
});

test('low_unmeasured resort surfaces honest caveat and warning metadata', () => {
  const feeders = makeSyntheticFeeders();
  const feed = makeSyntheticResortFeed({
    resort: {
      slug: 'eldora',
      name: 'Eldora',
      short: 'Eldora',
      corridor_id: 'CO-119',
      data_provenance: {
        data_quality: 'low_unmeasured',
        traffic_model: 'free_flow_unmeasured',
        caveat: 'No live CDOT radar speed sensors on CO-119.',
      },
    },
    active_alerts: [],
  });
  const vm = buildTripViewModel({ resortFeed: feed, feeders, geohash: encodeGeohash(40.0, -105.3, 6), dir: 'wb', dateIso: '2026-12-06' });
  assert.equal(vm.resort.dataQuality, 'low_unmeasured');
  assert.equal(vm.alertHeadline, 'Unmeasured canyon');
  assert.match(vm.resort.caveat, /No live CDOT radar/);
});

test('formatting helpers obey XhYm and short route rules', () => {
  assert.equal(formatDurationHuman(7200), '2h00m');
  assert.equal(formatDurationHuman(2880), '48m');
  assert.deepEqual(formatHourParts(5), { main: '5:00', ampm: 'AM', short: '5a' });
  assert.deepEqual(formatHourParts(16), { main: '4:00', ampm: 'PM', short: '4p' });
  assert.equal(shortRouteLabel('US-6 Clear Creek'), 'US-6');
  assert.equal(shortRouteLabel('I-70 Floyd Hill'), 'I-70');
  assert.equal(shortRouteLabel('CO-119 Boulder Cyn'), 'CO-119');
});

test('self-hosted Colorado places autocomplete resolves ZIPs, cities, pasted addresses, and street detection offline', () => {
  const bundle = {
    p: [
      ['Arvada', 'City', '9xj4x5'],
      ['Boulder', 'City', '9xj5ss'],
      ['Gunbarrel', 'Area', '9xj5vq'],
      ['80002', 'Arvada ZIP', '9xj62h'],
      ['80302', 'Boulder ZIP', '9xj5sk'],
    ],
  };

  assert.equal(searchLocalPlaces(bundle, '80302')[0].geohash, '9xj5sk');
  assert.equal(searchLocalPlaces(bundle, 'arv')[0].label, 'Arvada');
  assert.equal(searchLocalPlaces(bundle, '7500 Grandview Ave, Arvada, CO 80002')[0].label, '80002');
  assert.equal(searchLocalPlaces(bundle, '7500 Grandview Ave, Arvada')[0].label, 'Arvada');
  assert.equal(searchLocalPlaces(bundle, '40.015, -105.27')[0].label, 'Use coordinates');
  assert.equal(looksLikeStreetQuery('7500 Grandview Ave'), true);
  assert.equal(looksLikeStreetQuery('Boulder'), false);
});

test('why_sheet slices live I-70 zones cleanly to resort exit and ranks warnings + traction laws', () => {
  const liveWb = {
    status: 'STOPPED',
    has_closure: false,
    coverage_pct: 97.8,
    freshness_s: 120,
    blocked_stretches: [{ mp_from: 250, mp_to: 252 }],
    worst_stretches: [
      { status: 'SLOW', mp_from: 235, mp_to: 250, mean_speed_mph: 29, min_speed_mph: 15, provenance: 'MEASURED' },
      { status: 'FLOWING', mp_from: 163, mp_to: 235, mean_speed_mph: 55, min_speed_mph: 47, provenance: 'MEASURED' },
      { status: 'FLOWING', mp_from: 252, mp_to: 259, mean_speed_mph: 46, min_speed_mph: 43, provenance: 'MEASURED' },
    ],
    incidents: [
      { type: 'Traction Law Code 15', is_closure: false, mp: 241, end_mp: 259 },
      { type: 'Chain Law Code 18', is_closure: false, mp: 241, end_mp: 259 },
    ],
  };

  const segs = buildCorridorSegments(liveWb, { slug: 'breck', corridorId: 'I-70' }, 'wb');
  assert.equal(segs.unmeasured, false);
  // Clipped to Silverthorne MP 205 (never includes MP 163 Vail/Glenwood!)
  assert.equal(Math.min(...segs.ribbon.map((r) => r.mpLo)), 205);
  assert.equal(segs.highlights[0].status, 'STOPPED');
  assert.equal(segs.highlights[0].speedText, 'Standstill');
  assert.equal(segs.highlights[1].speedText, '15-29 mph');

  // Unmeasured CO-119 never shows fake green bars
  const unm = buildCorridorSegments({ coverage_pct: 0, has_closure: false, blocked_stretches: [] }, { slug: 'eldora', corridorId: 'CO-119' }, 'wb');
  assert.equal(unm.unmeasured, true);

  // Severity ranking picks Winter Storm Warning over Plains Advisory + extracts Traction/Chain pills
  const pills = extractRoadPills(
    {
      date: { key: 'today', date: '2026-12-06' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: {
        ...liveWb,
        incidents: [
          ...liveWb.incidents,
          { type: 'Road Closure', is_closure: true, mp: 225, end_mp: 225 },
        ],
      },
      activeAlerts: [
        { event: 'Winter Weather Advisory', onset: '2026-12-06T03:28:00-07:00', ends: '2026-12-06T11:00:00-07:00' },
        { event: 'Winter Storm Warning', onset: '2026-12-06T03:28:00-07:00', ends: '2026-12-06T11:00:00-07:00' },
      ],
    },
    { hour: 8, closed: false, candidates: [{ route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: true }], tempC: -13.3, snowMmH: 5.0 },
  );
  assert.match(pills[0].text, /^Winter Storm Warning/);
  assert.ok(pills.some((p) => p.text === 'Closure near MP 225'));
  assert.ok(pills.some((p) => /Traction Law Code 15/.test(p.text)));
  assert.ok(pills.some((p) => p.text === 'CMV Chain Law'));
  assert.ok(pills.some((p) => /°F/.test(p.text)));

  // At 5 PM open hour, expired morning warning & morning closure pill are suppressed
  const pmPills = extractRoadPills(
    {
      date: { key: 'today', date: '2026-12-06' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: {
        ...liveWb,
        incidents: [{ type: 'Road Closure', is_closure: true, mp: 225, end_mp: 225 }],
      },
      activeAlerts: [{ event: 'Winter Storm Warning', onset: '2026-12-06T03:28:00-07:00', ends: '2026-12-06T11:00:00-07:00' }],
    },
    { hour: 17, closed: false, candidates: [{ route: 'I-70 Floyd Hill', closed: false }], tempC: -8.0, snowMmH: 0 },
  );
  assert.equal(pmPills.some((p) => /Warning|Closure/.test(p.text)), false);

  // When only an alternate is closed and primary I-70 is open, Closure pill is suppressed
  const altClosedPills = extractRoadPills(
    {
      date: { key: 'today', date: '2026-12-06' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: {
        ...liveWb,
        incidents: [{ type: 'Road Closure', is_closure: true, mp: 225, end_mp: 225 }],
      },
      activeAlerts: [],
    },
    {
      hour: 8,
      closed: false,
      candidates: [
        { route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: false },
        { route: 'US-285 Hoosier', routeShort: 'US-285', closed: true },
      ],
      tempC: -8.0,
      snowMmH: 0,
    },
  );
  assert.equal(altClosedPills.some((p) => /Closure/.test(p.text)), false);

  // On Tomorrow, live CDOT incidents are never carried forward
  const tomPills = extractRoadPills(
    {
      date: { key: 'tomorrow', date: '2026-12-07' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: liveWb,
      activeAlerts: [],
    },
    { hour: 8, closed: false, candidates: [], tempC: -5.0, snowMmH: 0 },
  );
  assert.equal(tomPills.some((p) => /Traction|Chain|Closure/.test(p.text)), false);
});

test('observed actuals resolve door-to-door per geohash and render Option 3 solid reality + forecast ghost', () => {
  const feeders = makeSyntheticFeeders();
  const feed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 108400,
            hours: [
              { h: 5, m_s: 5800, lo_s: 5400, hi_s: 6300, d_m: 26, st: 'CONGESTED', cl: false, cf: 90, sn: 2, tc: -10, r: 'snow', past: true, act_s: 5200, act_st: 'settled', act_cov: 96 },
              { h: 6, m_s: 7200, lo_s: 6700, hi_s: 7800, d_m: 49, st: 'CONGESTED', cl: false, cf: 90, sn: 3, tc: -11, r: 'peak', past: true, act_s: 5100, act_st: 'settled', act_cov: 96 },
              { h: 7, m_s: 9000, lo_s: 8400, hi_s: 9800, d_m: 90, st: 'CLOSED', cl: true, cf: 45, sn: 4, tc: -11, r: 'closed', past: true, act_s: 6200, act_st: 'inflight', act_cov: 82 },
              { h: 8, m_s: 9000, lo_s: 8400, hi_s: 9800, d_m: 90, st: 'CLOSED', cl: true, cf: 45, sn: 4, tc: -11, r: 'closed', past: false },
              { h: 9, m_s: 6600, lo_s: 6100, hi_s: 7200, d_m: 40, st: 'CONGESTED', cl: false, cf: 88, sn: 2, tc: -10, r: 'snow', past: false },
            ],
          },
          g_us285_morrison: {
            route: 'US-285 Hoosier',
            dist_m: 131200,
            hours: [
              { h: 5, m_s: 6900, lo_s: 6500, hi_s: 7400, d_m: 10, st: 'OPEN', cl: false, cf: 75, sn: 2, tc: -10, r: 'snow', past: true },
              { h: 6, m_s: 7500, lo_s: 7100, hi_s: 8000, d_m: 20, st: 'SLOW', cl: false, cf: 75, sn: 3, tc: -11, r: 'snow', past: true },
              { h: 7, m_s: 7800, lo_s: 7300, hi_s: 8400, d_m: 28, st: 'SLOW', cl: false, cf: 54, sn: 4, tc: -11, r: 'detour', past: true },
              { h: 8, m_s: 7800, lo_s: 7300, hi_s: 8400, d_m: 28, st: 'SLOW', cl: false, cf: 54, sn: 4, tc: -11, r: 'detour', past: false },
              { h: 9, m_s: 7500, lo_s: 7100, hi_s: 8000, d_m: 20, st: 'SLOW', cl: false, cf: 75, sn: 2, tc: -10, r: 'snow', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  });

  const denverHash = encodeGeohash(40.0, -104.8, 6);
  const vm = buildTripViewModel({ resortFeed: feed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-06' });
  const i70FeederS = interpFeeders(feeders, vm.origin.lat, vm.origin.lon).g_i70_morrison.feederS;
  assert.equal(vm.hasObservedActuals, true);

  const h5 = vm.hourly.find((h) => h.hour === 5);
  const h6 = vm.hourly.find((h) => h.hour === 6);
  const h7 = vm.hourly.find((h) => h.hour === 7);
  const h8 = vm.hourly.find((h) => h.hour === 8);

  // 5a & 6a: door-to-door actualS = feederS + act_s
  assert.equal(h5.actualS, i70FeederS + 5200);
  assert.equal(h5.actualState, 'settled');
  assert.equal(h5.actualCovPct, 96);
  assert.equal(h6.actualS, i70FeederS + 5100);
  assert.equal(h6.actualDeltaMin, -35); // (feeder+5100) vs (feeder+7200) = -2100s = -35m
  // 7a: winning forecast detoured to US-285, yet I-70 observed inflight actual is surfaced honestly without bogus cross-route delta
  assert.equal(h7.routeShort, 'US-285');
  assert.equal(h7.actualS, i70FeederS + 6200);
  assert.equal(h7.actualState, 'inflight');
  assert.equal(h7.actualRoute, 'I-70');
  assert.equal(h7.actualMatchesWin, false);
  assert.equal(h7.actualForecastRoute, 'US-285');
  assert.equal(h7.actualDeltaMin, null);
  assert.equal(h6.actualMatchesWin, true);
  // Detour pill suppressed when inspecting observed past hour 7a, active on upcoming 8a
  assert.equal(resolveDetourNotice(vm, h7), null);
  assert.ok(resolveDetourNotice(vm, h8));
  assert.equal(h8.actualS, null);

  // Default state (selected 8a): Option 3 solid slate observed past + dashed forecast ghost + micro-key
  const defRes = buildWaveCurveSvg({ vm, activePt: h8, isScrubbed: false });
  assert.equal(defRes.hasObserved, true);
  assert.match(defRes.svg, /height="194"/);
  assert.match(defRes.svg, /id="dsClipPast"/);
  assert.match(defRes.svg, /stroke="#334155" stroke-width="3\.0"/);
  assert.match(defRes.svg, /stroke-dasharray="4 3\.5"/);
  assert.match(defRes.svg, />Observed</);
  assert.match(defRes.svg, />Forecast</);
  assert.match(defRes.svg, new RegExp(`${formatDurationHuman(h6.actualS)} actual`));
  assert.doesNotMatch(defRes.svg, />Now</); // suppressed because selector sits on 8a boundary!

  // Scrubbed to past 6a: solid slate dot on observed + hollow reference ring on forecast + Now divider + no colliding 6a label
  const scrubRes = buildWaveCurveSvg({ vm, activePt: h6, isScrubbed: true });
  assert.match(scrubRes.svg, /r="7\.5" fill="#334155"/);
  assert.match(scrubRes.svg, /r="5\.5" fill="#faf9f6"/);
  assert.match(scrubRes.svg, />Now</);
  assert.doesNotMatch(scrubRes.svg, new RegExp(`${formatDurationHuman(h6.actualS)} actual`));
  assert.doesNotMatch(scrubRes.svg, /\u2014/);

  // Unmeasured/Tomorrow curve (no actuals): compact 178px SVG with zero Observed key or clip split
  const noObsFeed = makeSyntheticResortFeed();
  const vmTmrw = buildTripViewModel({ resortFeed: noObsFeed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-06' });
  assert.equal(vmTmrw.hasObservedActuals, false);
  const plainRes = buildWaveCurveSvg({ vm: vmTmrw, activePt: vmTmrw.hourly[0], isScrubbed: false });
  assert.equal(plainRes.hasObserved, false);
  assert.match(plainRes.svg, /height="178"/);
  assert.doesNotMatch(plainRes.svg, /dsClipPast/);
  assert.doesNotMatch(plainRes.svg, />Observed</);
});

test('public repository files contain zero em-dashes, PII, or banned vendor names', () => {
  const files = [
    'index.html',
    'about.html',
    'agents.html',
    'SKILL.md',
    'robots.txt',
    'sitemap.xml',
    '404.html',
    'manifest.webmanifest',
    'sw.js',
    'styles/app.css',
    'js/geohash.js',
    'js/view_model.js',
    'js/curve.js',
    'js/places_search.js',
    'js/why_sheet.js',
    'js/app.js',
    'mcp/tools.mjs',
    'mcp/server.mjs',
    'mcp/worker.mjs',
    'mcp/package.json',
  ];
  const banned = [/\u2014/, /&mdash;/i, /\bpoplar\b/i, /\bthomasset\b/i, /\bHERE\b/, /open-meteo/i];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const rx of banned) {
      assert.equal(rx.test(text), false, `Forbidden pattern ${rx} matched in ${rel}`);
    }
  }
});
