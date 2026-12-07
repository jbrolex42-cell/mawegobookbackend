'use strict';

const path = require('path');

require('dotenv').config({
  path: path.join(__dirname, '..', '.env')
});

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const fs = require('fs');

const { connectMongo } = require('./config/mongo');
const { Setting } = require('./models');

const app = express();

/* =====================================================
   CONFIGURATION
===================================================== */

const PORT = Number(process.env.PORT) || 3000;

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PRODUCTION = NODE_ENV === 'production';

const ROOT_PATH = path.join(__dirname, '..');
const FRONTEND_PATH = path.join(ROOT_PATH, 'frontend');
const UPLOADS_PATH = path.join(__dirname, 'uploads');

const SHUTDOWN_TIMEOUT = 15000;

const SLOW_REQUEST_MS =
  Number(process.env.SLOW_REQUEST_MS) || 2000;

const JSON_BODY_LIMIT =
  process.env.JSON_BODY_LIMIT || '250kb';

const ADMIN_JSON_BODY_LIMIT =
  process.env.ADMIN_JSON_BODY_LIMIT || '10mb';

const URLENCODED_BODY_LIMIT =
  process.env.URLENCODED_BODY_LIMIT || '250kb';

const SETTINGS_CACHE_TTL_MS =
  Number(process.env.SETTINGS_CACHE_TTL_MS) || 60000;

const TRUST_PROXY_HOPS =
  process.env.TRUST_PROXY_HOPS !== undefined
    ? Number(process.env.TRUST_PROXY_HOPS)
    : (IS_PRODUCTION || process.env.RENDER === 'true' ? 1 : 0);

/* =====================================================
   ENVIRONMENT HELPERS
===================================================== */

function parseList(value) {
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function normalizeOrigin(value) {
  try {
    const url = new URL(value.trim());

    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('Invalid protocol');
    }

    if (url.username || url.password) {
      throw new Error('Credentials are not allowed');
    }

    return url.origin;
  } catch {
    throw new Error(`Invalid CORS_ORIGIN value: "${value}"`);
  }
}

const ALLOWED_ORIGINS = parseList(process.env.CORS_ORIGIN)
  .map(normalizeOrigin);

function log(level, message, meta = {}) {
  const entry = {
    time: new Date().toISOString(),
    level,
    message,
    ...meta
  };

  const writer =
    level === 'error' ? console.error :
    level === 'warn' ? console.warn :
    console.log;

  if (IS_PRODUCTION) {
    writer(JSON.stringify(entry));
  } else {
    const {
      time,
      level: logLevel,
      message: logMessage,
      ...extra
    } = entry;

    writer(
      `[${logLevel.toUpperCase()}] ${logMessage}`,
      Object.keys(extra).length ? extra : ''
    );
  }
}

/* =====================================================
   VALIDATE ENVIRONMENT
===================================================== */

function validateEnvironment() {
  const requiredVariables = [
    'MONGODB_URI',
    'JWT_SECRET'
  ];

  for (const variable of requiredVariables) {
    if (!process.env[variable]) {
      throw new Error(
        `${variable} environment variable is required.`
      );
    }
  }

  if (IS_PRODUCTION) {
    if (
      process.env.JWT_SECRET.length < 32 ||
      process.env.JWT_SECRET.includes('change-this')
    ) {
      throw new Error(
        'Production JWT_SECRET must contain at least 32 characters.'
      );
    }

    if (
      !process.env.ADMIN_PASSWORD ||
      process.env.ADMIN_PASSWORD === 'MawegoAdmin2024!'
    ) {
      log('warn', 'Configure a strong administrator password.');
    }

    if (!ALLOWED_ORIGINS.length) {
      log(
        'warn',
        'CORS_ORIGIN is not configured. Same-origin requests only.'
      );
    }
  }

  if (
    !Number.isInteger(TRUST_PROXY_HOPS) ||
    TRUST_PROXY_HOPS < 0 ||
    TRUST_PROXY_HOPS > 10
  ) {
    throw new Error('Invalid TRUST_PROXY_HOPS configuration.');
  }

  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error('Invalid server PORT configuration.');
  }
}

/* =====================================================
   EXPRESS SETTINGS
===================================================== */

app.disable('x-powered-by');

app.set(
  'trust proxy',
  TRUST_PROXY_HOPS > 0 ? TRUST_PROXY_HOPS : false
);

/* =====================================================
   RESPONSE COMPRESSION
===================================================== */

try {
  const compression = require('compression');

  app.use(compression({
    level: 6,
    threshold: 1024,
    memLevel: 8
  }));

} catch (error) {
  log('warn', 'Compression unavailable', {
    message: error.message
  });
}

/* =====================================================
   REQUEST IDENTIFICATION
===================================================== */

app.use((req, res, next) => {
  const incoming = req.get('X-Request-Id');

  req.id =
    incoming && /^[\w-]{8,64}$/.test(incoming)
      ? incoming
      : crypto.randomUUID();

  res.setHeader('X-Request-Id', req.id);

  next();
});

/* =====================================================
   PERFORMANCE LOGGING
===================================================== */

app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const durationMs =
      Number(process.hrtime.bigint() - startedAt) / 1e6;

    const isApi = req.originalUrl.startsWith('/api');

    // Ignore successful fast requests.
    if (
      req.originalUrl.startsWith('/api/health') ||
      (
        res.statusCode < 400 &&
        (!isApi || durationMs < SLOW_REQUEST_MS)
      )
    ) {
      return;
    }

    const level =
      res.statusCode >= 500 ? 'error' :
      res.statusCode >= 400 || durationMs >= SLOW_REQUEST_MS
        ? 'warn'
        : 'info';

    log(level, 'request', {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl.split('?')[0],
      status: res.statusCode,
      durationMs: Math.round(durationMs),
      slow: durationMs >= SLOW_REQUEST_MS || undefined,
      ip: req.ip
    });
  });

  next();
});

/* =====================================================
   SECURITY HEADERS
===================================================== */

function buildContentSecurityPolicy() {
  const directives = {
    'default-src': ["'self'"],

    'script-src': [
      "'self'",
      "'unsafe-inline'",
      'https://unpkg.com',
      ...parseList(process.env.CSP_SCRIPT_SRC)
    ],

    'style-src': [
      "'self'",
      "'unsafe-inline'",
      'https://fonts.googleapis.com',
      ...parseList(process.env.CSP_STYLE_SRC)
    ],

    'font-src': [
      "'self'",
      'data:',
      'https://fonts.gstatic.com'
    ],

    'img-src': [
      "'self'",
      'data:',
      'blob:',
      'https:'
    ],

    'connect-src': [
      "'self'",
      'https://mawegobookbackend.onrender.com',
      ...parseList(process.env.CSP_CONNECT_SRC)
    ],

    'frame-src': [
      "'self'",
      ...parseList(process.env.CSP_FRAME_SRC)
    ],

    'form-action': [
      "'self'",
      ...parseList(process.env.CSP_FORM_ACTION)
    ],

    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'frame-ancestors': ["'self'"]
  };

  const policy = Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(' ')}`);

  if (IS_PRODUCTION) {
    policy.push('upgrade-insecure-requests');
  }

  return policy.join('; ');
}

const CONTENT_SECURITY_POLICY = buildContentSecurityPolicy();

const CSP_HEADER_NAME =
  process.env.CSP_REPORT_ONLY === 'true'
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');

  res.setHeader(
    'Referrer-Policy',
    'strict-origin-when-cross-origin'
  );

  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(self)'
  );

  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');

  res.setHeader(
    'Cross-Origin-Opener-Policy',
    'same-origin-allow-popups'
  );

  res.setHeader(CSP_HEADER_NAME, CONTENT_SECURITY_POLICY);

  if (IS_PRODUCTION) {
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains'
    );
  }

  next();
});

/* =====================================================
   CORS
===================================================== */

function corsOptionsDelegate(req, callback) {
  const base = {
    credentials: true,

    methods: [
      'GET',
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
      'OPTIONS'
    ],

    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'X-Request-Id'
    ],

    exposedHeaders: ['X-Request-Id'],

    maxAge: 600
  };

  const origin = req.get('Origin');

  if (!origin) {
    return callback(null, {
      ...base,
      origin: false
    });
  }

  let normalizedOrigin;

  try {
    normalizedOrigin = new URL(origin).origin;
  } catch {
    return callback(new Error('Invalid request origin.'));
  }

  if (ALLOWED_ORIGINS.includes(normalizedOrigin)) {
    return callback(null, {
      ...base,
      origin: normalizedOrigin
    });
  }

  try {
    if (new URL(origin).host === req.get('Host')) {
      return callback(null, {
        ...base,
        origin: true
      });
    }
  } catch {
    // Invalid host comparison.
  }

  if (!IS_PRODUCTION && ALLOWED_ORIGINS.length === 0) {
    return callback(null, {
      ...base,
      origin: true
    });
  }

  return callback(new Error('Origin not allowed by CORS.'));
}

app.use(cors(corsOptionsDelegate));

/* =====================================================
   REQUEST BODY PARSING
   Preserve admin body size limits.
===================================================== */

app.use(
  '/api/admin',
  express.json({
    limit: ADMIN_JSON_BODY_LIMIT
  })
);

app.use(
  express.json({
    limit: JSON_BODY_LIMIT
  })
);

app.use(
  express.urlencoded({
    extended: true,
    limit: URLENCODED_BODY_LIMIT
  })
);

/* =====================================================
   RATE LIMITING
===================================================== */

function createLimiter({
  windowMs,
  max,
  error,
  skipSuccessfulRequests = false
}) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests,
    message: {
      success: false,
      error
    }
  });
}

const MINUTES_15 = 15 * 60 * 1000;

const generalLimiter = createLimiter({
  windowMs: MINUTES_15,
  max: IS_PRODUCTION ? 300 : 600,
  error: 'Too many requests. Please try again later.'
});

const authenticationLimiter = createLimiter({
  windowMs: MINUTES_15,
  max: IS_PRODUCTION ? 30 : 100,
  error: 'Too many authentication attempts. Please try again later.'
});

const paymentLimiter = createLimiter({
  windowMs: MINUTES_15,
  max: IS_PRODUCTION ? 20 : 100,
  error: 'Too many payment requests. Please wait and try again.'
});

const orderLimiter = createLimiter({
  windowMs: MINUTES_15,
  max: IS_PRODUCTION ? 30 : 100,
  error: 'Too many orders submitted. Please try again later.'
});

const couponLimiter = createLimiter({
  windowMs: MINUTES_15,
  max: IS_PRODUCTION ? 40 : 150,
  error: 'Too many coupon attempts. Please try again later.'
});

const trackLimiter = createLimiter({
  windowMs: MINUTES_15,
  max: IS_PRODUCTION ? 240 : 600,
  error: 'Too many order lookups. Please try again later.'
});

const PROVIDER_CALLBACK_PATTERN =
  /(callback|webhook|ipn|notify|confirmation|validation|result|timeout)/i;

function limitWhen(test, limiter) {
  return (req, res, next) => {
    if (test(req)) {
      return limiter(req, res, next);
    }

    return next();
  };
}

app.use('/api/', generalLimiter);

app.use(limitWhen(
  req =>
    req.method === 'POST' &&
    /^\/api\/.*(login|register|signup|forgot|reset|password|verify|otp|refresh)/i.test(req.path),
  authenticationLimiter
));

app.use(limitWhen(
  req =>
    req.method === 'POST' &&
    /^\/api\/.*(mpesa|stk|card|payment)/i.test(req.path) &&
    !PROVIDER_CALLBACK_PATTERN.test(req.path),
  paymentLimiter
));

app.use(limitWhen(
  req =>
    req.method === 'POST' &&
    /^\/api\/orders\/?$/i.test(req.path),
  orderLimiter
));

app.use(limitWhen(
  req =>
    !req.path.startsWith('/api/admin') &&
    /^\/api\/.*(promo|coupon)/i.test(req.path),
  couponLimiter
));

app.use(limitWhen(
  req =>
    !req.path.startsWith('/api/admin') &&
    /^\/api\/orders\/track\//i.test(req.path),
  trackLimiter
));

/* =====================================================
   UPLOAD DIRECTORY
===================================================== */

fs.mkdirSync(UPLOADS_PATH, {
  recursive: true
});

/* =====================================================
   UPLOAD STATIC FILES
===================================================== */

app.use(
  '/uploads',
  express.static(UPLOADS_PATH, {
    maxAge: IS_PRODUCTION ? '30d' : 0,
    etag: true,
    lastModified: true,
    index: false,
    dotfiles: 'deny',
    fallthrough: true,
    immutable: false
  })
);

/* =====================================================
   HEALTH CHECK
===================================================== */

app.get('/api/health', (req, res) => {
  const databaseConnected =
    mongoose.connection.readyState === 1;

  res.setHeader('Cache-Control', 'no-store');

  return res.status(databaseConnected ? 200 : 503).json({
    success: databaseConnected,
    status: databaseConnected ? 'ok' : 'degraded',
    service: 'mawego-bookshop',
    environment: NODE_ENV,
    database: databaseConnected ? 'connected' : 'disconnected',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

/* =====================================================
   API ROUTES
   DO NOT CHANGE THESE ENDPOINT MOUNT POINTS.
===================================================== */

app.use('/api', require('./routes'));

app.use(
  '/api/receipt-emails',
  require('./routes/receiptEmailRoutes')
);

/* =====================================================
   SETTINGS CACHE
===================================================== */

let settingsCache = {
  value: null,
  expiresAt: 0,
  pending: null
};

async function loadSettings() {
  const now = Date.now();

  if (
    settingsCache.value &&
    settingsCache.expiresAt > now
  ) {
    return settingsCache.value;
  }

  if (settingsCache.pending) {
    return settingsCache.pending;
  }

  settingsCache.pending = (async () => {
    try {
      const rows = await Setting.find().lean();

      const settings = {};

      for (const row of rows) {
        settings[row.key] = row.value;
      }

      settingsCache.value = settings;

      settingsCache.expiresAt =
        Date.now() + SETTINGS_CACHE_TTL_MS;

      return settings;

    } catch (error) {
      if (settingsCache.value) {
        log('warn', 'Serving stale settings after database error', {
          message: error.message
        });

        return settingsCache.value;
      }

      throw error;

    } finally {
      settingsCache.pending = null;
    }
  })();

  return settingsCache.pending;
}

/* =====================================================
   SETTINGS ENDPOINT
===================================================== */

app.get('/api/settings', async (req, res, next) => {
  try {
    const settings = await loadSettings();

    res.setHeader(
      'Cache-Control',
      `public, max-age=${Math.floor(SETTINGS_CACHE_TTL_MS / 1000)}`
    );

    return res.status(200).json({
      success: true,
      settings
    });

  } catch (error) {
    return next(error);
  }
});

/* =====================================================
   API CACHE DEFAULT
   Sensitive endpoints remain uncached.
===================================================== */

app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

/* =====================================================
   FRONTEND CACHE HEADERS
===================================================== */

function setStaticCacheHeaders(res, filePath) {
  if (!IS_PRODUCTION) {
    res.setHeader('Cache-Control', 'no-cache');
    return;
  }

  const extension = path.extname(filePath).toLowerCase();
  const fileName = path.basename(filePath);

  if (extension === '.html') {
    res.setHeader('Cache-Control', 'no-cache');
    return;
  }

  const isHashedAsset =
    /[.-][a-f0-9]{8,}[.-]/i.test(fileName);

  if (
    isHashedAsset &&
    ['.js', '.css', '.woff', '.woff2'].includes(extension)
  ) {
    res.setHeader(
      'Cache-Control',
      'public, max-age=31536000, immutable'
    );
    return;
  }

  if (
    [
      '.jpg',
      '.jpeg',
      '.png',
      '.webp',
      '.avif',
      '.gif',
      '.svg',
      '.ico',
      '.woff',
      '.woff2',
      '.ttf'
    ].includes(extension)
  ) {
    res.setHeader(
      'Cache-Control',
      'public, max-age=2592000'
    );
    return;
  }

  if (['.js', '.css'].includes(extension)) {
    res.setHeader('Cache-Control', 'no-cache');
    return;
  }

  res.setHeader(
    'Cache-Control',
    'public, max-age=3600'
  );
}

/* =====================================================
   FRONTEND STATIC FILES
===================================================== */

app.use(
  express.static(FRONTEND_PATH, {
    etag: true,
    lastModified: true,
    index: false,
    dotfiles: 'deny',
    fallthrough: true,
    setHeaders: setStaticCacheHeaders
  })
);

/* =====================================================
   API NOT FOUND
===================================================== */

app.use('/api', (req, res) => {
  return res.status(404).json({
    success: false,
    error: 'API endpoint not found'
  });
});

/* =====================================================
   FRONTEND FALLBACK
===================================================== */

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return next();
  }

  let decodedPath;

  try {
    decodedPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).send('Invalid URL');
  }

  if (
    decodedPath === '/uploads' ||
    decodedPath.startsWith('/uploads/')
  ) {
    return res.status(404).send('Not found');
  }

  const requestedPath = path.resolve(
    FRONTEND_PATH,
    `.${decodedPath}`
  );

  if (
    requestedPath !== FRONTEND_PATH &&
    !requestedPath.startsWith(FRONTEND_PATH + path.sep)
  ) {
    return res.status(403).send('Forbidden');
  }

  const filePath =
    decodedPath === '/'
      ? path.join(FRONTEND_PATH, 'index.html')
      : requestedPath;

  res.sendFile(
    filePath,
    {
      dotfiles: 'deny',
      headers: {
        'Cache-Control': 'no-cache'
      }
    },
    error => {
      if (!error || res.headersSent) {
        return;
      }

      res.status(404).sendFile(
        path.join(FRONTEND_PATH, 'pages', '404.html'),
        fallbackError => {
          if (fallbackError && !res.headersSent) {
            res.status(404).send('Page not found');
          }
        }
      );
    }
  );
});

/* =====================================================
   ERROR CLASSIFICATION
===================================================== */

function classifyError(error) {
  const name = error?.name || '';
  const code = error?.code;

  if (
    error instanceof SyntaxError &&
    error.status === 400 &&
    'body' in error
  ) {
    return {
      status: 400,
      message: 'Invalid JSON request body.'
    };
  }

  if (
    error.status === 413 ||
    error.type === 'entity.too.large'
  ) {
    return {
      status: 413,
      message: 'Request payload is too large.'
    };
  }

  if (name === 'MulterError') {
    return {
      status: 400,
      message: IS_PRODUCTION
        ? 'Invalid file upload.'
        : error.message
    };
  }

  if (name === 'ValidationError') {
    return {
      status: 400,
      message: IS_PRODUCTION
        ? 'The submitted data is invalid.'
        : error.message
    };
  }

  if (name === 'CastError') {
    return {
      status: 400,
      message: 'Invalid identifier or value supplied.'
    };
  }

  if (code === 11000) {
    return {
      status: 409,
      message: 'A record with these details already exists.'
    };
  }

  if ([
    'MongoNetworkError',
    'MongoNetworkTimeoutError',
    'MongoServerSelectionError',
    'MongooseServerSelectionError',
    'MongoNotConnectedError',
    'MongoPoolClearedError'
  ].includes(name)) {
    return {
      status: 503,
      message: 'Service temporarily unavailable. Please try again shortly.'
    };
  }

  if (name === 'TokenExpiredError') {
    return {
      status: 401,
      message: 'Your session has expired. Please sign in again.'
    };
  }

  if (
    name === 'JsonWebTokenError' ||
    name === 'NotBeforeError'
  ) {
    return {
      status: 401,
      message: 'Invalid authentication token.'
    };
  }

  if (
    error.status >= 400 &&
    error.status < 500
  ) {
    return {
      status: error.status,
      message:
        error.expose === true || !IS_PRODUCTION
          ? error.message
          : 'The request could not be processed.'
    };
  }

  return {
    status: 500,
    message: IS_PRODUCTION
      ? 'Something went wrong. Please try again.'
      : error.message || 'Internal server error.'
  };
}

/* =====================================================
   GLOBAL ERROR HANDLER
===================================================== */

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  const {
    status,
    message
  } = classifyError(error);

  log(
    status >= 500 ? 'error' : 'warn',
    'request failed',
    {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl.split('?')[0],
      status,
      errorName: error.name,
      errorCode: error.code,
      message: error.message,
      stack:
        status >= 500 && !IS_PRODUCTION
          ? error.stack
          : undefined
    }
  );

  return res.status(status).json({
    success: false,
    error: message
  });
});

/* =====================================================
   DATABASE INITIALIZATION
===================================================== */

async function initializeDatabase() {
  log('info', 'Initializing Mawego Bookshop database...');

  const { init } = require('./utils/initDb');

  if (typeof init === 'function') {
    await init();
  }

  log('info', 'Database initialization completed.');
}

/* =====================================================
   SERVER AND SHUTDOWN
===================================================== */

let server = null;
let shuttingDown = false;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;

  log('info', `${signal} received. Starting graceful shutdown...`);

  const forceExit = setTimeout(() => {
    log('error', 'Shutdown timeout exceeded.');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT);

  forceExit.unref();

  try {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close(error => {
          if (error) {
            return reject(error);
          }

          return resolve();
        });

        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      });
    }

    await mongoose.disconnect();

    clearTimeout(forceExit);

    log('info', 'MongoDB disconnected.');
    log('info', 'Shutdown completed successfully.');

    process.exit(exitCode);

  } catch (error) {
    clearTimeout(forceExit);

    log('error', 'Shutdown failed', {
      message: error.message
    });

    process.exit(1);
  }
}

/* =====================================================
   PROCESS ERROR HANDLING
===================================================== */

process.on('unhandledRejection', reason => {
  log('error', 'Unhandled promise rejection', {
    message: reason?.message || String(reason),
    stack: reason?.stack
  });
});

process.on('uncaughtException', error => {
  log('error', 'Uncaught exception', {
    message: error.message,
    stack: error.stack
  });

  shutdown('uncaughtException', 1);
});

/* =====================================================
   START SERVER
===================================================== */

async function start() {
  try {
    console.log('');
    console.log('========================================');
    console.log('       MAWEGO BOOKSHOP ONLINE');
    console.log('========================================');

    log('info', 'Validating configuration...');

    validateEnvironment();

    fs.mkdirSync(UPLOADS_PATH, {
      recursive: true
    });

    log('info', `Trusted proxy hops: ${TRUST_PROXY_HOPS}`);
    log('info', 'Connecting to MongoDB...');

    await connectMongo();

    log('info', 'MongoDB connected successfully.');

    await initializeDatabase();

    server = app.listen(PORT, () => {
      console.log('');
      console.log('========================================');
      console.log('       MAWEGO BOOKSHOP ONLINE');
      console.log('========================================');
      console.log(`Environment : ${NODE_ENV}`);
      console.log(`Port        : ${PORT}`);
      console.log(`Frontend    : ${FRONTEND_PATH}`);
      console.log(`Uploads     : ${UPLOADS_PATH}`);
      console.log(`Proxy hops  : ${TRUST_PROXY_HOPS}`);

      console.log(
        `CORS        : ${
          ALLOWED_ORIGINS.length
            ? ALLOWED_ORIGINS.join(', ')
            : 'same-origin'
        }`
      );

      console.log('Database    : Connected');
      console.log('Compression : Enabled when available');
      console.log('Caching     : Optimized');
      console.log('API         : Active');
      console.log('Status      : RUNNING');

      console.log('========================================');
      console.log('');
    });

    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;

    server.on('error', error => {
      log('error', 'HTTP server error', {
        message: error.message
      });

      process.exitCode = 1;
    });

    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));

  } catch (error) {
    console.error('');
    console.error('========================================');
    console.error('   MAWEGO BOOKSHOP STARTUP FAILED');
    console.error('========================================');
    console.error(error.stack || error.message);
    console.error('========================================');

    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect().catch(() => {});
    }

    process.exitCode = 1;
  }
}

/* =====================================================
   APPLICATION ENTRY
===================================================== */

if (require.main === module) {
  start();
}

module.exports = app;