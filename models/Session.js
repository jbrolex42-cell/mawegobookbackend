'use strict';

const mongoose = require('mongoose');

/**
 * One document per login session.
 * The refresh token is "<sessionId>.<secret>"; only a SHA-256 hash of the secret is stored.
 */
const sessionSchema = new mongoose.Schema(
  {
    user_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true
    },

    refresh_hash: { type: String, required: true },
    previous_hash: { type: String, default: null },
    rotated_at: { type: Date, default: null },

    user_agent: { type: String, default: '' },
    ip: { type: String, default: '' },

    created_at: { type: Date, default: Date.now },
    last_used_at: { type: Date, default: Date.now },

    // Sliding expiry (extended on every refresh) and a hard cap.
    expires_at: { type: Date, required: true },
    absolute_expires_at: { type: Date, required: true },

    revoked_at: { type: Date, default: null },
    revoked_reason: { type: String, default: null }
  },
  { versionKey: false }
);

sessionSchema.index({ user_id: 1, revoked_at: 1, expires_at: -1 });

// MongoDB removes a session document 7 days after it expires.
sessionSchema.index({ expires_at: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

module.exports =
  mongoose.models.Session || mongoose.model('Session', sessionSchema);
