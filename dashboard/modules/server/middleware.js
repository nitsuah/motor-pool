// CORS, host-guard options, rate limiting, raw webhook body and request logging.
// server.js mounts these; the order there matters.
import rateLimit from 'express-rate-limit';
import { logStructured } from '../logger.js';
import { parseUrlListEnv } from './config.js';

const DEFAULT_CORS_ORIGINS = [
  'http://localhost:3000', 'http://127.0.0.1:3000',
  'http://localhost:5173', 'http://127.0.0.1:5173',
];
// Exact-origin allowlist: CORS_ALLOWED_ORIGINS when set (an empty value allows none),
// else the local dev origins. Never a wildcard.
export function corsAllowedOrigins() {
  const raw = process.env.CORS_ALLOWED_ORIGINS;
  return parseUrlListEnv(raw, raw === undefined ? DEFAULT_CORS_ORIGINS : []);
}
function isAllowedCorsOrigin(origin) {
  return corsAllowedOrigins().includes(origin);
}

// CORS middleware - reads allowed origins dynamically at request time
export const corsOptions = {
  origin: (origin, callback) => {
    // Requests without Origin are not subject to CORS.
    if (!origin) return callback(null, true);

    if (isAllowedCorsOrigin(origin)) return callback(null, true);

    // Withhold CORS headers for disallowed origins; CORS is browser policy, not auth.
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  credentials: false,
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
};

// Only known Host names are served (loopback, compose service, CORS/ALLOWED_HOSTS entries).
export const hostGuardOptions = {
  getCorsOrigins: () => corsAllowedOrigins(),
  getAllowedHosts: () => String(process.env.ALLOWED_HOSTS || '').split(',').map(h => h.trim()).filter(Boolean),
};

// Rate limiting middleware to prevent DoS
// Localhost is exempt: this is a single-user local dashboard, and legitimate
// local tooling (tests, dev clients) makes many requests in quick succession.
const LOCALHOST = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);
function isLocalhost(ip) {
  if (!ip) return true;
  // Normalize IPv4-mapped IPv6 addresses (::ffff:127.0.0.1 -> 127.0.0.1)
  const normalized = ip.replace(/^::ffff:/, '');
  return LOCALHOST.has(normalized);
}
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit each remote IP to 100 requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
  skip: (req) => isLocalhost(req.ip || req.socket.remoteAddress || ''),
});

// Capture raw body on the webhook trigger path before JSON parsing (needed for HMAC verification)
// Sets req._rawBodyBuffer for HMAC verification; sets req._body = true so express.json() skips it.
export const captureWebhookRawBody = (req, _res, next) => {
  if (req.method !== 'POST') return next();
  const chunks = [];
  let size = 0;
  const MAX_WEBHOOK_BODY = 1024 * 256; // 256 KB
  req.on('data', c => {
    size += c.length;
    if (size > MAX_WEBHOOK_BODY) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    req._rawBodyBuffer = Buffer.concat(chunks);
    try { req.body = JSON.parse(req._rawBodyBuffer.toString()); } catch { req.body = {}; }
    req._body = true;
    next();
  });
};

export const logApiRequest = (req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    logStructured('info', 'api_request', {
      method: req.method, path: req.originalUrl, statusCode: res.statusCode,
      durationMs: Date.now() - start,
      sessionId: req.params?.id || req.body?.sessionId || req.body?.session_id || null,
    });
  });
  next();
};
