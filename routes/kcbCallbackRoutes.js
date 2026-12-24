'use strict';

const express = require('express');
const crypto = require('crypto');

const router = express.Router();

const {
  Order,
  MpesaTransaction,
  PaymentLog
} = require('../models');

const orderController = require('../controllers/orderController');

const PROVIDER = 'KCB';
const TERMINAL_STATUSES = ['success', 'failed'];
const CLAIMABLE_STATUSES = ['initiated', 'pending'];

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '{"error":"serialization_failed"}';
  }
}

function constantTimeEqual(valueA, valueB) {
  const a = Buffer.from(String(valueA || ''), 'utf8');
  const b = Buffer.from(String(valueB || ''), 'utf8');

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normalizePhone(value) {
  let phone = String(value || '')
    .trim()
    .replace(/[^\d+]/g, '');

  if (phone.startsWith('+')) {
    phone = phone.slice(1);
  }

  if (phone.startsWith('00254')) {
    phone = phone.slice(2);
  }

  if (/^0[17]\d{8}$/.test(phone)) {
    phone = `254${phone.slice(1)}`;
  } else if (/^[17]\d{8}$/.test(phone)) {
    phone = `254${phone}`;
  }

  return /^254[17]\d{8}$/.test(phone) ? phone : null;
}

function getStkCallback(body) {
  return (
    body?.Body?.stkCallback ||
    body?.stkCallback ||
    null
  );
}

function getCallbackMetadata(callback) {
  const items = callback?.CallbackMetadata?.Item;

  if (!Array.isArray(items)) {
    return {};
  }

  return items.reduce((result, item) => {
    if (item && item.Name) {
      result[String(item.Name)] = item.Value;
    }

    return result;
  }, {});
}

function getRequestIdentifiers(callback) {
  return {
    checkoutRequestId: String(
      callback?.CheckoutRequestID || ''
    ).trim(),

    merchantRequestId: String(
      callback?.MerchantRequestID || ''
    ).trim()
  };
}

async function writeLog({
  orderId,
  eventType,
  status,
  payload
}) {
  try {
    await PaymentLog.create({
      order_id: orderId || undefined,
      provider: PROVIDER,
      event_type: eventType,
      status,
      response_payload: payload
        ? safeJson(payload)
        : undefined
    });
  } catch (error) {

    console.error('[KCB CALLBACK] Payment log failed:', error.message);
  }
}

function acknowledge(res, message = 'Callback received.') {
  return res.status(200).json({
    success: true,
    message
  });
}

function reject(res, statusCode, message) {
  return res.status(statusCode).json({
    success: false,
    message
  });
}

async function clearOrderPaymentLock(orderId) {
  try {
    await Order.updateOne(
      { _id: orderId },
      {
        $set: {
          kcb_payment_lock_id: null,
          kcb_payment_lock_expires_at: null
        }
      }
    );
  } catch (error) {
    console.error(
      '[KCB CALLBACK] Could not clear payment lock:',
      error.message
    );
  }
}

async function markTransactionForReview(transaction, reason, payload) {
  await writeLog({
    orderId: transaction?.order_id,
    eventType: 'KCB_CALLBACK_REQUIRES_REVIEW',
    status: 'processing',
    payload: {
      transactionId: String(transaction?._id || ''),
      reason,
      ...payload
    }
  });
}

router.post('/callback/:callbackToken', async (req, res) => {
  const configuredToken = String(
    process.env.KCB_CALLBACK_TOKEN || ''
  );

  const suppliedToken = String(
    req.params.callbackToken || ''
  );

  if (
    configuredToken.length < 32 ||
    !constantTimeEqual(suppliedToken, configuredToken)
  ) {
    return reject(res, 404, 'Not found.');
  }

  let transaction = null;

  try {
    const callback = getStkCallback(req.body);

    if (!callback || typeof callback !== 'object') {
      await writeLog({
        eventType: 'KCB_CALLBACK_INVALID',
        status: 'rejected',
        payload: {
          reason: 'Missing or invalid STK callback object'
        }
      });

      return reject(res, 400, 'Invalid callback payload.');
    }

    const {
      checkoutRequestId,
      merchantRequestId
    } = getRequestIdentifiers(callback);

    if (!checkoutRequestId || !merchantRequestId) {
      await writeLog({
        eventType: 'KCB_CALLBACK_INVALID',
        status: 'rejected',
        payload: {
          reason: 'Missing payment request identifiers'
        }
      });

      return reject(
        res,
        400,
        'Missing payment request identifiers.'
      );
    }

    transaction = await MpesaTransaction.findOne({
      provider: PROVIDER,
      checkout_request_id: checkoutRequestId,
      merchant_request_id: merchantRequestId
    });

    if (!transaction) {
      await writeLog({
        eventType: 'KCB_CALLBACK_UNKNOWN',
        status: 'rejected',
        payload: {
          checkoutRequestId,
          merchantRequestId
        }
      });

      return acknowledge(res);
    }

    if (TERMINAL_STATUSES.includes(transaction.status)) {
      return acknowledge(res, 'Callback already processed.');
    }

    const claimed = await MpesaTransaction.findOneAndUpdate(
      {
        _id: transaction._id,
        provider: PROVIDER,
        status: { $in: CLAIMABLE_STATUSES }
      },
      {
        $set: {
          status: 'processing',
          callback_payload: req.body,
          result_code: callback.ResultCode,
          result_description: String(
            callback.ResultDesc || ''
          ).slice(0, 1000)
        }
      },
      {
        new: true,
        runValidators: true
      }
    );

    if (!claimed) {

      return acknowledge(res, 'Callback already received.');
    }

    transaction = claimed;

    const order = await Order.findById(transaction.order_id);

    if (!order) {
      throw new Error(
        'The payment transaction references an order that does not exist.'
      );
    }

    const resultCode = Number(callback.ResultCode);

    if (!Number.isInteger(resultCode)) {
      throw new Error('Invalid callback result code.');
    }

    if (resultCode !== 0) {
      transaction.status = 'failed';
      transaction.completed_at = new Date();
      transaction.result_code = resultCode;
      transaction.result_description = String(
        callback.ResultDesc || 'Payment failed'
      ).slice(0, 1000);

      await transaction.save();

      await clearOrderPaymentLock(order._id);

      await writeLog({
        orderId: order._id,
        eventType: 'KCB_PAYMENT_FAILED',
        status: 'failed',
        payload: {
          checkoutRequestId,
          merchantRequestId,
          resultCode,
          resultDescription: transaction.result_description
        }
      });

      return acknowledge(res, 'Payment failure callback processed.');
    }

    const metadata = getCallbackMetadata(callback);

    const callbackAmount = Number(metadata.Amount);
    const callbackPhone = normalizePhone(metadata.PhoneNumber);
    const receipt = String(
      metadata.MpesaReceiptNumber || ''
    ).trim();

    const expectedAmount = Number(transaction.amount_kes);
    const orderAmount = Number(order.total_kes);

    if (
      !Number.isSafeInteger(callbackAmount) ||
      callbackAmount <= 0
    ) {
      throw new Error('Successful callback has an invalid amount.');
    }

    if (
      !Number.isSafeInteger(expectedAmount) ||
      expectedAmount <= 0 ||
      callbackAmount !== expectedAmount
    ) {
      throw new Error(
        'Callback amount does not match the saved KCB transaction.'
      );
    }

    if (
      !Number.isSafeInteger(orderAmount) ||
      callbackAmount !== orderAmount
    ) {
      throw new Error(
        'Callback amount does not match the order total.'
      );
    }

    if (!callbackPhone) {
      throw new Error('Callback contains an invalid phone number.');
    }

    if (
      callbackPhone !== normalizePhone(transaction.phone)
    ) {
      throw new Error(
        'Callback phone number does not match the saved transaction.'
      );
    }

    if (!receipt || receipt.length > 100) {
      throw new Error(
        'Successful callback is missing a valid M-PESA receipt.'
      );
    }

    if (order.order_status === 'cancelled') {
      await markTransactionForReview(
        transaction,
        'Successful payment received for a cancelled order.',
        {
          checkoutRequestId,
          receipt,
          amount: callbackAmount
        }
      );

      return acknowledge(
        res,
        'Payment received and requires manual reconciliation.'
      );
    }

    if (order.payment_status === 'paid') {
      const samePayment =
        String(order.payment_reference || '') === checkoutRequestId ||
        String(order.mpesa_receipt || '') === receipt;

      if (samePayment) {
        transaction.status = 'success';
        transaction.mpesa_receipt = receipt;
        transaction.completed_at = new Date();
        transaction.result_code = 0;
        transaction.result_description = String(
          callback.ResultDesc || 'Payment successful'
        ).slice(0, 1000);

        await transaction.save();
        await clearOrderPaymentLock(order._id);

        await writeLog({
          orderId: order._id,
          eventType: 'KCB_PAYMENT_RECONCILED',
          status: 'success',
          payload: {
            checkoutRequestId,
            receipt,
            amount: callbackAmount
          }
        });

        return acknowledge(res, 'Payment reconciled.');
      }

      await markTransactionForReview(
        transaction,
        'Order is already paid using a different payment reference.',
        {
          checkoutRequestId,
          receipt,
          amount: callbackAmount
        }
      );

      return acknowledge(
        res,
        'Payment received and requires manual reconciliation.'
      );
    }

    await orderController.markPaid(order._id, {
      mpesa_receipt: receipt,
      payment_reference: checkoutRequestId
    });

    const updatedOrder = await Order.findById(order._id)
      .select('payment_status payment_reference mpesa_receipt');

    if (
      !updatedOrder ||
      updatedOrder.payment_status !== 'paid'
    ) {
      throw new Error(
        'Order payment workflow did not confirm the order as paid.'
      );
    }

    transaction.status = 'success';
    transaction.mpesa_receipt = receipt;
    transaction.completed_at = new Date();
    transaction.result_code = 0;
    transaction.result_description = String(
      callback.ResultDesc || 'Payment successful'
    ).slice(0, 1000);

    await transaction.save();

    await clearOrderPaymentLock(order._id);

    await writeLog({
      orderId: order._id,
      eventType: 'KCB_PAYMENT_SUCCESS',
      status: 'success',
      payload: {
        checkoutRequestId,
        merchantRequestId,
        receipt,
        amount: callbackAmount,
        phone: callbackPhone
      }
    });

    return acknowledge(res, 'Successful payment callback processed.');
  } catch (error) {
    console.error('[KCB CALLBACK PROCESSING ERROR]', {
      message: error.message,
      transactionId: transaction?._id
        ? String(transaction._id)
        : undefined
    });

    if (transaction) {
  
      await markTransactionForReview(
        transaction,
        error.message,
        {}
      );
    } else {
      await writeLog({
        eventType: 'KCB_CALLBACK_PROCESSING_ERROR',
        status: 'error',
        payload: {
          message: error.message
        }
      });
    }

    return reject(
      res,
      500,
      'Callback processing failed and requires reconciliation.'
    );
  }
});

module.exports = router;