'use strict';

/**
 * New, additive endpoints. Mount under /api/auth, for example in routes/index.js:
 *
 *   router.use('/auth', require('./sessionRoutes'));
 *
 *   POST   /api/auth/refresh        exchange a refresh token for new tokens
 *   POST   /api/auth/logout         end the current session
 *   POST   /api/auth/logout-all     end every session for the signed-in user
 *   GET    /api/auth/sessions       list active sessions
 *   DELETE /api/auth/sessions/:id   end one session
 */

const express = require('express');

const {
  authenticate,
  optionalAuth,
  refreshSession,
  revokeSession,
  revokeAllSessions,
  listSessions,
  clearAuthCookies,
  parseCookies,
  passesCsrf,
  COOKIE_NAMES,
  AuthError
} = require('../middleware/auth');

const Session = require('../models/Session');

const router = express.Router();

function readRefreshToken(req) {
  if (typeof req.body?.refresh_token === 'string' && req.body.refresh_token) {
    return { token: req.body.refresh_token, viaCookie: false };
  }

  const cookieToken = parseCookies(req.headers.cookie)[COOKIE_NAMES.refresh];

  if (cookieToken) {
    return { token: cookieToken, viaCookie: true };
  }

  return null;
}

function sessionIdFromRefreshToken(token) {
  const id = String(token || '').split('.')[0];

  return /^[a-f\d]{24}$/i.test(id) ? id : null;
}

router.post('/refresh', async (req, res, next) => {
  try {
    const supplied = readRefreshToken(req);

    if (!supplied) {
      return res.status(401).json({ error: 'Refresh token required.' });
    }

    if (supplied.viaCookie && !passesCsrf(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token.' });
    }

    const tokens = await refreshSession(supplied.token, req, res);

    return res.status(200).json({ success: true, ...tokens });

  } catch (error) {
    if (error instanceof AuthError) {
      if (error.code !== 'refresh_in_flight') {
        clearAuthCookies(res);
      }

      return res.status(error.status).json({ error: error.message, code: error.code });
    }

    return next(error);
  }
});

router.post('/logout', optionalAuth, async (req, res, next) => {
  try {
    const supplied = readRefreshToken(req);

    // Works even when the access token has already expired.
    const sessionId =
      req.auth?.sessionId ||
      sessionIdFromRefreshToken(supplied?.token);

    if (sessionId) {
      await revokeSession(sessionId, 'logout');
    }

    clearAuthCookies(res);

    return res.status(200).json({ success: true });

  } catch (error) {
    return next(error);
  }
});

router.post('/logout-all', authenticate, async (req, res, next) => {
  try {
    const revoked = await revokeAllSessions(req.user.id, { reason: 'logout_all' });

    clearAuthCookies(res);

    return res.status(200).json({ success: true, revoked });

  } catch (error) {
    return next(error);
  }
});

router.get('/sessions', authenticate, async (req, res, next) => {
  try {
    const sessions = await listSessions(req.user.id, req.auth?.sessionId);

    return res.status(200).json({ success: true, sessions });

  } catch (error) {
    return next(error);
  }
});

router.delete('/sessions/:id', authenticate, async (req, res, next) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid session ID.' });
    }

    // Users can only end their own sessions.
    const owned = await Session.exists({
      _id: req.params.id,
      user_id: req.user.id
    });

    if (!owned) {
      return res.status(404).json({ error: 'Session not found.' });
    }

    await revokeSession(req.params.id, 'revoked_by_user');

    return res.status(200).json({ success: true });

  } catch (error) {
    return next(error);
  }
});

module.exports = router;
