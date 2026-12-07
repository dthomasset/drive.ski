/**
 * drive.ski - MCP Argument Resolvers, Strict Input Validators & Shared Helpers
 */

import {
  decodeGeohash,
  encodeGeohash,
  isValidGeohash,
  normalizeDirection,
  normalizeResortSlug,
  parseLatLonString,
} from '../js/geohash.js';
import { CANONICAL_HUBS, DEFAULT_HUB_GEOHASH } from '../js/view_model.js';
import { searchLocalPlaces } from '../js/places_search.js';

export const VALID_CORRIDORS = ['I-70', 'US-6', 'US-285', 'US-40', 'CO-119', 'CO-72', 'US-24'];
const VALID_CORRIDOR_SET = new Set(VALID_CORRIDORS);
export const VALID_PASSES = ['epic', 'ikon', 'independent'];
export const VALID_TIME_OF_DAY = ['ski_day', 'afternoon_evening', 'all'];
export const VALID_CONFIDENCE_LEVELS = ['typical', 'conservative'];
export const VALID_DETAIL_MODES = ['summary', 'full'];
export const VALID_SORT_BY = ['duration', 'delay', 'confidence'];

const COLORADO_LAT_MIN = 36.5;
const COLORADO_LAT_MAX = 41.5;
const COLORADO_LON_MIN = -109.5;
const COLORADO_LON_MAX = -102.0;

const MCP_RESORT_ALIASES = {
  'breck-ski-resort': 'breck',
  'breckenridge-resort': 'breck',
  'breckenridge-ski-area': 'breck',
  'keystone-ski-resort': 'keystone',
  'keystone-mountain': 'keystone',
  'copper-mountain-resort': 'copper',
  'copper-mtn': 'copper',
  'copper-ski-resort': 'copper',
  'vail-ski-resort': 'vail',
  'beaver-creek-resort': 'bc',
  'beaver-creek-ski-resort': 'bc',
  'bc-resort': 'bc',
  'arapahoe-basin-ski-area': 'abasin',
  'arapahoe-basin-ski-resort': 'abasin',
  'a-basin-ski-resort': 'abasin',
  'abasin-ski-area': 'abasin',
  'loveland-ski-resort': 'loveland',
  'loveland-basin': 'loveland',
  'winter-park-ski-resort': 'wp',
  'mary-jane': 'wp',
  'eldora-ski-resort': 'eldora',
  'eldora-ski-area': 'eldora',
  'steamboat-ski-resort': 'steamboat',
  'steamboat-ski-area': 'steamboat',
};

const MCP_DIRECTION_ALIASES = {
  'going-up': 'wb',
  going_up: 'wb',
  'going up': 'wb',
  'to-resort': 'wb',
  to_resort: 'wb',
  outbound: 'wb',
  morning: 'wb',
  'going-home': 'eb',
  going_home: 'eb',
  'going home': 'eb',
  return: 'eb',
  returning: 'eb',
  inbound: 'eb',
  afternoon: 'eb',
};

export function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function clipText(val, maxLen) {
  if (typeof val !== 'string') return '';
  const clean = val.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

export function bandBounds(pt) {
  if (!pt) return { lowS: null, highS: null };
  const lowS = Number.isFinite(pt.s2LoS)
    ? Math.round(pt.s2LoS)
    : Number.isFinite(pt.loS)
      ? Math.round(pt.loS)
      : null;
  const highS = Number.isFinite(pt.s2HiS)
    ? Math.round(pt.s2HiS)
    : Number.isFinite(pt.hiS)
      ? Math.round(pt.hiS)
      : null;
  return { lowS, highS };
}

export function buildShortUrl(slug, dir, geohash, dateIso, includeDate) {
  const urlParams = new URLSearchParams({ to: slug, dir, at: geohash });
  if (includeDate && dateIso) urlParams.set('date', dateIso);
  urlParams.set('utm_source', 'mcp');
  return `https://drive.ski/?${urlParams.toString()}`;
}

export function resolveMcpResortSlug(raw) {
  if (typeof raw !== 'string') return null;
  const direct = normalizeResortSlug(raw);
  if (direct) return direct;
  const stripped = raw
    .trim()
    .replace(/,?\s*(?:co|colorado)\s*$/i, '')
    .replace(/[.!/]+$/g, '')
    .trim();
  const afterStrip = normalizeResortSlug(stripped);
  if (afterStrip) return afterStrip;
  const slugKey = stripped.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  return MCP_RESORT_ALIASES[slugKey] || null;
}

export function resolveMcpDirection(raw) {
  if (raw === undefined || raw === null) return { dir: 'wb', fallback: false, note: null };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { dir: 'wb', fallback: false, note: null };
    const direct = normalizeDirection(trimmed);
    if (direct) return { dir: direct, fallback: false, note: null };
    const alias = MCP_DIRECTION_ALIASES[trimmed.toLowerCase()];
    if (alias) return { dir: alias, fallback: false, note: null };
    const clipped = trimmed.length > 32 ? `${trimmed.slice(0, 29)}...` : trimmed;
    return {
      dir: 'wb',
      fallback: true,
      note: `Unrecognized direction "${clipped}"; defaulted to wb (Going Up). Use wb or eb.`,
    };
  }
  return {
    dir: 'wb',
    fallback: true,
    note: 'Unrecognized direction value; defaulted to wb (Going Up). Use wb or eb.',
  };
}

function extractLocalDateIso(localTime, validDates = []) {
  const m = String(localTime || '').match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  return Array.isArray(validDates) && validDates.length > 0 ? validDates[0] : null;
}

function addDaysIso(isoDate, deltaDays) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export function resolveMcpDate(raw, localTime = '', validDates = []) {
  if (raw === undefined || raw === null) return { dateIso: null, fallback: false, note: null };
  if (typeof raw !== 'string') {
    return {
      dateIso: null,
      fallback: true,
      note: 'Unrecognized date value (expected YYYY-MM-DD, "today", or "tomorrow"); defaulted to next open ski day.',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { dateIso: null, fallback: false, note: null };

  const lower = trimmed.toLowerCase();
  let candidate = null;
  if (lower === 'today') {
    candidate = extractLocalDateIso(localTime, validDates);
  } else if (lower === 'tomorrow') {
    const base = extractLocalDateIso(localTime, validDates);
    candidate = base ? addDaysIso(base, 1) : null;
  } else {
    const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
        candidate = `${m[1]}-${m[2]}-${m[3]}`;
      }
    }
  }

  if (!candidate) {
    const clipped = trimmed.length > 32 ? `${trimmed.slice(0, 29)}...` : trimmed;
    return {
      dateIso: null,
      fallback: true,
      note: `Unrecognized date "${clipped}" (expected YYYY-MM-DD, "today", or "tomorrow"); defaulted to next open ski day.`,
    };
  }

  if (Array.isArray(validDates) && validDates.length > 0 && !validDates.includes(candidate)) {
    return {
      dateIso: null,
      fallback: true,
      note: `Date "${candidate}" is outside the forecast window (${validDates[0]} to ${validDates[validDates.length - 1]}); defaulted to next open ski day.`,
    };
  }

  return { dateIso: candidate, fallback: false, note: null };
}

export function resolveMcpArriveBy(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error('Invalid arrive_by: expected HH:MM (24h) or H:MM AM/PM.');
  }
  const s = raw.trim();
  if (!s) return null;

  const m12 = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (m12) {
    const h = Number(m12[1]);
    const min = m12[2] !== undefined ? Number(m12[2]) : 0;
    if (h >= 1 && h <= 12 && min >= 0 && min <= 59) {
      return ((h % 12) + (m12[3].toLowerCase() === 'pm' ? 12 : 0)) + min / 60;
    }
    throw new Error('Invalid arrive_by: expected HH:MM (24h) or H:MM AM/PM.');
  }

  const m24 = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m24) {
    const h = Number(m24[1]);
    const min = Number(m24[2]);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) return h + min / 60;
  }

  throw new Error('Invalid arrive_by: expected HH:MM (24h) or H:MM AM/PM.');
}

export function resolveMcpEnum(raw, paramName, allowedList, defaultVal) {
  if (raw === undefined || raw === null) return defaultVal;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return defaultVal;
    if (allowedList.includes(trimmed)) return trimmed;
  }
  throw new Error(`Invalid ${paramName}: expected one of ${allowedList.join(', ')}.`);
}

export function resolveMcpLimit(raw, defaultVal, minVal = 1, maxVal = 50) {
  if (raw === undefined || raw === null) return defaultVal;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < minVal) {
    throw new Error(`Invalid limit: expected an integer between ${minVal} and ${maxVal}.`);
  }
  return Math.min(maxVal, n);
}

export function resolveMcpCorridor(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error(`Unknown corridor. Valid corridors: ${VALID_CORRIDORS.join(', ')}.`);
  }
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;
  const norm = trimmed.match(/^(I|US|CO)[\s-]?(\d+)$/);
  const candidate = norm ? `${norm[1]}-${norm[2]}` : trimmed;
  if (!VALID_CORRIDOR_SET.has(candidate)) {
    throw new Error(`Unknown corridor. Valid corridors: ${VALID_CORRIDORS.join(', ')}.`);
  }
  return candidate;
}

function isWithinColorado(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= COLORADO_LAT_MIN &&
    lat <= COLORADO_LAT_MAX &&
    lon >= COLORADO_LON_MIN &&
    lon <= COLORADO_LON_MAX
  );
}

export function tryResolveOriginWithoutPlaces(originRaw) {
  if (originRaw === undefined || originRaw === null) {
    return { resolved: true, geohash: DEFAULT_HUB_GEOHASH, fallback: false, note: null };
  }
  if (isPlainObject(originRaw)) {
    const lat = Number(originRaw.lat ?? originRaw.latitude);
    const lon = Number(originRaw.lon ?? originRaw.lng ?? originRaw.longitude);
    if (isWithinColorado(lat, lon)) {
      return { resolved: true, geohash: encodeGeohash(lat, lon, 6), fallback: false, note: null };
    }
    return {
      resolved: true,
      geohash: DEFAULT_HUB_GEOHASH,
      fallback: true,
      note: 'Origin coordinates are outside Colorado coverage; defaulted to Denver.',
    };
  }
  if (typeof originRaw !== 'string' && typeof originRaw !== 'number') {
    return {
      resolved: true,
      geohash: DEFAULT_HUB_GEOHASH,
      fallback: true,
      note: 'Unrecognized origin value; defaulted to Denver.',
    };
  }
  const q = String(originRaw).trim();
  if (!q) return { resolved: true, geohash: DEFAULT_HUB_GEOHASH, fallback: false, note: null };

  const latLon = parseLatLonString(q);
  if (latLon) {
    if (isWithinColorado(latLon.lat, latLon.lon)) {
      return { resolved: true, geohash: encodeGeohash(latLon.lat, latLon.lon, 6), fallback: false, note: null };
    }
    return {
      resolved: true,
      geohash: DEFAULT_HUB_GEOHASH,
      fallback: true,
      note: 'Origin coordinates are outside Colorado coverage; defaulted to Denver.',
    };
  }

  const lower = q.toLowerCase();
  const hubQuery = lower.replace(/,?\s*(?:co|colorado)\s*$/i, '').trim();
  const hubHit = CANONICAL_HUBS.find(
    (h) =>
      h.id === lower ||
      h.id === hubQuery ||
      h.short.toLowerCase() === lower ||
      h.short.toLowerCase() === hubQuery ||
      h.label.toLowerCase() === lower ||
      h.label.toLowerCase() === hubQuery,
  );
  if (hubHit) return { resolved: true, geohash: hubHit.geohash, fallback: false, note: null };

  if (isValidGeohash(q) && q.length >= 5 && q.length <= 7 && !/^\d{5}$/.test(q)) {
    const pt = decodeGeohash(q);
    if (pt && isWithinColorado(pt.lat, pt.lon)) {
      return { resolved: true, geohash: lower.slice(0, 6), fallback: false, note: null };
    }
  }

  return { resolved: false, geohash: null, fallback: false, note: null };
}

export function resolveOriginToGeohash(originRaw, placesBundle) {
  const fast = tryResolveOriginWithoutPlaces(originRaw);
  if (fast.resolved) {
    return { geohash: fast.geohash, fallback: fast.fallback, note: fast.note };
  }
  const q = String(originRaw).trim();
  const localHits = searchLocalPlaces(placesBundle, q, 1);
  if (localHits.length > 0) return { geohash: localHits[0].geohash, fallback: false, note: null };

  const clipped = q.length > 48 ? `${q.slice(0, 45)}...` : q;
  return {
    geohash: DEFAULT_HUB_GEOHASH,
    fallback: true,
    note: `Origin "${clipped}" is outside Colorado coverage or unrecognized; defaulted to Denver.`,
  };
}
