/**
 * drive.ski - Pure TTL feed cache and foreground/resume live refresh controller.
 *
 * Keeps open tabs aligned with minute-by-minute Cloudflare KV publishes while
 * pausing background intervals, deduplicating concurrent requests, and
 * preserving last-known data through canyon cell dead zones.
 */

export const RESORT_CACHE_TTL_MS = 60_000;
export const RECEIPTS_CACHE_TTL_MS = 300_000;
export const LIVE_REFRESH_INTERVAL_MS = 60_000;
export const VISIBILITY_REFRESH_MIN_AGE_MS = 45_000;
export const SW_UPDATE_CHECK_INTERVAL_MS = 1_800_000;

export function createTtlFeedCache({ ttlMs = RESORT_CACHE_TTL_MS, now = () => Date.now() } = {}) {
  const entries = new Map();
  const inflight = new Map();

  function get(key) {
    return entries.get(key)?.data ?? null;
  }

  function has(key) {
    return entries.has(key);
  }

  function getFetchedAt(key) {
    return entries.get(key)?.fetchedAtMs ?? 0;
  }

  function isFresh(key) {
    const entry = entries.get(key);
    return Boolean(entry && (now() - entry.fetchedAtMs) < ttlMs);
  }

  function set(key, data) {
    entries.set(key, { data, fetchedAtMs: now() });
    return data;
  }

  async function load(key, fetcher, { force = false, fallbackToStale = true } = {}) {
    if (!force && isFresh(key)) return entries.get(key).data;
    let req = inflight.get(key);
    if (!req) {
      req = Promise.resolve()
        .then(fetcher)
        .then((data) => {
          entries.set(key, { data, fetchedAtMs: now() });
          return data;
        })
        .finally(() => {
          inflight.delete(key);
        });
      inflight.set(key, req);
    }
    try {
      return await req;
    } catch (err) {
      if (fallbackToStale && entries.has(key)) return entries.get(key).data;
      throw err;
    }
  }

  return { get, has, getFetchedAt, isFresh, set, load };
}

export function createLiveRefreshController({
  refresh,
  isHidden = () => false,
  isOnline = () => true,
  now = () => Date.now(),
  intervalMs = LIVE_REFRESH_INTERVAL_MS,
  minVisibilityAgeMs = VISIBILITY_REFRESH_MIN_AGE_MS,
  setIntervalFn = (...args) => globalThis.setInterval(...args),
  clearIntervalFn = (id) => globalThis.clearInterval(id),
} = {}) {
  let lastRefreshAtMs = now();
  let inFlight = null;
  let timerId = null;

  function markFresh() {
    lastRefreshAtMs = now();
  }

  function getLastRefreshAt() {
    return lastRefreshAtMs;
  }

  async function trigger(reason = 'manual', { force = false } = {}) {
    if (reason === 'interval' && isHidden()) return { refreshed: false, skipped: 'hidden' };
    if (!isOnline()) return { refreshed: false, skipped: 'offline' };
    if (!force) {
      const ageMs = now() - lastRefreshAtMs;
      if (reason === 'visibility' && ageMs < minVisibilityAgeMs) {
        return { refreshed: false, skipped: 'fresh' };
      }
      if (reason === 'interval' && ageMs < Math.floor(intervalMs * 0.85)) {
        return { refreshed: false, skipped: 'recent' };
      }
    }
    if (inFlight) return inFlight;

    inFlight = Promise.resolve()
      .then(() => refresh(reason))
      .then(
        (ok) => {
          const refreshed = ok !== false;
          if (refreshed) lastRefreshAtMs = now();
          return { refreshed, reason };
        },
        () => ({ refreshed: false, reason, failed: true }),
      )
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  function start() {
    if (timerId !== null) return;
    timerId = setIntervalFn(() => {
      void trigger('interval');
    }, intervalMs);
  }

  function stop() {
    if (timerId === null) return;
    clearIntervalFn(timerId);
    timerId = null;
  }

  return { start, stop, trigger, markFresh, getLastRefreshAt };
}

export function isPopoverOpen(id) {
  const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
  if (!el || typeof el.matches !== 'function') return false;
  try {
    return el.matches(':popover-open');
  } catch {
    return false;
  }
}

export function isPickerPopoverOpen() {
  return (
    isPopoverOpen('ds-origin-pop') ||
    isPopoverOpen('ds-resort-pop') ||
    isPopoverOpen('ds-date-pop')
  );
}

export function bindLiveRefreshLifecycle({
  refresh,
  getSwRegistration = () => null,
  onPendingRenderRelease = null,
  intervalMs = LIVE_REFRESH_INTERVAL_MS,
  minVisibilityAgeMs = VISIBILITY_REFRESH_MIN_AGE_MS,
  swUpdateIntervalMs = SW_UPDATE_CHECK_INTERVAL_MS,
  now = () => Date.now(),
} = {}) {
  let lastSwUpdateCheckMs = now();
  const maybeCheckSwUpdate = () => {
    const reg = getSwRegistration();
    if (!reg || typeof reg.update !== 'function') return;
    const nowMs = now();
    if (nowMs - lastSwUpdateCheckMs < swUpdateIntervalMs) return;
    lastSwUpdateCheckMs = nowMs;
    reg.update().catch(() => {});
  };

  const controller = createLiveRefreshController({
    refresh,
    isHidden: () => Boolean(typeof document !== 'undefined' && document.hidden),
    isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
    now,
    intervalMs,
    minVisibilityAgeMs,
  });
  controller.start();

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        void controller.trigger('visibility');
        maybeCheckSwUpdate();
      }
    });
    if (typeof onPendingRenderRelease === 'function') {
      for (const popId of ['ds-origin-pop', 'ds-resort-pop', 'ds-date-pop']) {
        document.getElementById(popId)?.addEventListener('toggle', (e) => {
          if (e.newState === 'closed' && !isPickerPopoverOpen()) {
            onPendingRenderRelease();
          }
        });
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) {
        void controller.trigger('pageshow', { force: true });
        maybeCheckSwUpdate();
      }
    });
    window.addEventListener('online', () => {
      void controller.trigger('online', { force: true });
    });
  }

  return controller;
}
