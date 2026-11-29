'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const { User } = require('../models');
const Session = require('../models/Session');

/* ==========================================================================
   Configuration
   ========================================================================== */

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_ISSUER = process.env.JWT_ISSUER || 'mawego-bookshop';
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'mawego-api';
const TOKEN_ALGORITHM = 'HS256';

// Access token lifetime for tokens that belong to a session (short, refreshed silently).
const ACCESS_TOKEN_TTL = process.env.ACCESS_TOKEN_TTL || '15m';

// Lifetime for legacy session-less tokens created by signToken(user).
// Lower this (for example to '1h') once every client uses sessions.
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

const REFRESH_TOKEN_TTL_DAYS = Number(process.env.REFRESH_TOKEN_TTL_DAYS) || 14;
const SESSION_MAX_DAYS = Number(process.env.SESSION_MAX_DAYS) || 30;
const REFRESH_REUSE_GRACE_MS = Number(process.env.REFRESH_REUSE_GRACE_MS) || 10 * 1000;
const MAX_SESSIONS_PER_USER = Number(process.env.MAX_SESSIONS_PER_USER) || 10;

// Tokens created before session tracking have no `sid`. Keep accepting them until
// they expire, then set JWT_ALLOW_LEGACY_TOKENS=false.
const ALLOW_LEGACY_TOKENS = process.env.JWT_ALLOW_LEGACY_TOKENS !== 'false';

// Email, role and name are no longer put in tokens (the database is the source of truth).
// Set JWT_LEGACY_CLAIMS=true if some client still decodes them from the token.
const LEGACY_CLAIMS = process.env.JWT_LEGACY_CLAIMS === 'true';

// HttpOnly cookie transport. Off until the frontend is ready to use it.
const AUTH_COOKIES = process.env.AUTH_COOKIES === 'true';

const COOKIE_NAMES = Object.freeze({
  access: 'mb_at',
  refresh: 'mb_rt',
  csrf: 'mb_csrf'
});

const STAFF_ROLES = ['staff', 'manager', 'owner'];
const MANAGER_ROLES = ['manager', 'owner'];

// Roles that pass every permission check. "staff" is deliberately NOT here,
// so individual permissions restrict staff accounts.
const PERMISSION_BYPASS_ROLES = String(
  process.env.PERMISSION_BYPASS_ROLES || 'owner,manager'
)
  .split(',')
  .map(role => role.trim().toLowerCase())
  .filter(Boolean);

// "audit"   : staff without the permission are still allowed, but a warning is logged.
// "enforce" : staff without the permission receive 403.
// Review the audit log, then switch to enforce.
const PERMISSION_MODE =
  process.env.PERMISSION_MODE === 'enforce' ? 'enforce' : 'audit';

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  if (IS_PRODUCTION) {
    throw new Error(
      'JWT_SECRET must be configured with at least 32 characters in production.'
    );
  }

  console.warn(
    '[Auth] WARNING: JWT_SECRET is missing or too short. Configure a strong secret before deployment.'
  );
}

/* ==========================================================================
   Helpers
   ========================================================================== */

class AuthError extends Error {
  constructor(message, status = 401, code = 'auth_error') {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

// Extends JsonWebTokenError so existing `instanceof jwt.JsonWebTokenError` checks
// treat payload problems as 401 instead of 500.
class InvalidTokenError extends jwt.JsonWebTokenError {
  constructor(message) {
    super(message);
    this.name = 'JsonWebTokenError';
  }
}

const logError = (context, error) => {
  console.error(`[Auth] ${context}`, {
    message: error?.message,
    name: error?.name
  });
};

const logWarn = (context, meta) => {
  console.warn(`[Auth] ${context}`, meta);
};

const isValidObjectId = value =>
  typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);

const normalizeRole = role => String(role || '').trim().toLowerCase();

const normalizePermissions = permissions => {
  if (!Array.isArray(permissions)) {
    return [];
  }

  return [
    ...new Set(
      permissions
        .filter(permission => typeof permission === 'string')
        .map(permission => permission.trim())
        .filter(Boolean)
    )
  ];
};

const sha256 = value =>
  crypto.createHash('sha256').update(String(value)).digest('hex');

const randomSecret = (bytes = 32) =>
  crypto.randomBytes(bytes).toString('base64url');

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));

  return (
    left.length === right.length &&
    crypto.timingSafeEqual(left, right)
  );
};

const DAY_MS = 24 * 60 * 60 * 1000;

function parseCookies(header) {
  const cookies = Object.create(null);

  if (!header || typeof header !== 'string') {
    return cookies;
  }

  for (const part of header.split(';')) {
    const index = part.indexOf('=');

    if (index < 0) continue;

    const key = part.slice(0, index).trim();

    if (!key || key in cookies) continue;

    let value = part.slice(index + 1).trim();

    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }

    try {
      cookies[key] = decodeURIComponent(value);
    } catch (error) {
      cookies[key] = value;
    }
  }

  return cookies;
}

const getCookies = req => {
  if (!req._parsedAuthCookies) {
    req._parsedAuthCookies = parseCookies(req.headers.cookie);
  }

  return req._parsedAuthCookies;
};

/**
 * Bearer header always wins. The access cookie is used only when AUTH_COOKIES is on.
 */
function extractToken(req) {
  const header = req.headers.authorization;

  if (header && typeof header === 'string') {
    const match = header.match(/^Bearer\s+(\S+)$/i);

    if (match) {
      return { token: match[1], viaCookie: false };
    }
  }

  if (AUTH_COOKIES) {
    const cookieToken = getCookies(req)[COOKIE_NAMES.access];

    if (cookieToken) {
      return { token: cookieToken, viaCookie: true };
    }
  }

  return null;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Double-submit CSRF check, required only for cookie-authenticated unsafe requests.
 */
function passesCsrf(req) {
  if (SAFE_METHODS.has(req.method)) {
    return true;
  }

  const cookieValue = getCookies(req)[COOKIE_NAMES.csrf];
  const headerValue = req.get('X-CSRF-Token');

  return Boolean(cookieValue && headerValue && safeEqual(cookieValue, headerValue));
}

const getPublicUser = (user, includePermissions = true) => {
  const result = {
    id: String(user._id),
    email: user.email,
    full_name: user.full_name,
    profile_image_url: user.profile_image_url || null,
    role: normalizeRole(user.role)
  };

  if (includePermissions) {
    result.permissions = normalizePermissions(user.permissions);
  }

  return result;
};

const getJwtOptions = () => ({
  algorithm: TOKEN_ALGORITHM,
  issuer: JWT_ISSUER,
  audience: JWT_AUDIENCE
});

const getJwtSecret = () => {
  if (!JWT_SECRET || JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET is not configured correctly.');
  }

  return JWT_SECRET;
};

/* ==========================================================================
   Tokens
   ========================================================================== */

/**
 * Creates an access token.
 *
 * With `options.sessionId` the token is short-lived and tied to a revocable session.
 * Without it, a legacy session-less token is produced exactly as before.
 */
function signToken(user, options = {}) {
  if (!user || (!user._id && !user.id)) {
    throw new Error('A valid user is required to generate an access token.');
  }

  const userId = String(user._id || user.id);

  if (!isValidObjectId(userId)) {
    throw new Error('Invalid user ID.');
  }

  const role = normalizeRole(user.role);

  if (!role) {
    throw new Error('User role is required.');
  }

  const sessionId = options.sessionId ? String(options.sessionId) : null;

  const payload = {};

  if (sessionId) {
    payload.sid = sessionId;
  }

  // Session-less tokens keep `id` so older code reading it keeps working.
  if (!sessionId || LEGACY_CLAIMS) {
    payload.id = userId;
  }

  if (LEGACY_CLAIMS) {
    payload.email = user.email;
    payload.role = role;
    payload.name = user.full_name || user.name || '';
  }

  return jwt.sign(
    payload,
    getJwtSecret(),
    {
      ...getJwtOptions(),
      subject: userId,
      expiresIn: options.expiresIn || (sessionId ? ACCESS_TOKEN_TTL : JWT_EXPIRES_IN)
    }
  );
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') {
    throw new InvalidTokenError('Missing access token.');
  }

  const payload = jwt.verify(
    token,
    getJwtSecret(),
    {
      ...getJwtOptions(),
      algorithms: [TOKEN_ALGORITHM]
    }
  );

  if (!payload || typeof payload !== 'object') {
    throw new InvalidTokenError('Invalid token payload.');
  }

  // New tokens carry only `sub`; legacy tokens carry `id` (and `sub`).
  const userId = payload.id || payload.sub;

  if (!isValidObjectId(userId)) {
    throw new InvalidTokenError('Invalid token payload.');
  }

  if (payload.sub && payload.id && payload.sub !== payload.id) {
    throw new InvalidTokenError('Invalid token subject.');
  }

  if (payload.sid !== undefined && !isValidObjectId(payload.sid)) {
    throw new InvalidTokenError('Invalid token session.');
  }

  payload.id = userId;

  return payload;
}

/* ==========================================================================
   Sessions and refresh-token rotation
   ========================================================================== */

function getSessionExpiry(now, absoluteExpiresAt) {
  return new Date(
    Math.min(
      now + REFRESH_TOKEN_TTL_DAYS * DAY_MS,
      absoluteExpiresAt.getTime()
    )
  );
}

function describeRequest(req) {
  return {
    user_agent: String(req?.get?.('User-Agent') || '').slice(0, 300),
    ip: req?.ip || ''
  };
}

async function pruneSessions(userId) {
  const active = await Session.find({
    user_id: userId,
    revoked_at: null,
    expires_at: { $gt: new Date() }
  })
    .sort({ last_used_at: -1 })
    .select('_id')
    .lean();

  if (active.length <= MAX_SESSIONS_PER_USER) {
    return;
  }

  const surplus = active.slice(MAX_SESSIONS_PER_USER).map(row => row._id);

  await Session.updateMany(
    { _id: { $in: surplus } },
    { $set: { revoked_at: new Date(), revoked_reason: 'session_limit' } }
  );
}

function buildTokenResponse(user, sessionId, refreshToken) {
  const accessToken = signToken(user, { sessionId });
  const decoded = jwt.decode(accessToken);

  return {
    token_type: 'Bearer',
    token: accessToken,
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: decoded.exp - decoded.iat,
    session_id: String(sessionId)
  };
}

/**
 * Starts a new session after a successful login.
 * Returns { token, access_token, refresh_token, expires_in, session_id, csrf_token? }.
 * When `res` is given and AUTH_COOKIES is on, HttpOnly cookies are set too.
 */
async function issueSession(user, req, res) {
  const userId = String(user._id || user.id);

  if (!isValidObjectId(userId)) {
    throw new Error('Invalid user ID.');
  }

  const now = Date.now();
  const sessionId = new mongoose.Types.ObjectId();
  const secret = randomSecret();
  const absoluteExpiresAt = new Date(now + SESSION_MAX_DAYS * DAY_MS);

  await Session.create({
    _id: sessionId,
    user_id: userId,
    refresh_hash: sha256(secret),
    created_at: new Date(now),
    last_used_at: new Date(now),
    absolute_expires_at: absoluteExpiresAt,
    expires_at: getSessionExpiry(now, absoluteExpiresAt),
    ...describeRequest(req)
  });

  pruneSessions(userId).catch(error => logError('Session pruning failed', error));

  const result = buildTokenResponse(user, sessionId, `${sessionId}.${secret}`);

  if (AUTH_COOKIES && res) {
    result.csrf_token = setAuthCookies(res, result);
  }

  return result;
}

/**
 * Exchanges a refresh token for a new access token and a NEW refresh token.
 * The old refresh token stops working. Presenting an old one again after a short
 * grace period revokes the whole session (token theft protection).
 */
async function refreshSession(refreshToken, req, res) {
  if (typeof refreshToken !== 'string') {
    throw new AuthError('Refresh token required.', 401, 'refresh_required');
  }

  const [sessionId, secret, ...rest] = refreshToken.split('.');

  if (rest.length || !isValidObjectId(sessionId) || !secret) {
    throw new AuthError('Invalid refresh token.', 401, 'refresh_invalid');
  }

  const now = Date.now();
  const session = await Session.findById(sessionId).lean();

  if (
    !session ||
    session.revoked_at ||
    session.expires_at.getTime() <= now ||
    session.absolute_expires_at.getTime() <= now
  ) {
    throw new AuthError('Session has ended. Please sign in again.', 401, 'session_ended');
  }

  const presentedHash = sha256(secret);

  if (!safeEqual(presentedHash, session.refresh_hash)) {
    const isPrevious =
      session.previous_hash && safeEqual(presentedHash, session.previous_hash);

    if (isPrevious) {
      const rotatedAgo = now - new Date(session.rotated_at || 0).getTime();

      // Two tabs refreshing at once: reject the loser but keep the session.
      if (rotatedAgo <= REFRESH_REUSE_GRACE_MS) {
        throw new AuthError(
          'Refresh token was just used. Retry with the latest token.',
          401,
          'refresh_in_flight'
        );
      }

      await revokeSession(sessionId, 'refresh_reuse_detected');

      logWarn('Refresh token reuse detected; session revoked', {
        sessionId,
        userId: String(session.user_id)
      });
    }

    throw new AuthError('Invalid refresh token.', 401, 'refresh_invalid');
  }

  const user = await User.findById(session.user_id)
    .select('_id email full_name role permissions is_active')
    .lean();

  if (!user || user.is_active !== true) {
    await revokeSession(sessionId, 'user_inactive');
    throw new AuthError('User not found or inactive.', 401, 'user_inactive');
  }

  const newSecret = randomSecret();

  // Compare-and-swap so only one concurrent request can rotate the token.
  const rotated = await Session.findOneAndUpdate(
    { _id: sessionId, refresh_hash: session.refresh_hash, revoked_at: null },
    {
      $set: {
        refresh_hash: sha256(newSecret),
        previous_hash: session.refresh_hash,
        rotated_at: new Date(now),
        last_used_at: new Date(now),
        expires_at: getSessionExpiry(now, session.absolute_expires_at),
        ...describeRequest(req)
      }
    },
    { new: true }
  ).lean();

  if (!rotated) {
    throw new AuthError(
      'Refresh token was just used. Retry with the latest token.',
      401,
      'refresh_in_flight'
    );
  }

  const result = buildTokenResponse(user, sessionId, `${sessionId}.${newSecret}`);

  if (AUTH_COOKIES && res) {
    result.csrf_token = setAuthCookies(res, result);
  }

  return result;
}

async function revokeSession(sessionId, reason = 'logout') {
  if (!isValidObjectId(String(sessionId))) {
    return false;
  }

  const result = await Session.updateOne(
    { _id: sessionId, revoked_at: null },
    { $set: { revoked_at: new Date(), revoked_reason: reason } }
  );

  return result.modifiedCount > 0;
}

/**
 * Revokes every session for a user. Without `exceptSessionId` it also invalidates
 * legacy session-less tokens (needs `tokens_valid_after` in the User schema).
 */
async function revokeAllSessions(userId, { exceptSessionId = null, reason = 'logout_all' } = {}) {
  const filter = { user_id: userId, revoked_at: null };

  if (exceptSessionId && isValidObjectId(String(exceptSessionId))) {
    filter._id = { $ne: exceptSessionId };
  }

  const result = await Session.updateMany(
    filter,
    { $set: { revoked_at: new Date(), revoked_reason: reason } }
  );

  if (!exceptSessionId) {
    await User.updateOne(
      { _id: userId },
      { $set: { tokens_valid_after: new Date() } }
    );
  }

  return result.modifiedCount;
}

async function listSessions(userId, currentSessionId = null) {
  const sessions = await Session.find({
    user_id: userId,
    revoked_at: null,
    expires_at: { $gt: new Date() }
  })
    .sort({ last_used_at: -1 })
    .select('_id user_agent ip created_at last_used_at expires_at')
    .lean();

  return sessions.map(session => ({
    id: String(session._id),
    user_agent: session.user_agent,
    ip: session.ip,
    created_at: session.created_at,
    last_used_at: session.last_used_at,
    expires_at: session.expires_at,
    current: currentSessionId ? String(session._id) === String(currentSessionId) : false
  }));
}

/* ==========================================================================
   Cookies
   ========================================================================== */

function setAuthCookies(res, tokens) {
  const csrfToken = randomSecret(24);
  const refreshMaxAge = REFRESH_TOKEN_TTL_DAYS * DAY_MS;

  const base = {
    secure: IS_PRODUCTION,
    sameSite: 'lax'
  };

  res.cookie(COOKIE_NAMES.access, tokens.access_token, {
    ...base,
    httpOnly: true,
    path: '/',
    maxAge: tokens.expires_in * 1000
  });

  res.cookie(COOKIE_NAMES.refresh, tokens.refresh_token, {
    ...base,
    httpOnly: true,
    path: '/api/auth',
    maxAge: refreshMaxAge
  });

  // Readable by the frontend so it can echo the value in X-CSRF-Token.
  res.cookie(COOKIE_NAMES.csrf, csrfToken, {
    ...base,
    httpOnly: false,
    path: '/',
    maxAge: refreshMaxAge
  });

  return csrfToken;
}

function clearAuthCookies(res) {
  const base = { secure: IS_PRODUCTION, sameSite: 'lax' };

  res.clearCookie(COOKIE_NAMES.access, { ...base, httpOnly: true, path: '/' });
  res.clearCookie(COOKIE_NAMES.refresh, { ...base, httpOnly: true, path: '/api/auth' });
  res.clearCookie(COOKIE_NAMES.csrf, { ...base, httpOnly: false, path: '/' });
}

/* ==========================================================================
   Authentication middleware
   ========================================================================== */

/**
 * Loads the user and checks the session and revocation state.
 * Returns { user } on success or { error } with a safe message.
 */
async function loadAuthenticatedUser(payload) {
  if (!isValidObjectId(payload.id)) {
    return { error: 'User not found or inactive.' };
  }

  const user = await User.findById(payload.id)
    .select('_id email full_name profile_image_url role permissions is_active tokens_valid_after')
    .lean();

  if (!user || user.is_active !== true) {
    return { error: 'User not found or inactive.' };
  }

  if (
    user.tokens_valid_after &&
    payload.iat * 1000 < new Date(user.tokens_valid_after).getTime()
  ) {
    return { error: 'Session has been revoked. Please sign in again.' };
  }

  if (payload.sid) {
    const session = await Session.findOne({
      _id: payload.sid,
      user_id: user._id,
      revoked_at: null,
      expires_at: { $gt: new Date() }
    })
      .select('_id')
      .lean();

    if (!session) {
      return { error: 'Session has been revoked. Please sign in again.' };
    }
  } else if (!ALLOW_LEGACY_TOKENS) {
    return { error: 'Please sign in again.' };
  }

  return { user };
}

/**
 * Runs the full check for one request. Throws AuthError / jwt errors on failure.
 * Returns null when no credentials were supplied.
 */
async function resolveAuthentication(req) {
  const credentials = extractToken(req);

  if (!credentials) {
    return null;
  }

  if (credentials.viaCookie && !passesCsrf(req)) {
    throw new AuthError('Invalid CSRF token.', 403, 'csrf_failed');
  }

  const payload = verifyToken(credentials.token);
  const { user, error } = await loadAuthenticatedUser(payload);

  if (!user) {
    throw new AuthError(error, 401, 'session_invalid');
  }

  return {
    user: getPublicUser(user, true),
    auth: {
      sessionId: payload.sid || null,
      viaCookie: credentials.viaCookie,
      issuedAt: payload.iat,
      legacy: !payload.sid
    }
  };
}

function respondWithAuthError(res, error) {
  if (error instanceof AuthError) {
    return res.status(error.status).json({ error: error.message });
  }

  if (error instanceof jwt.TokenExpiredError) {
    return res.status(401).json({ error: 'Access token has expired.' });
  }

  if (error instanceof jwt.JsonWebTokenError) {
    return res.status(401).json({ error: 'Invalid access token.' });
  }

  logError('Authentication failed', error);

  return res.status(500).json({ error: 'Authentication service unavailable.' });
}

async function authenticate(req, res, next) {
  try {
    const result = await resolveAuthentication(req);

    if (!result) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    req.user = result.user;
    req.auth = result.auth;

    return next();
  } catch (error) {
    return respondWithAuthError(res, error);
  }
}

/**
 * Optional authentication, explicit behaviour:
 *
 *  - no credentials          -> continue as a guest
 *  - valid credentials       -> req.user and req.auth are set
 *  - expired/invalid/revoked -> continue as a guest, req.authError is set
 *                               ('expired' | 'invalid' | 'revoked' | 'csrf' | 'error')
 *
 * Use optionalAuthStrict on public endpoints where a bad token should be rejected.
 */
function buildOptionalAuth({ strict }) {
  return async function optionalAuthMiddleware(req, res, next) {
    try {
      const result = await resolveAuthentication(req);

      if (result) {
        req.user = result.user;
        req.auth = result.auth;
      }

      return next();
    } catch (error) {
      if (strict) {
        return respondWithAuthError(res, error);
      }

      if (error instanceof jwt.TokenExpiredError) {
        req.authError = 'expired';
      } else if (error instanceof AuthError) {
        req.authError =
          error.code === 'csrf_failed' ? 'csrf' : 'revoked';
      } else if (error instanceof jwt.JsonWebTokenError) {
        req.authError = 'invalid';
      } else {
        req.authError = 'error';
        logError('Optional authentication failed', error);
      }

      return next();
    }
  };
}

const optionalAuth = buildOptionalAuth({ strict: false });
const optionalAuthStrict = buildOptionalAuth({ strict: true });

/* ==========================================================================
   Authorisation middleware
   ========================================================================== */

function requireRole(...roles) {
  const allowedRoles = roles.map(normalizeRole);

  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    const userRole = normalizeRole(req.user.role);

    if (!allowedRoles.includes(userRole)) {
      return res.status(403).json({
        error: 'You do not have permission to access this resource.'
      });
    }

    return next();
  };
}

/**
 * Owners and managers (PERMISSION_BYPASS_ROLES) pass every check.
 * Everyone else needs '*' or the specific permission.
 *
 * Staff used to bypass this check entirely. In "audit" mode they still pass but a
 * warning is logged; in "enforce" mode they receive 403.
 */
function requirePermission(permission) {
  const requiredPermission = String(permission || '').trim();

  if (!requiredPermission) {
    throw new Error('A permission name is required.');
  }

  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    const role = normalizeRole(req.user.role);

    if (PERMISSION_BYPASS_ROLES.includes(role)) {
      return next();
    }

    const permissions = normalizePermissions(req.user.permissions);

    if (
      permissions.includes('*') ||
      permissions.includes(requiredPermission)
    ) {
      return next();
    }

    if (STAFF_ROLES.includes(role) && PERMISSION_MODE === 'audit') {
      logWarn('AUDIT: staff lacks permission (allowed because PERMISSION_MODE=audit)', {
        userId: req.user.id,
        role,
        required_permission: requiredPermission,
        method: req.method,
        path: String(req.originalUrl || '').split('?')[0]
      });

      return next();
    }

    return res.status(403).json({
      error: 'You do not have permission to perform this action.',
      required_permission: requiredPermission
    });
  };
}

const requireStaff = requireRole(...STAFF_ROLES);
const requireManager = requireRole(...MANAGER_ROLES);
const requireOwner = requireRole('owner');

module.exports = {
  // Existing exports (unchanged names)
  signToken,
  verifyToken,

  authenticate,
  optionalAuth,

  requireRole,
  requirePermission,

  requireStaff,
  requireManager,
  requireOwner,

  JWT_SECRET,

  // Sessions, refresh rotation and revocation
  issueSession,
  refreshSession,
  revokeSession,
  revokeAllSessions,
  listSessions,

  // Cookies
  setAuthCookies,
  clearAuthCookies,
  parseCookies,
  passesCsrf,
  COOKIE_NAMES,

  // Optional auth, strict variant
  optionalAuthStrict,

  AuthError
};