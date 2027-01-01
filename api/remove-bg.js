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

    const imgBuffer = Buffer.from(cleaned, 'base64');
    const formData = new FormData();
    formData.append('image_file', new Blob([imgBuffer], { type: 'image/jpeg' }), 'upload.jpg');
    formData.append('get_file', '1');

    const upstream = await fetch('https://api.removal.ai/3.0/remove', {
      method: 'POST',
      headers: {
        'Rm-Token': REMOVE_BG_API_KEY
      },
      body: formData
    });

    const contentType = upstream.headers.get('content-type') || '';

    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => '');
      let msg = `removal.ai error: HTTP ${upstream.status}`;
      try {
        const errJson = JSON.parse(errText);
        msg = errJson?.message || errJson?.error || msg;
      } catch {
        if (errText) msg = errText.slice(0, 140);
      }
      return res.status(upstream.status).json({ error: msg });
    }

    if (contentType.includes('application/json')) {
      const json = await upstream.json();
      const outUrl = json?.url || json?.low_resolution;
      if (outUrl) {
        const imgRes = await fetch(outUrl);
        if (!imgRes.ok) {
          return res.status(502).json({ error: 'Failed to fetch processed image.' });
        }
        const outBuf = Buffer.from(await imgRes.arrayBuffer());
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).send(outBuf);
      }
      return res.status(502).json({ error: json?.message || 'Unexpected response from removal.ai.' });
    }

    const arrayBuffer = await upstream.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    res.setHeader('Content-Type', contentType.startsWith('image/') ? contentType : 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(buffer);
  } catch (error) {
    console.error('remove-bg proxy error:', error);
    return res.status(500).json({ error: 'Internal server error.' });
  }
}
