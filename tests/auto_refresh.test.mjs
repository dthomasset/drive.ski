import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  LIVE_REFRESH_INTERVAL_MS,
  RECEIPTS_CACHE_TTL_MS,
  RESORT_CACHE_TTL_MS,
  VISIBILITY_REFRESH_MIN_AGE_MS,
  createLiveRefreshController,
  createTtlFeedCache,
} from '../js/core/live_refresh.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('TTL feed cache serves fresh hits, expires at 60s, deduplicates in-flight loads, and keeps stale fallback offline', async () => {
  assert.equal(RESORT_CACHE_TTL_MS, 60_000);
  assert.equal(RECEIPTS_CACHE_TTL_MS, 300_000);

  let clock = 1_000_000;
  const cache = createTtlFeedCache({ ttlMs: 60_000, now: () => clock });
  let fetches = 0;

  const v1 = await cache.load('breck', async () => {
    fetches += 1;
    return { generated_at_utc: '2026-12-07T22:00:00Z', ver: 1 };
  });
  assert.equal(v1.ver, 1);
  assert.equal(fetches, 1);
  assert.equal(cache.isFresh('breck'), true);
  assert.equal(cache.get('breck')?.ver, 1);

  // Within TTL: zero extra network calls
  clock += 30_000;
  const cached = await cache.load('breck', async () => {
    fetches += 1;
    return { ver: 99 };
  });
  assert.equal(cached.ver, 1);
  assert.equal(fetches, 1);

  // Concurrent load after TTL expiry deduplicates into 1 fetch
  clock += 35_000; // 65s total -> expired
  assert.equal(cache.isFresh('breck'), false);
  let resolveFetch;
  const deferred = new Promise((r) => { resolveFetch = r; });
  const p1 = cache.load('breck', () => {
    fetches += 1;
    return deferred;
  });
  const p2 = cache.load('breck', () => {
    fetches += 1;
    return Promise.resolve({ ver: 999 });
  });
  resolveFetch({ generated_at_utc: '2026-12-07T22:01:05Z', ver: 2 });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ver, 2);
  assert.equal(r2.ver, 2);
  assert.equal(fetches, 2);
  assert.equal(cache.isFresh('breck'), true);

  // Offline failure with fallbackToStale: true keeps last good payload without advancing fetchedAt
  const prevFetchedAt = cache.getFetchedAt('breck');
  clock += 90_000;
  const staleFallback = await cache.load(
    'breck',
    async () => { throw new Error('tunnel offline'); },
    { fallbackToStale: true },
  );
  assert.equal(staleFallback.ver, 2);
  assert.equal(cache.getFetchedAt('breck'), prevFetchedAt);
  assert.equal(cache.isFresh('breck'), false);

  // Offline failure with fallbackToStale: false rejects so auto-refresh knows network failed, while retaining cached data
  await assert.rejects(
    cache.load('breck', async () => { throw new Error('still offline'); }, { force: true, fallbackToStale: false }),
    /still offline/,
  );
  assert.equal(cache.get('breck')?.ver, 2);

  // Concurrent callers sharing an in-flight failure respect their own fallbackToStale option independently
  let rejectShared;
  const sharedFail = new Promise((_, rej) => { rejectShared = rej; });
  const strictP = cache.load('breck', () => sharedFail, { force: true, fallbackToStale: false });
  const fallbackP = cache.load('breck', () => Promise.resolve({ ver: 888 }), { force: true, fallbackToStale: true });
  rejectShared(new Error('shared tunnel drop'));
  await assert.rejects(strictP, /shared tunnel drop/);
  const fallbackVal = await fallbackP;
  assert.equal(fallbackVal.ver, 2);
  assert.equal(cache.get('breck')?.ver, 2);

  // Cold miss failure propagates
  await assert.rejects(
    cache.load('eldora', async () => { throw new Error('cold offline'); }),
    /cold offline/,
  );
  assert.equal(cache.get('eldora'), null);
});

test('live refresh controller pauses in background, refreshes on visibility resume / reconnect, and deduplicates ticks', async () => {
  assert.equal(LIVE_REFRESH_INTERVAL_MS, 60_000);
  assert.equal(VISIBILITY_REFRESH_MIN_AGE_MS, 45_000);

  let clock = 10_000;
  let hidden = false;
  let online = true;
  let nextOk = true;
  const calls = [];
  let intervalCb = null;
  let clearedId = null;

  const ctrl = createLiveRefreshController({
    refresh: async (reason) => {
      calls.push({ reason, at: clock });
      return nextOk;
    },
    isHidden: () => hidden,
    isOnline: () => online,
    now: () => clock,
    intervalMs: 60_000,
    minVisibilityAgeMs: 45_000,
    setIntervalFn: (fn) => { intervalCb = fn; return 42; },
    clearIntervalFn: (id) => { clearedId = id; },
  });

  ctrl.start();
  assert.equal(typeof intervalCb, 'function');

  // Background tab skips interval tick (zero battery/network waste)
  clock += 60_000;
  hidden = true;
  const hiddenRes = await ctrl.trigger('interval');
  assert.deepEqual(hiddenRes, { refreshed: false, skipped: 'hidden' });
  assert.equal(calls.length, 0);

  // Returning to foreground after >= 45s triggers immediate refresh
  hidden = false;
  const visRes = await ctrl.trigger('visibility');
  assert.deepEqual(visRes, { refreshed: true, reason: 'visibility' });
  assert.equal(calls.length, 1);

  // Quick alt-tab 10s later does NOT double-fetch
  clock += 10_000;
  const freshVis = await ctrl.trigger('visibility');
  assert.deepEqual(freshVis, { refreshed: false, skipped: 'fresh' });
  const recentTick = await ctrl.trigger('interval');
  assert.deepEqual(recentTick, { refreshed: false, skipped: 'recent' });
  assert.equal(calls.length, 1);

  // Normal foreground 60s interval tick refreshes
  clock += 50_000; // 60s since last refresh
  intervalCb();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].reason, 'interval');

  // Offline skips refresh; reconnect with force: true refreshes immediately
  online = false;
  clock += 60_000;
  const offlineRes = await ctrl.trigger('interval');
  assert.deepEqual(offlineRes, { refreshed: false, skipped: 'offline' });
  online = true;
  const [onlineRes, dedupRes] = await Promise.all([
    ctrl.trigger('online', { force: true }),
    ctrl.trigger('visibility', { force: true }),
  ]);
  assert.deepEqual(onlineRes, { refreshed: true, reason: 'online' });
  assert.deepEqual(dedupRes, { refreshed: true, reason: 'online' });
  assert.equal(calls.length, 3);

  // Failed refresh does NOT mark timestamp fresh, so immediate retry works
  const prevStamp = ctrl.getLastRefreshAt();
  clock += 60_000;
  nextOk = false;
  const failRes = await ctrl.trigger('interval');
  assert.deepEqual(failRes, { refreshed: false, reason: 'interval' });
  assert.equal(ctrl.getLastRefreshAt(), prevStamp);

  nextOk = true;
  const retryRes = await ctrl.trigger('visibility');
  assert.deepEqual(retryRes, { refreshed: true, reason: 'visibility' });
  assert.equal(ctrl.getLastRefreshAt(), clock);

  ctrl.stop();
  assert.equal(clearedId, 42);
});

test('service worker enforces conditional revalidation (no-cache) on dynamic /api/v1/* endpoints while caching static references', async () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const listeners = {};
  const stores = new Map();
  const origin = 'https://drive.ski';
  const toKey = (reqOrUrl) => new URL(typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url, origin).href;
  const openStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return { put: async (k, v) => { map.set(toKey(k), v); } };
  };

  const fetchCalls = [];
  let fetchMode = 'online';
  const sandbox = {
    URL,
    Request: class FakeRequest {
      constructor(input, init = {}) {
        this.url = typeof input === 'string' ? input : input.url;
        this.method = init.method || input?.method || 'GET';
        this.mode = init.mode || input?.mode || 'cors';
        this.redirect = init.redirect || input?.redirect || 'follow';
        this.cache = init.cache || input?.cache || 'default';
      }
    },
    caches: {
      open: async (name) => openStore(name),
      keys: async () => [...stores.keys()],
      delete: async (k) => stores.delete(k),
      match: async (reqOrUrl) => {
        const target = toKey(reqOrUrl);
        for (const map of stores.values()) {
          if (map.has(target)) return map.get(target);
        }
        return undefined;
      },
    },
    fetch: async (req) => {
      fetchCalls.push(req);
      if (fetchMode === 'offline') throw new Error('offline');
      return { ok: true, status: 200, redirected: false, body: `LIVE:${req.url}`, clone() { return this; } };
    },
    self: {
      location: { origin },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      addEventListener: (type, fn) => { listeners[type] = fn; },
    },
  };
  vm.runInNewContext(swSrc, sandbox);

  const dispatchFetch = async (url) => {
    let respPromise = null;
    const waits = [];
    listeners.fetch({
      request: { url, method: 'GET', mode: 'cors', cache: 'default' },
      respondWith: (p) => { respPromise = p; },
      waitUntil: (p) => { waits.push(p); },
    });
    const res = await respPromise;
    await Promise.all(waits);
    return res;
  };

  // Dynamic live JSON forces cache: 'no-cache' conditional revalidation
  const breckRes = await dispatchFetch(`${origin}/api/v1/resorts/breck.json`);
  assert.equal(breckRes.body, `LIVE:${origin}/api/v1/resorts/breck.json`);
  assert.equal(fetchCalls[0].cache, 'no-cache');

  // Static reference feeds (feeders.json, places.json) keep normal HTTP cache behavior
  await dispatchFetch(`${origin}/api/v1/feeders.json`);
  await dispatchFetch(`${origin}/api/v1/places.json`);
  assert.equal(fetchCalls[1].cache, 'default');
  assert.equal(fetchCalls[2].cache, 'default');

  // Offline falls back seamlessly to cached DATA_CACHE copy
  fetchMode = 'offline';
  const offlineBreck = await dispatchFetch(`${origin}/api/v1/resorts/breck.json`);
  assert.equal(offlineBreck.body, `LIVE:${origin}/api/v1/resorts/breck.json`);
});

test('app.js and live_refresh.js wire visibilitychange, pageshow, online, and non-disruptive refresh without inflating trip_viewed beacons', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
  const lrSrc = fs.readFileSync(path.join(ROOT, 'js', 'core', 'live_refresh.js'), 'utf8');
  assert.match(lrSrc, /addEventListener\('visibilitychange'/);
  assert.match(lrSrc, /addEventListener\('pageshow'/);
  assert.match(lrSrc, /addEventListener\('online'/);
  assert.match(appSrc, /bindLiveRefreshLifecycle\(/);
  assert.match(appSrc, /isPickerPopoverOpen\(\)/);
  assert.match(appSrc, /savedWhyScroll/);

  // refreshLiveData must never set pendingTripTrigger so 60s polls do not inflate trip_viewed analytics
  const refreshBody = appSrc.match(/async function refreshLiveData\(\)[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(refreshBody.length > 100, 'refreshLiveData function must exist');
  assert.doesNotMatch(refreshBody, /pendingTripTrigger/);
});
