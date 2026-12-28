'use strict';

const mongoose = require('mongoose');
const {
  Order,
  MpesaTransaction,
  PaymentLog
} = require('../models');

const {
  initiateSTKPush,
  normalizePhone
} = require('../services/kcbPaymentService');

const PROVIDER = 'KCB';
const LOCK_MINUTES = 10;

const PROMPT_ROLES = [
  'staff',
  'cashier',
  'manager',
  'owner'
];

function getUserId(req) {
  return req.user?.id || req.user?._id || null;
}

function getUserRole(req) {
  return String(req.user?.role || '').toLowerCase();
}

function isStaff(req) {
  return PROMPT_ROLES.includes(getUserRole(req));
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '{"error":"serialization_failed"}';
  }
}

async function writePaymentLog({
  orderId,
  eventType,
  status,
  requestPayload,
  responsePayload
}) {
  try {
    await PaymentLog.create({
      order_id: orderId || undefined,
      provider: PROVIDER,
      event_type: eventType,
      status,
      request_payload: requestPayload
        ? safeJson(requestPayload)
        : undefined,
      response_payload: responsePayload
        ? safeJson(responsePayload)
        : undefined
    });
  } catch (error) {
    console.error(
      '[KCB] Payment log write failed:',
      error.message
    );
  }
}

function createInvoiceNumber(order) {
  const prefix = String(
    process.env.KCB_INVOICE_PREFIX || '522533'
  ).trim();

  const reference = String(
    order.order_number || order._id
  ).replace(/[^a-zA-Z0-9]/g, '');

  if (!prefix) {
    throw new Error('KCB_INVOICE_PREFIX is not configured.');
  }

  // KCB specifies a maximum invoice number length of 30 characters.
  const availableLength = 30 - prefix.length - 1;

  if (availableLength < 1) {
    throw new Error('KCB invoice prefix is too long.');
  }

  return `${prefix}-${reference.slice(-availableLength)}`;
}

function getPublicError(error) {
  if (
    error.statusCode === 400 ||
    error.statusCode === 403 ||
    error.statusCode === 404 ||
    error.statusCode === 409
  ) {
    return error.message;
  }

  return 'Unable to start the KCB M-PESA payment. Please try again.';
}

async function releasePaymentLock(orderId, lockId) {
  if (!orderId || !lockId) return;

  try {
    await Order.updateOne(
      {
        _id: orderId,
        kcb_payment_lock_id: lockId
      },
      {
        $set: {
          kcb_payment_lock_id: null,
          kcb_payment_lock_expires_at: null
        }
      }
    );
  } catch (error) {
    console.error(
      '[KCB] Could not release payment lock:',
      error.message
    );
  }
}

exports.initiateStkPush = async (req, res) => {
  let order = null;
  let transaction = null;
  let lockId = null;
  let providerAccepted = false;

  try {
    const {
      orderId,
      phoneNumber
    } = req.body || {};

    if (
      !orderId ||
      !mongoose.Types.ObjectId.isValid(String(orderId))
    ) {
      return res.status(400).json({
        success: false,
        message: 'A valid order ID is required.'
      });
    }

    order = await Order.findById(orderId);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Order not found.'
      });
    }

    if (String(order.payment_status).toLowerCase() === 'paid') {
      return res.status(409).json({
        success: false,
        message: 'This order has already been paid.'
      });
    }

    if (
      ['cancelled', 'canceled'].includes(
        String(order.order_status || '').toLowerCase()
      )
    ) {
      return res.status(409).json({
        success: false,
        message: 'Cancelled orders cannot be paid.'
      });
    }

    if (
      String(order.payment_method || '').toLowerCase() !== 'mpesa'
    ) {
      return res.status(409).json({
        success: false,
        message: 'This order was not created with M-PESA as its payment method.'
      });
    }

    const staff = isStaff(req);
    const userId = getUserId(req);

    // Check ownership for registered customers.
    if (!staff && order.user_id) {
      if (
        !userId ||
        String(order.user_id) !== String(userId)
      ) {
        return res.status(403).json({
          success: false,
          message: 'You are not allowed to pay for this order.'
        });
      }
    }

    const phoneInput = phoneNumber || order.customer_phone;

    if (!phoneInput) {
      return res.status(400).json({
        success: false,
        message: 'A customer phone number is required.'
      });
    }

    let phone;

    try {
      phone = normalizePhone(phoneInput);
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: error.message || 'Enter a valid Kenyan phone number.'
      });
    }

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid Kenyan phone number.'
      });
    }

    // Guest customers must use the phone number saved on their order.
    if (!staff && !order.user_id) {
      if (!order.customer_phone) {
        return res.status(400).json({
          success: false,
          message: 'This guest order has no saved phone number.'
        });
      }

      let savedPhone;

      try {
        savedPhone = normalizePhone(order.customer_phone);
      } catch {
        return res.status(400).json({
          success: false,
          message: 'The saved guest phone number is invalid. Contact support.'
        });
      }

      if (phone !== savedPhone) {
        return res.status(403).json({
          success: false,
          message: 'The payment phone does not match the guest order phone.'
        });
      }
    }

    // Always charge the saved order total. Do not accept a client-supplied
    // amount that changes the order total during payment.
    const amount = Number(order.total_kes);

    if (
      !Number.isSafeInteger(amount) ||
      amount <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: 'The order has an invalid payment amount.'
      });
    }

    const cutoff = new Date(
      Date.now() - LOCK_MINUTES * 60 * 1000
    );

    const activeTransaction = await MpesaTransaction.findOne({
      order_id: order._id,
      provider: PROVIDER,
      status: {
        $in: ['initiated', 'pending', 'processing']
      },
      created_at: {
        $gte: cutoff
      }
    }).lean();

    if (activeTransaction) {
      return res.status(409).json({
        success: false,
        message: 'A KCB payment request is already being processed for this order. Check its status before trying again.',
        data: {
          transactionId: String(activeTransaction._id),
          status: activeTransaction.status
        }
      });
    }

    // Acquire a payment lock atomically.
    lockId = new mongoose.Types.ObjectId().toString();

    const now = new Date();
    const lockExpiry = new Date(
      now.getTime() + LOCK_MINUTES * 60 * 1000
    );

    const lockedOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        payment_status: {
          $in: ['pending', 'failed']
        },
        order_status: {
          $ne: 'cancelled'
        },
        $or: [
          { kcb_payment_lock_id: null },
          { kcb_payment_lock_id: { $exists: false } },
          { kcb_payment_lock_expires_at: { $lte: now } },
          { kcb_payment_lock_expires_at: null },
          { kcb_payment_lock_expires_at: { $exists: false } }
        ]
      },
      {
        $set: {
          kcb_payment_lock_id: lockId,
          kcb_payment_lock_expires_at: lockExpiry
        }
      },
      {
        new: true
      }
    );

    if (!lockedOrder) {
      return res.status(409).json({
        success: false,
        message: 'Another payment request is already active for this order.'
      });
    }

    order = lockedOrder;

    const invoiceNumber = createInvoiceNumber(order);

    // Create the local transaction before contacting KCB.
    transaction = await MpesaTransaction.create({
      order_id: order._id,
      provider: PROVIDER,
      phone,
      amount_kes: amount,
      account_reference: invoiceNumber,
      status: 'initiated'
    });

    await writePaymentLog({
      orderId: order._id,
      eventType: 'KCB_STK_INITIATED',
      status: 'initiated',
      requestPayload: {
        order_number: order.order_number,
        invoice_number: invoiceNumber,
        amount_kes: amount,
        phone
      }
    });

    // Send the request to KCB.
    const payment = await initiateSTKPush({
      phoneNumber: phone,
      amount,
      invoiceNumber,
      description: `Order ${String(order.order_number || order._id).slice(0, 20)}`
    });

    // The provider accepted the request. Any subsequent database error
    // must be treated as an uncertain payment, not an ordinary failure.
    providerAccepted = true;

    transaction.merchant_request_id =
      payment.merchantRequestId || null;

    transaction.checkout_request_id =
      payment.checkoutRequestId || null;

    transaction.status = 'pending';
    transaction.request_response =
      payment.rawResponse || payment;

    await transaction.save();

    const paymentReference =
      payment.checkoutRequestId ||
      payment.merchantRequestId ||
      null;

    await Order.updateOne(
      {
        _id: order._id,
        kcb_payment_lock_id: lockId
      },
      {
        $set: {
          payment_reference: paymentReference
        }
      }
    );

    await writePaymentLog({
      orderId: order._id,
      eventType: 'KCB_STK_ACCEPTED',
      status: 'pending',
      responsePayload: {
        merchantRequestId: payment.merchantRequestId || null,
        checkoutRequestId: payment.checkoutRequestId || null,
        responseCode: payment.responseCode || null,
        customerMessage: payment.customerMessage || null
      }
    });

    return res.status(202).json({
      success: true,
      message:
        payment.customerMessage ||
        'KCB accepted the request. Check your phone and enter your M-PESA PIN.',
      data: {
        orderId: String(order._id),
        orderNumber: order.order_number,
        transactionId: String(transaction._id),
        amount,
        phone,
        status: 'pending',
        merchantRequestId: payment.merchantRequestId || null,
        checkoutRequestId: payment.checkoutRequestId || null,
        paymentReference
      }
    });
  } catch (error) {
    console.error('[KCB STK PUSH ERROR]', {
      message: error.message,
      providerCode: error.providerCode || null,
      paymentOutcomeUnknown: Boolean(error.paymentOutcomeUnknown),
      orderId: order?._id ? String(order._id) : null,
      transactionId: transaction?._id
        ? String(transaction._id)
        : null
    });

    const outcomeUnknown =
      Boolean(error.paymentOutcomeUnknown) || providerAccepted;

    if (transaction) {
      try {
        if (outcomeUnknown) {
          // Keep pending. Never mark an uncertain provider request as failed.
          transaction.status = 'pending';
          transaction.result_description =
            'KCB payment outcome is uncertain. Reconcile before retrying.';
        } else {
          transaction.status = 'failed';
          transaction.result_description =
            error.message || 'KCB payment request failed.';
          transaction.completed_at = new Date();
        }

        await transaction.save();
      } catch (saveError) {
        console.error(
          '[KCB] Transaction update failed:',
          saveError.message
        );
      }
    }

    // Keep the lock when the provider may have received the request.
    if (!outcomeUnknown && order && lockId) {
      await releasePaymentLock(order._id, lockId);
    }

    await writePaymentLog({
      orderId: order?._id,
      eventType: outcomeUnknown
        ? 'KCB_STK_OUTCOME_UNKNOWN'
        : 'KCB_STK_FAILED',
      status: outcomeUnknown ? 'pending' : 'failed',
      responsePayload: {
        message: error.message,
        providerCode: error.providerCode || null
      }
    });

    if (outcomeUnknown) {
      return res.status(202).json({
        success: false,
        pending: true,
        message: 'The payment request may have reached KCB, but its result is not confirmed. Check the payment status before trying again.',
        transactionId: transaction?._id
          ? String(transaction._id)
          : null,
        status: 'pending'
      });
    }

    const statusCode = [
      400,
      403,
      404,
      409
    ].includes(error.statusCode)
      ? error.statusCode
      : 502;

    return res.status(statusCode).json({
      success: false,
      message: getPublicError(error),
      transactionId: transaction?._id
        ? String(transaction._id)
        : null
    });
  }
};