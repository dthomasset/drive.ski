/**
 * drive.ski - Self-Hosted Local-First Colorado Autocomplete Engine
 *
 * Searches the bundled US Census + OSM Colorado ZIPs, cities, towns, and
 * neighborhoods (/api/v1/places.json) 100% locally inside the browser with
 * ZERO external network requests. Handles ZIP codes, neighborhoods, cities,
 * and pasted street addresses containing a Colorado ZIP or city name.
 */

import { encodeGeohash, parseLatLonString } from './geohash.js';

function norm(str) {
  return String(str ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractZip(raw) {
  const m = String(raw || '').match(/\b(80\d{3}|81\d{3})\b/);
  return m ? m[1] : null;
}

/**
 * Rank local Colorado places/ZIPs against user query.
 * Each tuple in placesBundle.p is [label, sublabel, geohash6].
 */
export function searchLocalPlaces(placesBundle, rawQuery, limit = 6) {
  const qRaw = String(rawQuery || '').trim();
  if (qRaw.length < 2) return [];

  const direct = parseLatLonString(qRaw);
  if (direct) {
    return [{
      label: 'Use coordinates',
      sub: `${direct.lat.toFixed(3)}, ${direct.lon.toFixed(3)}`,
      geohash: encodeGeohash(direct.lat, direct.lon, 6),
      score: 1000,
    }];
  }

  const rows = placesBundle?.p;
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const qNorm = norm(qRaw);
  const embeddedZip = extractZip(qRaw);
  const qTokens = qNorm.split(' ').filter((t) => t.length >= 2);
  // If user pasted a comma-separated address like "7500 Grandview Ave, Arvada, CO"
  const commaParts = qRaw.split(',').map((p) => norm(p)).filter((p) => p.length >= 3 && p !== 'co' && p !== 'colorado');

  const scored = [];
  for (let i = 0; i < rows.length; i += 1) {
    const [label, sub, gh] = rows[i];
    const lNorm = norm(label);
    const sNorm = norm(sub);
    let score = 0;

    if (embeddedZip && lNorm === embeddedZip) {
      score = 220;
    } else if (lNorm === qNorm) {
      score = 200;
    } else if (lNorm.startsWith(qNorm)) {
      score = 150 - Math.min(30, lNorm.length - qNorm.length);
    } else if (`${lNorm} ${sNorm}`.startsWith(qNorm)) {
      score = 125;
    } else if (lNorm.split(' ').some((w) => w.startsWith(qNorm))) {
      score = 110;
    } else if (commaParts.some((part) => lNorm === part || (part.length >= 4 && lNorm.startsWith(part)))) {
      score = 105;
    } else if (qNorm.length >= 3 && lNorm.includes(qNorm)) {
      score = 85;
    } else if (qNorm.length >= 3 && sNorm.startsWith(qNorm)) {
      score = 70;
    } else if (qTokens.length >= 2 && qTokens.every((t) => lNorm.includes(t) || sNorm.includes(t))) {
      score = 65;
    }

    if (score > 0) {
      // Gently prefer incorporated cities/towns on tie-breaks
      if (sub === 'City' || sub === 'Town') score += 6;
      scored.push({ label, sub, geohash: gh, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const out = [];
  const seen = new Set();
  for (const item of scored) {
    const key = `${item.label.toLowerCase()}|${item.geohash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export function looksLikeStreetQuery(rawQuery) {
  const q = String(rawQuery || '').trim();
  return q.length >= 5 && /\d+\s+[a-z]{2,}/i.test(q);
}
