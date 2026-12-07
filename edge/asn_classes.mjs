/**
 * drive.ski - Cloud / Hosting ASN & Organization Catalog
 *
 * Pure zero-dependency lookup table mapping public cloud, VPS, serverless, and
 * datacenter ASNs (ARIN / RIPE / APNIC allocations) to coarse `network_class`
 * buckets (`cloud_hosting` vs `residential_or_isp` vs `unknown`).
 *
 * Used in memory at the Cloudflare Edge to:
 *   1. Flag stealth cloud-hosted headless browsers on `/_p` without storing raw
 *      IPs or human ASNs.
 *   2. Separate datacenter indexers/scrapers from residential agent callers on
 *      non-human endpoints (`/mcp`, `/api/*`, `/.well-known/*`, `/llms.txt`).
 */

// Publicly allocated hyperscaler, VPS, serverless, and scraper-hosting ASNs.
// Provenance: IANA / ARIN / RIPE / APNIC BGP registry assignments.
export const CLOUD_HOSTING_ASNS = new Set([
  // Amazon AWS
  16509, 14618, 8987, 38895,
  // Google Cloud / Google LLC datacenter ranges
  15169, 396982, 19527, 36040,
  // Microsoft Azure
  8075, 8068, 8069, 12076,
  // Meta / Facebook
  32934, 63293,
  // Oracle Cloud
  31898,
  // Hetzner Online GmbH
  24940, 213230, 212317,
  // OVH SAS
  16276,
  // DigitalOcean
  14061,
  // Akamai / Linode
  63949, 20940, 16625,
  // Vultr / Choopa / Constant
  20473,
  // Cloudflare
  13335, 209242,
  // Fastly
  54113,
  // Alibaba Cloud
  45102, 37963, 24429,
  // Tencent Cloud
  132203, 45090,
  // Huawei Cloud
  136907,
  // Scaleway / Online SAS
  12876,
  // Contabo
  51167, 40021,
  // LeaseWeb
  60781, 28753, 16265,
  // Fly.io
  40509,
  // M247 / Datacamp / Hostinger / Ionos / GoDaddy / Rackspace / IBM SoftLayer
  9009, 212238, 47583, 8560, 26496, 19994, 36351, 36352,
  // UpCloud / Kamatera / BuyVM / Servers.com / Zenlayer / CoreWeave / Anthropic / OpenAI proxies
  202053, 36007, 53667, 204601, 21859, 398101,
]);

// Fallback organization name patterns for cloud / VPS / proxy ASNs not listed above.
export const CLOUD_ORG_PATTERNS = [
  /\bamazon\b|\baws\b/i,
  /\bgoogle\s*(cloud|llc)\b/i,
  /\bmicrosoft\b|\bazure\b/i,
  /\bhetzner\b/i,
  /\bovh\b/i,
  /\bdigitalocean\b/i,
  /\blinode\b|\bakamai\b/i,
  /\bvultr\b|\bchoopa\b|\bconstant\s+company\b/i,
  /\bcloudflare\b|\bfastly\b/i,
  /\boracle\b/i,
  /\balibaba\b|\btencent\b|\bhuawei\s+cloud\b/i,
  /\bscaleway\b|\bcontabo\b|\bleaseweb\b|\bupcloud\b|\bfly\.io\b|\brender\b|\brailway\b|\bvercel\b|\bnetlify\b/i,
  /\bdatacamp\b|\bm247\b|\bhostinger\b|\bionos\b|\brackspace\b|\bsoftlayer\b|\bibm\s+cloud\b|\bzenlayer\b|\bcoreweave\b/i,
  /\bmeta\s+platforms\b|\bfacebook\b|\banthropic\b|\bopenai\b|\bperplexity\b/i,
  /\bhosting\b|\bcloud\s+services?\b|\bdata\s*center\b|\bcolocation\b|\bserver\s+hosting\b|\bvps\b/i,
];

/**
 * Classify a Cloudflare request's ASN + AS organization into a coarse network bucket.
 * Returns 'cloud_hosting' | 'residential_or_isp' | 'unknown'.
 */
export function classifyNetworkClass(asn, asOrg = '') {
  const numAsn = Number(asn);
  const hasAsn = Number.isInteger(numAsn) && numAsn > 0;
  const org = String(asOrg || '').trim();

  if (hasAsn && CLOUD_HOSTING_ASNS.has(numAsn)) {
    return 'cloud_hosting';
  }
  if (org) {
    for (const re of CLOUD_ORG_PATTERNS) {
      if (re.test(org)) return 'cloud_hosting';
    }
  }
  if (hasAsn || org) {
    return 'residential_or_isp';
  }
  return 'unknown';
}
