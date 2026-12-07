/**
 * drive.ski - Edge Agent Diffusion Classifier, Web Bot Auth Parser,
 * Domain-Separated HMAC Actor Hasher & Bounded Props Packer
 *
 * Pure zero-dependency edge helpers shared by `edge/telemetry.mjs` and tests.
 */

import { classifyNetworkClass } from './asn_classes.mjs';

export const MAX_PROPS_BYTES = 2048;

export const AGENT_ROLES = Object.freeze([
  'registry_mirror',
  'security_probe',
  'ai_training',
  'ai_search_index',
  'ai_user_fetch',
  'mcp_connector',
  'social_unfurler',
  'search_bot',
  'script_client',
  'browser_direct',
  'unknown',
]);

// Ordered from highest specificity (exact sub-bot / role) to generic fallback.
// Each tuple: [family, subfamily, role, regex]
const AGENT_IDENTITY_RULES = [
  ['verifymcp', 'verifymcp_probe', 'security_probe', /verifymcp/i],
  ['sealkeeper', 'sealkeeper_check', 'security_probe', /sealkeeper/i],
  ['glimind', 'glimind_liveness', 'registry_mirror', /glimind|sentineloracle|liveness-only/i],
  ['glama', 'glama_scanner', 'registry_mirror', /\bglama\b/i],
  ['smithery', 'smithery_scanner', 'registry_mirror', /\bsmithery\b/i],
  ['pulsemcp', 'pulsemcp_scanner', 'registry_mirror', /\bpulsemcp\b|runpulse/i],

  // Anthropic / Claude split
  ['claude', 'claude_user', 'ai_user_fetch', /claude-user/i],
  ['claude', 'claude_searchbot', 'ai_search_index', /claude-searchbot/i],
  ['claude', 'claudebot', 'ai_training', /claudebot|claude-web|anthropic-ai/i],
  ['claude', 'claude_mcp', 'mcp_connector', /claude|anthropic/i],

  // OpenAI / ChatGPT split
  ['chatgpt', 'chatgpt_user', 'ai_user_fetch', /chatgpt-user|chatgpt-agent|oai-operator|operator\b/i],
  ['chatgpt', 'oai_searchbot', 'ai_search_index', /oai-searchbot/i],
  ['chatgpt', 'gptbot', 'ai_training', /gptbot/i],
  ['chatgpt', 'openai_mcp', 'mcp_connector', /\bopenai\b|chatgpt/i],

  // Perplexity split
  ['perplexity', 'perplexity_user', 'ai_user_fetch', /perplexity-user/i],
  ['perplexity', 'perplexitybot', 'ai_search_index', /perplexity/i],

  // Meta split
  ['meta_ai', 'meta_externalfetcher', 'ai_user_fetch', /meta-externalfetcher/i],
  ['meta_ai', 'meta_externalagent', 'ai_training', /meta-external|facebookbot/i],

  // Google AI & Vertex split
  ['gemini', 'google_cloudvertex', 'ai_search_index', /google-cloudvertexbot|gemini-deep-research/i],
  ['gemini', 'google_extended', 'ai_training', /google-extended/i],
  ['gemini', 'googleother', 'ai_search_index', /googleother|\bgemini\b/i],

  // Other AI providers
  ['apple_ai', 'applebot_extended', 'ai_training', /applebot-extended/i],
  ['mistral', 'mistral_user', 'ai_user_fetch', /mistralai-user|mistral/i],
  ['duck_ai', 'duckassistbot', 'ai_search_index', /duckassistbot/i],
  ['you_ai', 'youbot', 'ai_search_index', /\byoubot\b/i],
  ['ai_other', 'bytespider', 'ai_training', /bytespider|ccbot|amazonbot|diffbot|timpibot|omgili|petalbot/i],

  // IDE / Agentic MCP connectors
  ['cursor', 'cursor', 'mcp_connector', /\bcursor\b/i],
  ['copilot', 'copilot', 'mcp_connector', /copilot|githubcopilot/i],
  ['windsurf', 'windsurf', 'mcp_connector', /\bwindsurf\b|codeium/i],
  ['cline', 'cline', 'mcp_connector', /\bcline\b|roo-?code/i],
  ['mcp_client', 'mcp_client', 'mcp_connector', /driveskimcp|mcp-inspector|fastmcp|\bmcp\b|modelcontextprotocol/i],

  // Dark-social link preview unfurlers
  ['social_unfurler', 'imessage_preview', 'social_unfurler', /imessagelinkpreview|applewebkit.*facebot/i],
  ['social_unfurler', 'whatsapp', 'social_unfurler', /whatsapp/i],
  ['social_unfurler', 'slackbot', 'social_unfurler', /slackbot/i],
  ['social_unfurler', 'discordbot', 'social_unfurler', /discordbot/i],
  ['social_unfurler', 'redditbot', 'social_unfurler', /redditbot/i],
  ['social_unfurler', 'twitterbot', 'social_unfurler', /twitterbot/i],
  ['social_unfurler', 'linkedinbot', 'social_unfurler', /linkedinbot/i],
  ['social_unfurler', 'telegrambot', 'social_unfurler', /telegrambot/i],
  ['social_unfurler', 'bluesky', 'social_unfurler', /bluesky|bsky/i],
  ['social_unfurler', 'facebook_unfurl', 'social_unfurler', /facebookexternalhit/i],

  // Traditional search bots
  ['search_bot', 'googlebot', 'search_bot', /googlebot/i],
  ['search_bot', 'bingbot', 'search_bot', /bingbot|msnbot/i],
  ['search_bot', 'duckduckbot', 'search_bot', /duckduckbot/i],
  ['search_bot', 'applebot', 'search_bot', /applebot/i],
  ['search_bot', 'search_other', 'search_bot', /yandexbot|baiduspider|ahrefsbot|semrushbot/i],

  // Script / HTTP libraries
  ['curl', 'curl', 'script_client', /\bcurl\//i],
  ['python', 'python_http', 'script_client', /python-requests|python-urllib|httpx|aiohttp|urllib/i],
  ['node_js', 'node_http', 'script_client', /\bnode\b|undici|axios|node-fetch/i],
  ['go_http', 'go_http', 'script_client', /go-http-client/i],
  ['rust_http', 'rust_http', 'script_client', /reqwest\//i],

  // Generic bots/crawlers
  ['bot_other', 'bot_other', 'registry_mirror', /bot|crawl|spider|slurp|scraper|headless|lighthouse|playwright|puppeteer|wget\//i],
];

export const AGENT_PROP_DROP_ORDER = [
  'ua_product',
  'signature_agent',
  'as_org',
  'referer_host',
  'mcp_client_version',
  'mcp_protocol_version',
  'cf_colo',
  'accept_kind',
  'duration_ms',
  'http_method',
];

const TEXT_ENCODER = new TextEncoder();

export function clipStr(val, maxLen = 64) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  return s.length <= maxLen ? s : s.substring(0, maxLen);
}

export function extractEdgeNetworkMeta(request) {
  const cf = request?.cf || {};
  const rawAsn = Number(cf.asn);
  const asn = Number.isInteger(rawAsn) && rawAsn > 0 ? rawAsn : null;
  const asOrg = clipStr(cf.asOrganization, 64);
  const cfColo = clipStr(cf.colo, 8);
  return {
    asn,
    as_org: asOrg,
    cf_colo: cfColo,
    network_class: classifyNetworkClass(asn, asOrg || ''),
  };
}

export function extractSafeRefererHost(request) {
  const raw = String(request?.headers?.get('Referer') || request?.headers?.get('Origin') || '').trim();
  if (!raw) return null;
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
    if (!host || host === 'drive.ski') return null;
    return clipStr(host, 96);
  } catch {
    return null;
  }
}

export function classifyAcceptKind(request) {
  const accept = String(request?.headers?.get('Accept') || '').toLowerCase();
  if (!accept) return 'other';
  if (accept.includes('text/markdown') || accept.includes('text/x-markdown')) return 'markdown';
  if (accept.includes('text/event-stream')) return 'event_stream';
  if (accept.includes('application/json')) return 'json';
  if (accept.includes('text/html')) return 'html';
  return 'other';
}

export function extractWebBotAuth(request) {
  const rawAgent = String(request?.headers?.get('Signature-Agent') || '').trim().replace(/^"|"$/g, '');
  const hasSig = Boolean(
    request?.headers?.get('Signature') && request?.headers?.get('Signature-Input'),
  );
  let cleanAgent = null;
  if (rawAgent) {
    try {
      const u = new URL(rawAgent);
      cleanAgent = clipStr(`${u.hostname}${u.pathname}`.replace(/\/+$/, ''), 96);
    } catch {
      cleanAgent = clipStr(rawAgent.replace(/\s+/g, ' '), 96);
    }
  }
  return {
    signature_agent: cleanAgent,
    has_web_bot_auth: Boolean(hasSig || cleanAgent),
  };
}

export function sanitizeNonHumanUa(rawUa = '') {
  const s = String(rawUa || '').trim();
  if (!s) return null;
  const scrubbed = s
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(/(bearer|token|key|secret|auth)[=:\s]+[a-z0-9._~+/=-]{8,}/gi, '$1=[redacted]')
    .replace(/\?[^\s)]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clipStr(scrubbed, 96);
}

/**
 * Derive coarse network prefix in memory (IPv4 /24 or IPv6 /48).
 * Raw client IP is NEVER persisted or returned in telemetry rows.
 */
export function extractIpPrefix(rawIp = '') {
  const ip = String(rawIp || '').trim();
  if (!ip) return null;
  // IPv4-mapped IPv6 (e.g., ::ffff:198.51.100.77) -> treat as IPv4 /24
  const v4Mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  const v4Candidate = v4Mapped ? v4Mapped[1] : ip;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4Candidate)) {
    const octets = v4Candidate.split('.');
    if (octets.every((o) => Number(o) >= 0 && Number(o) <= 255)) {
      return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
    }
    return null;
  }
  if (ip.includes(':')) {
    const clean = ip.split('%', 1)[0].toLowerCase();
    const parts = clean.split('::');
    if (parts.length > 2) return null;
    const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
    const right = parts.length === 2 && parts[1] ? parts[1].split(':').filter(Boolean) : [];
    const missing = parts.length === 2 ? 8 - (left.length + right.length) : 0;
    if (missing < 0) return null;
    const full = [...left, ...Array(missing).fill('0'), ...right];
    if (full.length !== 8) return null;
    const norm = (g) => (g.replace(/^0+/, '') || '0');
    return `${norm(full[0])}:${norm(full[1])}:${norm(full[2])}::/48`;
  }
  return null;
}

/**
 * Compute a non-reversible, domain-separated HMAC-SHA256 agent actor hash.
 * - Prefers dedicated `env.ANALYTICS_SALT` (`source='salt'`).
 * - Falls back to HKDF-SHA256 derived key from `env.INTERNAL_SECRET` with
 *   `info='drive-ski/actor_hash/v1'` (`source='hkdf'`).
 * - If neither secret is present, returns `actor_hash: null` (`source='none'`)
 *   and NEVER hashes unkeyed.
 * Note: rotating ANALYTICS_SALT or INTERNAL_SECRET resets actor retention cohorts.
 */
export async function computeActorHash(request, env = {}, clientToken = '') {
  const salt = String(env?.ANALYTICS_SALT || '').trim();
  const internalSecret = String(env?.INTERNAL_SECRET || '').trim();
  const keySource = salt ? 'salt' : internalSecret ? 'hkdf' : 'none';
  if (keySource === 'none' || !globalThis.crypto?.subtle) {
    return { actor_hash: null, actor_hash_key_source: 'none' };
  }

  const rawIp = request?.headers?.get('CF-Connecting-IP') || '';
  const ipPrefix = extractIpPrefix(rawIp);
  const asn = Number(request?.cf?.asn);
  const hasAsn = Number.isInteger(asn) && asn > 0;
  if (!ipPrefix && !hasAsn) {
    return { actor_hash: null, actor_hash_key_source: keySource };
  }

  const normalizedClient = clipStr(String(clientToken || 'unknown').toLowerCase(), 64) || 'unknown';
  const material = `${ipPrefix || 'noip'}|${hasAsn ? asn : 0}|${normalizedClient}`;

  try {
    let hmacKey;
    if (keySource === 'salt') {
      hmacKey = await globalThis.crypto.subtle.importKey(
        'raw',
        TEXT_ENCODER.encode(salt),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    } else {
      const baseKey = await globalThis.crypto.subtle.importKey(
        'raw',
        TEXT_ENCODER.encode(internalSecret),
        { name: 'HKDF' },
        false,
        ['deriveKey'],
      );
      hmacKey = await globalThis.crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: TEXT_ENCODER.encode('drive-ski-analytics-salt-v1'),
          info: TEXT_ENCODER.encode('drive-ski/actor_hash/v1'),
        },
        baseKey,
        { name: 'HMAC', hash: 'SHA-256', length: 256 },
        false,
        ['sign'],
      );
    }
    const sig = await globalThis.crypto.subtle.sign('HMAC', hmacKey, TEXT_ENCODER.encode(material));
    const bytes = new Uint8Array(sig);
    let hex = '';
    for (let i = 0; i < 8 && i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return { actor_hash: `ag_${hex}`, actor_hash_key_source: keySource };
  } catch {
    return { actor_hash: null, actor_hash_key_source: keySource };
  }
}

export function packProps(props, optionalDropOrder = AGENT_PROP_DROP_ORDER, maxBytes = MAX_PROPS_BYTES) {
  const initial = JSON.stringify(props || {});
  if (TEXT_ENCODER.encode(initial).byteLength <= maxBytes) {
    return { json: initial, truncated: false };
  }

  const working = { ...(props || {}), props_truncated: 1 };
  for (const [k, v] of Object.entries(working)) {
    if (typeof v === 'string' && v.length > 48) {
      working[k] = clipStr(v, 48);
    }
  }
  let encoded = JSON.stringify(working);
  if (TEXT_ENCODER.encode(encoded).byteLength <= maxBytes) {
    return { json: encoded, truncated: true };
  }

  for (const key of optionalDropOrder) {
    if (key in working) {
      delete working[key];
      encoded = JSON.stringify(working);
      if (TEXT_ENCODER.encode(encoded).byteLength <= maxBytes) {
        return { json: encoded, truncated: true };
      }
    }
  }

  const keep = new Set(['page_path', 'used_date_mt', 'used_dow_mt', 'used_hour_mt', 'agent_role', 'props_truncated']);
  for (const key of Object.keys(working).sort()) {
    if (keep.has(key)) continue;
    delete working[key];
    encoded = JSON.stringify(working);
    if (TEXT_ENCODER.encode(encoded).byteLength <= maxBytes) {
      return { json: encoded, truncated: true };
    }
  }
  return { json: JSON.stringify({ props_truncated: 1 }), truncated: true };
}

export function classifyAgentIdentity(
  userAgent = '',
  mcpClientName = '',
  toolName = '',
  pathname = '',
  signatureAgent = '',
) {
  const tool = String(toolName || '');
  const path = String(pathname || '');
  if (/^__verifymcp_/i.test(tool) || /verifymcp/i.test(`${mcpClientName} ${userAgent}`)) {
    return { agent_family: 'verifymcp', agent_subfamily: 'verifymcp_probe', agent_role: 'security_probe' };
  }
  if (path === '/.well-known/glama.json') {
    return { agent_family: 'glama', agent_subfamily: 'glama_scanner', agent_role: 'registry_mirror' };
  }

  const combined = `${mcpClientName || ''} ${signatureAgent || ''} ${userAgent || ''}`.trim();
  if (combined) {
    for (const [family, subfamily, role, re] of AGENT_IDENTITY_RULES) {
      if (re.test(combined)) {
        return { agent_family: family, agent_subfamily: subfamily, agent_role: role };
      }
    }
    if (/mozilla\/5\.0/i.test(combined)) {
      return { agent_family: 'browser_direct', agent_subfamily: 'browser_direct', agent_role: 'browser_direct' };
    }
  }

  if (
    path === '/.well-known/mcp-registry-auth' ||
    path.startsWith('/.well-known/oauth-protected-resource') ||
    path === '/.well-known/agent-card.json'
  ) {
    return { agent_family: 'unknown', agent_subfamily: 'well_known_scanner', agent_role: 'registry_mirror' };
  }
  return { agent_family: 'unknown', agent_subfamily: 'unknown', agent_role: 'unknown' };
}

export function classifyAgentFamily(userAgent = '', mcpClientName = '') {
  return classifyAgentIdentity(userAgent, mcpClientName).agent_family;
}
