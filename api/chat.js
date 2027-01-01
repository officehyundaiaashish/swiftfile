// Strict server-side allowlist (override/extend via Vercel env var ALLOWED_ORIGINS, comma-separated)
const DEFAULT_ALLOWED_ORIGINS = [
  'https://swiftfile.vercel.app',
  'https://swiftfile-officehyundaiaashishs-projects.vercel.app'
];

const MAX_MESSAGES = 12;
const MAX_MSG_CHARS = 4000;
const MAX_SYSTEM_CHARS = 2000;
const MAX_TOTAL_CHARS = 16000;
const MAX_TOKENS = 2048;

// Lightweight per-IP burst limiter (per warm serverless instance; pair with Vercel Firewall rate limit)
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 20;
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

  // Handle preflight
  if (req.method === 'OPTIONS') {
    if (!isAllowedOrigin) {
      return res.status(403).end();
    }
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

  const GROQ_API_KEY = process.env.GROQ_API_KEY;
  const GROQ_MODEL = process.env.GROQ_MODEL;

  if (!GROQ_API_KEY) {
    return res.status(500).json({ error: 'Server misconfigured: API key not set.' });
  }

  if (!GROQ_MODEL) {
    return res.status(500).json({ error: 'Server misconfigured: GROQ_MODEL not set.' });
  }

  try {
    const { messages } = req.body || {};

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Invalid request: messages array required.' });
    }

    // Sanitize roles and cap lengths/total characters
    const sliced = messages.slice(-MAX_MESSAGES);
    const sanitized = [];
    let totalChars = 0;

    for (let i = 0; i < sliced.length; i++) {
      const m = sliced[i];
      if (!m || typeof m !== 'object' || typeof m.content !== 'string') continue;

      const role = m.role === 'user' || m.role === 'assistant' || (m.role === 'system' && i === 0)
        ? m.role
        : null;
      if (!role) continue;

      const maxLen = role === 'system' ? MAX_SYSTEM_CHARS : MAX_MSG_CHARS;
      const content = m.content.trim().slice(0, maxLen);
      if (!content) continue;

      if (totalChars + content.length > MAX_TOTAL_CHARS) break;
      totalChars += content.length;
      sanitized.push({ role, content });
    }

    if (sanitized.length === 0) {
      return res.status(400).json({ error: 'Invalid request: no valid messages provided.' });
    }

    const groqResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: sanitized,
        max_tokens: MAX_TOKENS
      })
    });

    if (!groqResponse.ok) {
      const errData = await groqResponse.json().catch(() => ({}));
      return res.status(groqResponse.status).json({
        error: errData.error?.message || `Groq API error: HTTP ${groqResponse.status}`
      });
    }

    const data = await groqResponse.json();
    return res.status(200).json(data);

  } catch (error) {
    console.error('Proxy error:', error);
    return res.status(500).json({ error: 'Internal server error.' });
  }
}
