import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ANALYTICS_STORAGE_KEY,
  classifyEntrySource,
  classifyLeadBucket,
  computeLeadMetrics,
  createAnalyticsClient,
  isBotEnvironment,
  sanitizeErrorSource,
  sanitizePagePath,
  sanitizeReferrerHost,
  sanitizeSearchMiss,
  toCoarseOriginZone,
} from '../js/analytics.js';
import { buildShortPath } from '../js/geohash.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

test('zero-cookie and zero-third-party-vendor invariant: analytics module never touches document.cookie or posthog', () => {
  const srcAnalytics = fs.readFileSync(path.join(ROOT, 'js', 'analytics.js'), 'utf8');
  assert.equal(/document\.cookie/.test(srcAnalytics), false);
  assert.equal(/posthog/i.test(srcAnalytics), false);
});

test('privacy sanitizer blocks block-level geohashes, URL queries, and street addresses', () => {
  // 6-char geohash is strictly truncated to 4-char metro box
  assert.equal(toCoarseOriginZone('9xj64f'), '9xj6');
  assert.equal(toCoarseOriginZone('9XJ5SS'), '9xj5');
  assert.equal(toCoarseOriginZone('abc'), null);

  // Page path & referrer strip queries/hashes and own host
  assert.equal(sanitizePagePath('/?breck/wb/9xj64f#top'), '/');
  assert.equal(sanitizePagePath('/about.html?foo=1'), '/about.html');
  assert.equal(sanitizeReferrerHost('https://drive.ski/?breck/wb/9xj64f', 'drive.ski'), null);
  assert.equal(sanitizeReferrerHost('https://www.reddit.com/r/COsnow/comments/abc?x=1', 'drive.ski'), 'reddit.com');

  // Search miss blocks digits, street suffixes, emails, and long text
  assert.deepEqual(sanitizeSearchMiss('1234 Pearl St Boulder'), { miss_kind: 'street_or_numeric', query_sanitized: null });
  assert.deepEqual(sanitizeSearchMiss('80302'), { miss_kind: 'street_or_numeric', query_sanitized: null });
  assert.deepEqual(sanitizeSearchMiss('Oak Street'), { miss_kind: 'street_or_numeric', query_sanitized: null });
  assert.deepEqual(sanitizeSearchMiss('user@example.com'), { miss_kind: 'street_or_numeric', query_sanitized: null });
  assert.deepEqual(sanitizeSearchMiss('Crested Butte'), { miss_kind: 'place_name', query_sanitized: 'crested butte' });
  assert.deepEqual(sanitizeSearchMiss('Monarch'), { miss_kind: 'place_name', query_sanitized: 'monarch' });

  // Error source strips query/origin
  assert.equal(sanitizeErrorSource('https://drive.ski/js/app.js?breck/wb/9xj64f'), 'js/app.js');
});

test('serialized beacon payloads post to first-party /_p and never leak 6-char URL geohash or auto-URL keys', () => {
  const shortPath = buildShortPath({ resort: 'breck', dir: 'wb', geohash: '9xj64f' });
  assert.match(shortPath, /9xj64f/);

  const sent = [];
  const client = createAnalyticsClient({
    config: { endpoint: '/_p', enabled: true, flushMs: 60000, maxBatchSize: 15 },
    localStorage: makeMemoryStorage(),
    sessionStorage: makeMemoryStorage(),
    now: () => Date.parse('2026-12-06T04:00:00Z'), // Sat Dec 5 21:00 MST
    window: {
      innerWidth: 390,
      location: { pathname: '/', search: `?${shortPath.replace(/^\?/, '')}`, hostname: 'drive.ski' },
      addEventListener: () => {},
    },
    document: { referrer: `https://drive.ski/${shortPath}`, addEventListener: () => {} },
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', webdriver: false },
    transport: (req) => sent.push(req),
  });

  client.trackSessionStart({ hadUrlRoute: true, hadSavedState: false });
  client.track('trip_viewed', {
    resort: 'breck',
    dir: 'wb',
    target_date: '2026-12-06',
    active_hour: 6,
    best_hour: 6,
    origin_zone: toCoarseOriginZone('9xj64f'),
    origin_hub_id: 'denver',
    $current_url: `https://drive.ski/${shortPath}`,
    $referrer: `https://drive.ski/${shortPath}`,
  });
  client.flush(true);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, '/_p');
  assert.equal('api_key' in sent[0].payload, false);
  const rawBody = sent[0].body;
  assert.equal(rawBody.includes('9xj64f'), false, '6-char geohash must never appear in serialized payload');
  assert.equal(rawBody.includes('$current_url'), false);
  assert.equal(rawBody.includes('$referrer'), false);
  assert.equal(rawBody.includes('?'), false);
  assert.equal(rawBody.includes('#'), false);

  const batch = sent[0].payload.batch;
  assert.equal(batch.length, 2);
  assert.equal(batch[0].event, 'session_start');
  assert.equal(batch[0].properties.entry_source, 'shared_link');
  assert.equal(batch[1].properties.origin_zone, '9xj6');
  assert.equal(/^[0-9b-hjkmnp-z]{5,}$/.test(batch[1].properties.origin_zone), false);
});

test('empty endpoint, bot user agents, sendBeacon lifecycle, and opt-out (including broken storage) behave safely', () => {
  const sent = [];
  const noEndpoint = createAnalyticsClient({
    config: { endpoint: '', enabled: true },
    localStorage: makeMemoryStorage(),
    sessionStorage: makeMemoryStorage(),
    transport: (req) => sent.push(req),
  });
  noEndpoint.track('trip_viewed', { resort: 'breck' });
  noEndpoint.flush(true);
  assert.equal(sent.length, 0);

  const bot = createAnalyticsClient({
    config: { endpoint: '/_p', enabled: true },
    localStorage: makeMemoryStorage(),
    sessionStorage: makeMemoryStorage(),
    navigator: { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)', webdriver: false },
    transport: (req) => sent.push(req),
  });
  bot.track('trip_viewed', { resort: 'breck' });
  bot.flush(true);
  assert.equal(sent.length, 0);
  assert.equal(isBotEnvironment('WhatsApp/2.24', false), true);
  assert.equal(isBotEnvironment('Mozilla/5.0 Safari', true), true);

  const ls = makeMemoryStorage();
  const optedOut = createAnalyticsClient({
    config: { endpoint: '/_p', enabled: true, flushMs: 60000 },
    localStorage: ls,
    sessionStorage: makeMemoryStorage(),
    transport: (req) => sent.push(req),
  });
  optedOut.track('trip_viewed', { resort: 'vail' });
  assert.equal(optedOut.getQueueLength(), 1);
  optedOut.setOptOut(true);
  assert.equal(optedOut.isOptedOut(), true);
  assert.equal(optedOut.getQueueLength(), 0);
  optedOut.track('trip_viewed', { resort: 'copper' });
  optedOut.flush(true);
  assert.equal(sent.length, 0);
  assert.deepEqual(JSON.parse(ls.getItem(ANALYTICS_STORAGE_KEY)), { optOut: true });

  // Throwing localStorage still respects in-memory opt-out
  const throwingStorage = {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('blocked'); },
  };
  const memClient = createAnalyticsClient({
    config: { endpoint: '/_p', enabled: true, flushMs: 60000 },
    localStorage: throwingStorage,
    sessionStorage: throwingStorage,
    transport: (req) => sent.push(req),
  });
  memClient.setOptOut(true);
  assert.equal(memClient.isOptedOut(), true);
  memClient.track('trip_viewed', { resort: 'breck' });
  memClient.flush(true);
  assert.equal(sent.length, 0);

  // pagehide triggers sendBeacon flush
  const listeners = {};
  const beacons = [];
  const beaconClient = createAnalyticsClient({
    config: { endpoint: '/_p', enabled: true, flushMs: 60000 },
    localStorage: makeMemoryStorage(),
    sessionStorage: makeMemoryStorage(),
    window: {
      innerWidth: 390,
      location: { pathname: '/', search: '', hostname: 'drive.ski' },
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
    },
    document: { referrer: '', addEventListener: () => {} },
    navigator: {
      userAgent: 'Mozilla/5.0',
      webdriver: false,
      sendBeacon: (url, blob) => {
        beacons.push({ url, type: blob.type, size: blob.size });
        return true;
      },
    },
  });
  beaconClient.track('trip_viewed', { resort: 'breck' });
  listeners.pagehide();
  assert.equal(beacons.length, 1);
  assert.equal(beacons[0].url, '/_p');
  assert.equal(beacons[0].type, 'text/plain');
});

test('returning visitor counts increment across sessions and compute lead-time buckets accurately', () => {
  const ls = makeMemoryStorage();
  const sent = [];
  let fakeNow = Date.parse('2026-12-06T04:00:00Z'); // Sat Dec 5 21:00 MST

  const client = createAnalyticsClient({
    config: { endpoint: '/_p', enabled: true, flushMs: 60000 },
    localStorage: ls,
    sessionStorage: makeMemoryStorage(),
    now: () => fakeNow,
    window: { innerWidth: 400, location: { pathname: '/', search: '', hostname: 'drive.ski' }, addEventListener: () => {} },
    document: { referrer: '', addEventListener: () => {} },
    navigator: { userAgent: 'Mozilla/5.0', webdriver: false },
    transport: (req) => sent.push(req),
  });

  const s1 = client.trackSessionStart({ hadUrlRoute: false, hadSavedState: false });
  assert.equal(s1.properties.is_returning, false);
  assert.equal(s1.properties.visit_number, 1);

  // Advance 8 hours to Sun Dec 6 05:00 MST -> new session + new active day
  fakeNow = Date.parse('2026-12-06T12:00:00Z');
  const s2 = client.trackSessionStart({ hadUrlRoute: false, hadSavedState: true });
  assert.equal(s2.properties.is_returning, true);
  assert.equal(s2.properties.visit_number, 2);
  assert.equal(s2.properties.active_days, 2);
  assert.equal(s2.properties.entry_source, 'returning_saved');

  // Lead-time checks (Sun Dec 6 05:00 MST -> Sun Dec 6 06:00 MST = 3600s = live_0_2h)
  const leadMorning = computeLeadMetrics('2026-12-06', 6, fakeNow);
  assert.equal(leadMorning.lead_s, 3600);
  assert.equal(leadMorning.lead_bucket, 'live_0_2h');
  assert.equal(leadMorning.used_dow_mt, 6); // Sunday (Mon=0..Sun=6)
  assert.equal(leadMorning.used_hour_mt, 5);

  // Sat Dec 5 21:00 MST -> Sun Dec 6 06:00 MST = 32400s (9h) = night_before_6_18h
  const leadEve = computeLeadMetrics('2026-12-06', 6, Date.parse('2026-12-06T04:00:00Z'));
  assert.equal(leadEve.lead_s, 32400);
  assert.equal(leadEve.lead_bucket, 'night_before_6_18h');
  assert.equal(classifyLeadBucket(-100), 'past');
  assert.equal(classifyEntrySource({ hadUrlRoute: true, hadSavedState: true }), 'returning_link');
  client.flush(true);
});

test('service worker serves analytics.js network-first with offline cache fallback and about.html truthfully discloses beacons', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.equal(swSrc.includes("'./js/analytics.js'"), true);
  assert.match(swSrc, /url\.pathname\.endsWith\('\/js\/analytics\.js'\)/);
  assert.match(swSrc, /caches\.match\(req\)/);
  assert.equal(swSrc.includes("if (url.pathname.endsWith('/js/analytics.js')) return;"), false);

  const aboutSrc = fs.readFileSync(path.join(ROOT, 'about.html'), 'utf8');
  assert.match(aboutSrc, /id="ds-analytics-toggle"/);
  assert.match(aboutSrc, /type="checkbox" switch/);
  assert.equal(/Zero tracking/i.test(aboutSrc), false);
  assert.equal(/PostHog/i.test(aboutSrc), false);
  assert.match(aboutSrc, /drive\.ski\/_p/);
  assert.equal(/Zero keystrokes are sent to any external server while typing/i.test(aboutSrc), false);
  assert.match(aboutSrc, /referrer domain/i);
  assert.match(aboutSrc, /search misses/i);
  assert.match(aboutSrc, /client error/i);
});
