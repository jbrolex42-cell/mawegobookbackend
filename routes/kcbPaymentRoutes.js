'use strict';

const express = require('express');
const crypto = require('crypto');

const router = express.Router();

const {
  Order,
  MpesaTransaction,
  PaymentLog
} = require('../models');

const {
  initiateSTKPush,
  normalizePhone
} = require('../services/kcbPaymentService');

const LOCK_MINUTES = 10;
const PROMPT_ROLES = ['staff', 'cashier', 'manager', 'owner'];
const PRICE_ROLES = ['manager', 'owner'];

function getUserId(req) {
  return req.user?.id || req.user?._id || null;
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
      provider: 'KCB',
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
    console.error('[KCB] Payment log write failed:', error.message);
  }
}

function publicError(error) {
  if (error.statusCode === 400) {
    return error.message;
  }

  return 'Unable to start the M-PESA payment. Please try again.';
}

router.post('/stk-push', async (req, res) => {
  let order = null;
  let transaction = null;
  let lockId = null;
  let providerAccepted = false;

  try {
    const { orderId, phoneNumber, amount: requested } = req.body || {};
    const isStaff = PROMPT_ROLES.includes(req.user?.role);

    if (!orderId || !/^[a-f\d]{24}$/i.test(String(orderId))) {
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

    if (order.payment_status === 'paid') {
      return res.status(409).json({
        success: false,
        message: 'This order has already been paid.'
      });
    }

    if (order.order_status === 'cancelled') {
      return res.status(409).json({
        success: false,
        message: 'Cancelled orders cannot be paid.'
      });
    }

    if (order.payment_method !== 'mpesa') {
      return res.status(409).json({
        success: false,
        message: 'This order was not created with M-PESA as its payment method.'
      });
    }

    const userId = getUserId(req);

    if (!isStaff && order.user_id) {
      if (
        !userId ||
        String(order.user_id) !== String(userId)
      ) {
        return res.status(403).json({
          success: false,
          message: 'You are not allowed to pay for this order.'
        });
      }
    } else if (!isStaff) {
      let suppliedPhone;

      try {
        suppliedPhone = normalizePhone(
          phoneNumber || order.customer_phone
        );
      } catch (error) {
        return res.status(400).json({
          success: false,
          message: error.message
        });
      }

      if (
        suppliedPhone !== normalizePhone(order.customer_phone)
      ) {
        return res.status(403).json({
          success: false,
          message: 'The payment phone does not match the guest order phone.'
        });
      }
    }

    const phone = normalizePhone(
      phoneNumber || order.customer_phone
    );

    const orderTotal = Number(order.total_kes);
    let amount = orderTotal;

    if (requested !== undefined && Number(requested) !== orderTotal) {
      if (!PRICE_ROLES.includes(req.user?.role)) {
        return res.status(403).json({
          success: false,
          message: 'Only a manager or owner can change the amount.'
        });
      }
      amount = Number(requested);
    }

    if (
      !Number.isSafeInteger(amount) ||
      amount <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: 'The order has an invalid payment amount.'
      });
    }

    // An existing live request must finish before another is created.
    const activeTransaction = await MpesaTransaction.findOne({
      order_id: order._id,
      provider: 'KCB',
      status: {
        $in: ['initiated', 'pending', 'processing']
      },
      created_at: {
        $gte: new Date(Date.now() - LOCK_MINUTES * 60 * 1000)
      }
    }).lean();

    if (activeTransaction) {
      return res.status(409).json({
        success: false,
        message: 'A payment request is already being processed for this order.',
        data: {
          status: activeTransaction.status
        }
      });
    }

    lockId = crypto.randomUUID();

    const lockedOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        payment_status: { $in: ['pending', 'failed'] },
        order_status: { $ne: 'cancelled' },
        $or: [
          { kcb_payment_lock_id: null },
          { kcb_payment_lock_id: { $exists: false } },
          { kcb_payment_lock_expires_at: { $lte: new Date() } }
        ]
      },
      {
        $set: {
          kcb_payment_lock_id: lockId,
          kcb_payment_lock_expires_at: new Date(
            Date.now() + LOCK_MINUTES * 60 * 1000
          )
        }
      },
      { new: true }
    );

    if (!lockedOrder) {
      return res.status(409).json({
        success: false,
        message: 'Another payment request is already active for this order.'
      });
    }

    order = lockedOrder;

      if (amount !== orderTotal) {
      await Order.updateOne(
        { _id: order._id, kcb_payment_lock_id: lockId },
        { $set: { total_kes: amount } }
      );
      await writePaymentLog({
        orderId: order._id,
        eventType: 'KCB_AMOUNT_CHANGED',
        status: 'initiated',
        requestPayload: {
          from: orderTotal,
          to: amount,
          by: String(getUserId(req))
        }
      });
    }

    transaction = await MpesaTransaction.create({
      order_id: order._id,
      provider: 'KCB',
      phone,
      amount_kes: amount,
      account_reference: order.order_number,
      status: 'initiated'
    });

    await writePaymentLog({
      orderId: order._id,
      eventType: 'KCB_STK_INITIATED',
      status: 'initiated',
      requestPayload: {
        order_number: order.order_number,
        amount_kes: amount,
        phone
      }
    });

    const payment = await initiateSTKPush({
      phoneNumber: phone,
      amount,
      invoiceNumber: order.order_number,
      description: `Order ${order.order_number}`
    });

    providerAccepted = true;

    transaction.merchant_request_id =
      payment.merchantRequestId;

    transaction.checkout_request_id =
      payment.checkoutRequestId;

    transaction.status = 'pending';

    transaction.request_response = payment.rawResponse;

    await transaction.save();

    await Order.updateOne(
      {
        _id: order._id,
        kcb_payment_lock_id: lockId
      },
      {
        $set: {
          payment_reference: payment.checkoutRequestId
        }
      }
    );

    await writePaymentLog({
      orderId: order._id,
      eventType: 'KCB_STK_ACCEPTED',
      status: 'pending',
      responsePayload: {
        merchantRequestId: payment.merchantRequestId,
        checkoutRequestId: payment.checkoutRequestId,
        responseCode: payment.responseCode
      }
    });

    return res.status(202).json({
      success: true,
      message:
        payment.customerMessage ||
        'Payment request sent. Check your phone and enter your M-PESA PIN.',
      data: {
        orderId: String(order._id),
        orderNumber: order.order_number,
        amount: payment.amount,
        phone: payment.phoneNumber,
        status: 'pending',
        merchantRequestId: payment.merchantRequestId,
        checkoutRequestId: payment.checkoutRequestId
      }
    });
  } catch (error) {
    console.error('[KCB STK PUSH ERROR]', {
      message: error.message,
      providerCode: error.providerCode
    });

    const outcomeUnknown =
      Boolean(error.paymentOutcomeUnknown) || providerAccepted;

    if (transaction && !outcomeUnknown) {
      try {
        transaction.status = 'failed';
        transaction.result_description = error.message;
        transaction.completed_at = new Date();
        await transaction.save();
      } catch (saveError) {
        console.error(
          '[KCB] Could not update failed transaction:',
          saveError.message
        );
      }
    }

    if (order && lockId && !outcomeUnknown) {
      await Order.updateOne(
        {
          _id: order._id,
          kcb_payment_lock_id: lockId
        },
        {
          $set: {
            kcb_payment_lock_id: null,
            kcb_payment_lock_expires_at: null
          }
        }
      ).catch((saveError) => {
        console.error(
          '[KCB] Could not release payment lock:',
          saveError.message
        );
      });
    }

    await writePaymentLog({
      orderId: order?._id,
      eventType: 'KCB_STK_FAILED',
      status: 'failed',
      responsePayload: {
        message: error.message,
        providerCode: error.providerCode || null
      }
    });

    const statusCode =
      error.statusCode === 400 ? 400 : 502;

    return res.status(statusCode).json({
      success: false,
      message: outcomeUnknown
        ? 'The prompt may have been sent. Check the phone before trying again.'
        : publicError(error)
    });
  }
});

module.exports = router;