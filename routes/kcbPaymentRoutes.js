'use strict';

const express = require('express');
const router = express.Router();

const kcbPaymentController = require(
  '../controllers/kcbPaymentController'
);

router.post(
  '/stk-push',
  kcbPaymentController.initiateStkPush
);

module.exports = router;