// Strict server-side allowlist (override/extend via Vercel env var ALLOWED_ORIGINS, comma-separated)
const DEFAULT_ALLOWED_ORIGINS = [
  'https://swiftfile.vercel.app',
  'https://swiftfile-officehyundaiaashishs-projects.vercel.app'
];

const MAX_BASE64_BYTES = 6 * 1024 * 1024; // 6 MB decoded limit
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 10;
const ipHits = new Map();

function getAllowedOrigins() {
  const extra = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
}

function getRequestOrigin(req) {
  const origin = req.headers.origin;
  if (origin) return origin.replace(/\/$/, '');
  const referer = req.headers.referer;
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return '';
    }
  }
  return '';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = ipHits.get(ip);
  if (!entry || now > entry.resetAt) {
    if (ipHits.size > 500) {
      for (const [k, v] of ipHits) {
        if (now > v.resetAt) ipHits.delete(k);
      }
    }
    ipHits.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX) return false;
  entry.count += 1;
  return true;
}

export default async function handler(req, res) {
  const allowedOrigins = getAllowedOrigins();
  const reqOrigin = getRequestOrigin(req);
  const isAllowedOrigin = Boolean(reqOrigin && allowedOrigins.has(reqOrigin));

  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (isAllowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
  }

  if (req.method === 'OPTIONS') {
    if (!isAllowedOrigin) return res.status(403).end();
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!isAllowedOrigin) {
    return res.status(403).json({ error: 'Forbidden origin.' });
  }

  const clientIp =
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';

  if (!checkRateLimit(clientIp)) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
  }

  const REMOVE_BG_API_KEY = process.env.REMOVE_BG_API_KEY;
  if (!REMOVE_BG_API_KEY) {
    return res.status(500).json({ error: 'Server misconfigured: REMOVE_BG_API_KEY not set.' });
  }

  try {
    const { image_base64 } = req.body || {};
    if (!image_base64 || typeof image_base64 !== 'string') {
      return res.status(400).json({ error: 'Invalid request: image_base64 string required.' });
    }

    // Strip optional data URL prefix
    const cleaned = image_base64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
    if (!cleaned || estimatedBytes > MAX_BASE64_BYTES) {
      return res.status(413).json({ error: 'Image is too large (max 6 MB).' });
    }

    const upstream = await fetch('https://api.remove.bg/v1.0/removebg', {
      method: 'POST',
      headers: {
        'X-Api-Key': REMOVE_BG_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        image_file_b64: cleaned,
        size: 'auto'
      })
    });

    if (!upstream.ok) {
      const errData = await upstream.json().catch(() => ({}));
      const msg = errData?.errors?.[0]?.title || `remove.bg API error: HTTP ${upstream.status}`;
      return res.status(upstream.status).json({ error: msg });
    }

    const arrayBuffer = await upstream.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(buffer);
  } catch (error) {
    console.error('remove-bg proxy error:', error);
    return res.status(500).json({ error: 'Internal server error.' });
  }
}
