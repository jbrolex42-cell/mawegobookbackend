
'use strict';

/* ==========================================================================
   Dependencies
   ========================================================================== */

require('dotenv').config({
  path: require('path').join(__dirname, '..', '.env')
});

const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const fs = require('fs');

const { connectMongo } = require('./config/mongo');
const { Setting } = require('./models');

const app = express();

/* ==========================================================================
   Configuration
   ========================================================================== */

const PORT = Number(process.env.PORT) || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PRODUCTION = NODE_ENV === 'production';

const ROOT_PATH = path.join(__dirname, '..');
const FRONTEND_PATH = path.join(ROOT_PATH, 'frontend');
const UPLOADS_PATH = path.join(__dirname, 'uploads');

const SHUTDOWN_TIMEOUT = 10000;
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS) || 2000;

const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '250kb';
const ADMIN_JSON_BODY_LIMIT = process.env.ADMIN_JSON_BODY_LIMIT || '10mb';
const URLENCODED_BODY_LIMIT = process.env.URLENCODED_BODY_LIMIT || '250kb';

const SETTINGS_CACHE_TTL_MS =
  Number(process.env.SETTINGS_CACHE_TTL_MS) || 30000;

const TRUST_PROXY_HOPS =
  process.env.TRUST_PROXY_HOPS !== undefined
    ? Number(process.env.TRUST_PROXY_HOPS)
    : (IS_PRODUCTION || process.env.RENDER === 'true' ? 1 : 0);

/* ==========================================================================
   Configuration Helpers
   ========================================================================== */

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
      throw new Error('Credentials are not allowed in an origin');
    }

    return url.origin;
  } catch {
    throw new Error(`Invalid CORS_ORIGIN value: "${value}"`);
  }
}

// Declare ALLOWED_ORIGINS only once.
const ALLOWED_ORIGINS = parseList(process.env.CORS_ORIGIN)
  .map(normalizeOrigin);

/* ==========================================================================
   Logging
   ========================================================================== */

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
    return;
  }

  const {
    time,
    level: _level,
    message: _message,
    ...rest
  } = entry;

  const extra = Object.keys(rest).length ? rest : '';

  writer(`[${level.toUpperCase()}] ${message}`, extra);
}

/* ==========================================================================
   Environment Validation
   ========================================================================== */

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
        'Production JWT_SECRET must contain at least 32 characters and cannot be a placeholder.'
      );
    }

    if (
      !process.env.ADMIN_PASSWORD ||
      process.env.ADMIN_PASSWORD === 'MawegoAdmin2024!'
    ) {
      log(
        'warn',
        '[SECURITY WARNING] Configure a strong administrator password.'
      );
    }

    if (!ALLOWED_ORIGINS.length) {
      log(
        'warn',
        '[SECURITY] CORS_ORIGIN is not set. Only same-origin browser requests will be accepted.'
      );
    }
  }

  if (ALLOWED_ORIGINS.includes('*')) {
    throw new Error(
      'Wildcard CORS is not permitted.'
    );
  }

  for (const origin of ALLOWED_ORIGINS) {
    try {
      const url = new URL(origin);

      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.origin !== origin
      ) {
        throw new Error('Invalid origin');
      }
    } catch {
      throw new Error(
        `CORS_ORIGIN contains an invalid origin: "${origin}".`
      );
    }
  }

  if (
    !Number.isInteger(TRUST_PROXY_HOPS) ||
    TRUST_PROXY_HOPS < 0 ||
    TRUST_PROXY_HOPS > 10
  ) {
    throw new Error(
      'TRUST_PROXY_HOPS must be an integer between 0 and 10.'
    );
  }

  if (
    !Number.isInteger(PORT) ||
    PORT < 1 ||
    PORT > 65535
  ) {
    throw new Error('Invalid server PORT configuration.');
  }
}

/* ==========================================================================
   Core Express Settings
   ========================================================================== */

app.disable('x-powered-by');

app.set(
  'trust proxy',
  TRUST_PROXY_HOPS > 0
    ? TRUST_PROXY_HOPS
    : false
);

// Compression is optional.
try {
  const compression = require('compression');
  app.use(compression());
} catch {
  // Continue without compression if the package is not installed.
}

/* ==========================================================================
   Request ID and Request Logging
   ========================================================================== */

app.use((req, res, next) => {
  const incoming = req.get('X-Request-Id');

  req.id =
    incoming && /^[\w-]{8,64}$/.test(incoming)
      ? incoming
      : crypto.randomUUID();

  res.setHeader('X-Request-Id', req.id);

  next();
});

app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const durationMs =
      Number(process.hrtime.bigint() - startedAt) / 1e6;

    const isApi = req.originalUrl.startsWith('/api');

    if (
      req.originalUrl.startsWith('/api/health') ||
      (!isApi && res.statusCode < 400)
    ) {
      return;
    }

    const level =
      res.statusCode >= 500 ? 'error' :
      res.statusCode >= 400 || durationMs >= SLOW_REQUEST_MS ? 'warn' :
      'info';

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

/* ==========================================================================
   Security Headers and Content Security Policy
   ========================================================================== */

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

  res.setHeader(
    CSP_HEADER_NAME,
    CONTENT_SECURITY_POLICY
  );

  if (IS_PRODUCTION) {
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains'
    );
  }

  next();
});

/* ==========================================================================
   CORS
   ========================================================================== */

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
      'X-Requested-With'
    ],

    exposedHeaders: [
      'X-Request-Id'
    ],

    maxAge: 600
  };

  const origin = req.get('Origin');

  // Requests without Origin are not browser cross-origin requests.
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
    return callback(null, {
      ...base,
      origin: false
    });
  }

  // Allow explicitly configured frontend origins.
  if (ALLOWED_ORIGINS.includes(normalizedOrigin)) {
    return callback(null, {
      ...base,
      origin: normalizedOrigin
    });
  }

  // Allow same-origin requests.
  try {
    if (new URL(origin).host === req.get('Host')) {
      return callback(null, {
        ...base,
        origin: true
      });
    }
  } catch {
    // Invalid origin.
  }

  // Development fallback only.
  if (!IS_PRODUCTION && ALLOWED_ORIGINS.length === 0) {
    return callback(null, {
      ...base,
      origin: true
    });
  }

  // Reject all other browser origins.
  return callback(null, {
    ...base,
    origin: false
  });
}

app.use(cors(corsOptionsDelegate));

/* ==========================================================================
   Body Parsing
   ========================================================================== */

// Admin routes can receive larger JSON requests.
app.use(
  '/api/admin',
  express.json({
    limit: ADMIN_JSON_BODY_LIMIT
  })
);

// General API JSON requests.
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

/* ==========================================================================
   Rate Limiting
   ========================================================================== */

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
  error: 'Too many payment requests. Please wait a few minutes and try again.'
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

// Order tracking is polled during checkout.
const trackLimiter = createLimiter({
  windowMs: MINUTES_15,
  max: IS_PRODUCTION ? 240 : 600,
  error: 'Too many order lookups. Please try again later.'
});

// Provider callbacks must not be throttled by the specialized payment limiter.
const PROVIDER_CALLBACK_PATTERN =
  /(callback|webhook|ipn|notify|confirmation|validation|result|timeout)/i;

function limitWhen(test, limiter) {
  return (req, res, next) => (
    test(req)
      ? limiter(req, res, next)
      : next()
  );
}

app.use('/api/', generalLimiter);

// Login, registration and password routes.
app.use(limitWhen(
  req =>
    req.method === 'POST' &&
    /^\/api\/.*(login|register|signup|forgot|reset|password|verify|otp|refresh)/i.test(req.path),
  authenticationLimiter
));

// M-Pesa, STK, card and payment initiation.
app.use(limitWhen(
  req =>
    req.method === 'POST' &&
    /^\/api\/.*(mpesa|stk|card|payment)/i.test(req.path) &&
    !PROVIDER_CALLBACK_PATTERN.test(req.path),
  paymentLimiter
));

// Order creation.
app.use(limitWhen(
  req =>
    req.method === 'POST' &&
    /^\/api\/orders\/?$/i.test(req.path),
  orderLimiter
));

// Coupon and promotion attempts.
app.use(limitWhen(
  req =>
    !req.path.startsWith('/api/admin') &&
    /^\/api\/.*(promo|coupon)/i.test(req.path),
  couponLimiter
));

// Public order tracking.
app.use(limitWhen(
  req =>
    !req.path.startsWith('/api/admin') &&
    /^\/api\/orders\/track\//i.test(req.path),
  trackLimiter
));

/* ==========================================================================
   Uploads and API
   ========================================================================== */

function initializeDirectories() {
  fs.mkdirSync(UPLOADS_PATH, {
    recursive: true
  });
}

// API responses are private by default.
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Uploaded files.
app.use(
  '/uploads',
  express.static(UPLOADS_PATH, {
    maxAge: IS_PRODUCTION ? '7d' : 0,
    etag: true,
    index: false,
    dotfiles: 'deny'
  })
);

/* ==========================================================================
   Health Check
   ========================================================================== */

app.get('/api/health', (req, res) => {
  const databaseConnected =
    mongoose.connection.readyState === 1;

  const status = databaseConnected
    ? 'ok'
    : 'degraded';

  res.status(databaseConnected ? 200 : 503).json({
    success: databaseConnected,
    status,
    service: 'mawego-bookshop',
    environment: NODE_ENV,
    database: databaseConnected
      ? 'connected'
      : 'disconnected',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

/* ==========================================================================
   API Routes
   ========================================================================== */

app.use('/api', require('./routes'));

app.use(
  '/api/receipt-emails',
  require('./routes/receiptEmailRoutes')
);

/* ==========================================================================
   Cached Public Settings
   ========================================================================== */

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

  // Reuse an ongoing database query.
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
      // Return stale settings if a previous cache exists.
      if (settingsCache.value) {
        log(
          'warn',
          'Serving stale settings after database error',
          {
            message: error.message
          }
        );

        return settingsCache.value;
      }

      throw error;

    } finally {
      settingsCache.pending = null;
    }
  })();

  return settingsCache.pending;
}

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

/* ==========================================================================
   Frontend Static Files
   ========================================================================== */

function setStaticCacheHeaders(res, filePath) {
  if (!IS_PRODUCTION) {
    res.setHeader('Cache-Control', 'no-cache');
    return;
  }

  const extension = path.extname(filePath).toLowerCase();

  if (extension === '.html') {
    res.setHeader('Cache-Control', 'no-cache');

  } else if (
    ['.js', '.css', '.json', '.webmanifest'].includes(extension)
  ) {
    res.setHeader('Cache-Control', 'public, max-age=3600');

  } else {
    res.setHeader('Cache-Control', 'public, max-age=604800');
  }
}

app.use(
  express.static(FRONTEND_PATH, {
    etag: true,
    index: false,
    dotfiles: 'deny',
    setHeaders: setStaticCacheHeaders
  })
);

// Unknown API endpoints return JSON.
app.use('/api', (req, res) => {
  return res.status(404).json({
    success: false,
    error: 'API endpoint not found'
  });
});

// Frontend page fallback.
app.get('*', (req, res) => {
  let decodedPath;

  try {
    decodedPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).send('Invalid URL');
  }

  if (
    decodedPath.startsWith('/uploads/') ||
    decodedPath === '/uploads'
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

/* ==========================================================================
   Error Handling
   ========================================================================== */

function classifyError(error) {
  const name = error?.name || '';
  const code = error?.code;

  // Malformed JSON.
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

  // Request body too large.
  if (
    error.status === 413 ||
    error.type === 'entity.too.large'
  ) {
    return {
      status: 413,
      message: 'Request payload is too large.'
    };
  }

  // File upload errors.
  if (
    name === 'MulterError' ||
    /multer|file type|file size|image upload/i.test(error.message || '')
  ) {
    return {
      status: 400,
      message: IS_PRODUCTION
        ? 'Invalid file upload.'
        : error.message
    };
  }

  // Mongoose validation.
  if (name === 'ValidationError') {
    return {
      status: 400,
      message: IS_PRODUCTION
        ? 'The submitted data is invalid.'
        : error.message
    };
  }

  // Invalid ObjectId or value.
  if (name === 'CastError') {
    return {
      status: 400,
      message: 'Invalid identifier or value supplied.'
    };
  }

  // Duplicate database record.
  if (code === 11000) {
    return {
      status: 409,
      message: 'A record with these details already exists.'
    };
  }

  // Database unavailable.
  if (
    [
      'MongoNetworkError',
      'MongoNetworkTimeoutError',
      'MongoServerSelectionError',
      'MongooseServerSelectionError',
      'MongoNotConnectedError',
      'MongoPoolClearedError'
    ].includes(name)
  ) {
    return {
      status: 503,
      message: 'Service temporarily unavailable. Please try again shortly.'
    };
  }

  // Authentication token errors.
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

  // Other deliberate client errors.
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

  // Unexpected server errors.
  return {
    status: 500,
    message: IS_PRODUCTION
      ? 'Something went wrong. Please try again.'
      : error.message || 'Internal server error.'
  };
}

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

/* ==========================================================================
   Database Initialization
   ========================================================================== */

async function initializeDatabase() {
  log(
    'info',
    '[DATABASE] Initializing Mawego Bookshop...'
  );

  const { init } = require('./utils/initDb');

  if (typeof init === 'function') {
    await init();
  }

  log(
    'info',
    '[DATABASE] Initialization completed.'
  );
}

/* ==========================================================================
   Graceful Shutdown
   ========================================================================== */

let server = null;
let shuttingDown = false;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;

  log(
    'info',
    `[SERVER] ${signal} received. Starting graceful shutdown...`
  );

  const forceExit = setTimeout(() => {
    log('error', '[SERVER] Shutdown timeout exceeded.');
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

        if (
          typeof server.closeIdleConnections === 'function'
        ) {
          server.closeIdleConnections();
        }
      });
    }

    await mongoose.disconnect();

    clearTimeout(forceExit);

    log('info', '[DATABASE] MongoDB disconnected.');
    log('info', '[SERVER] Shutdown completed successfully.');

    process.exit(exitCode);

  } catch (error) {
    clearTimeout(forceExit);

    log(
      'error',
      '[SERVER] Shutdown failed',
      {
        message: error.message
      }
    );

    process.exit(1);
  }
}

/* ==========================================================================
   Process-Level Error Handling
   ========================================================================== */

process.on('unhandledRejection', reason => {
  log(
    'error',
    '[PROCESS] Unhandled promise rejection',
    {
      message: reason?.message || String(reason),
      stack: reason?.stack
    }
  );
});

process.on('uncaughtException', error => {
  log(
    'error',
    '[PROCESS] Uncaught exception',
    {
      message: error.message,
      stack: error.stack
    }
  );

  shutdown('uncaughtException', 1);
});

/* ==========================================================================
   Server Startup
   ========================================================================== */

async function start() {
  try {
    console.log('');
    console.log('========================================');
    console.log('       MAWEGO BOOKSHOP ONLINE');
    console.log('========================================');

    log(
      'info',
      '[STARTUP] Validating configuration...'
    );

    validateEnvironment();

    initializeDirectories();

    log(
      'info',
      `[SECURITY] Trusted proxy hops: ${TRUST_PROXY_HOPS}`
    );

    log(
      'info',
      '[STARTUP] Connecting to MongoDB...'
    );

    await connectMongo();

    log(
      'info',
      '[DATABASE] Connected successfully.'
    );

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
      console.log('API         : Active');
      console.log('Status      : RUNNING');
      console.log('========================================');
      console.log('');
    });

    server.keepAliveTimeout = 65 * 1000;
    server.headersTimeout = 66 * 1000;

    server.on('error', error => {
      log(
        'error',
        '[HTTP SERVER ERROR]',
        {
          message: error.message
        }
      );

      process.exitCode = 1;
    });

    process.once('SIGTERM', () => {
      shutdown('SIGTERM');
    });

    process.once('SIGINT', () => {
      shutdown('SIGINT');
    });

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

/* ==========================================================================
   Start Only When Executed Directly
   ========================================================================== */

if (require.main === module) {
  start();
}

module.exports = app;