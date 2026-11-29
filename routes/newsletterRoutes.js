
'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');

const {
  authenticate,
  requireStaff,
  requireManager
} = require('../middleware/auth');

const newsletterController = require('../controllers/newsletterController');

const router = express.Router();

/*
|--------------------------------------------------------------------------
| Rate Limiters
|--------------------------------------------------------------------------
*/

const subscribeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many subscription attempts. Please try again later.'
  }
});

/*
|--------------------------------------------------------------------------
| Public Newsletter Routes
|--------------------------------------------------------------------------
*/

// Subscribe to newsletter
router.post(
  '/subscribe',
  subscribeLimiter,
  newsletterController.subscribe
);

// Verify email subscription
router.get(
  '/verify',
  newsletterController.verifySubscription
);

// Display unsubscribe confirmation
router.get(
  '/unsubscribe',
  newsletterController.showUnsubscribe
);

// Process unsubscribe request
router.post(
  '/unsubscribe',
  newsletterController.unsubscribe
);

/*
|--------------------------------------------------------------------------
| Staff Newsletter Routes
|--------------------------------------------------------------------------
*/

// Get newsletter statistics
router.get(
  '/admin/stats',
  authenticate,
  requireStaff,
  newsletterController.getStats
);

// Get newsletter subscribers
router.get(
  '/admin/subscribers',
  authenticate,
  requireStaff,
  newsletterController.getSubscribers
);

// Get newsletter campaigns
router.get(
  '/admin/campaigns',
  authenticate,
  requireStaff,
  newsletterController.getCampaigns
);

/*
|--------------------------------------------------------------------------
| Manager / Owner Newsletter Routes
|--------------------------------------------------------------------------
*/

// Create a new newsletter campaign
router.post(
  '/admin/campaigns',
  authenticate,
  requireManager,
  newsletterController.createCampaign
);

// Send an existing newsletter campaign
router.post(
  '/admin/campaigns/:id/send',
  authenticate,
  requireManager,
  newsletterController.sendCampaign
);

/*
|--------------------------------------------------------------------------
| Export Router
|--------------------------------------------------------------------------
*/

module.exports = router;