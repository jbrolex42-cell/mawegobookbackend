'use strict';

const express = require('express');

const router = express.Router();

const {
  Order,
  MpesaTransaction,
  PaymentLog
} = require('../models');

const orderController = require('../controllers/orderController');

const PROVIDER = 'KCB';

const CLAIMABLE_STATUSES = [
  'initiated',
  'pending'
];

const TERMINAL_STATUSES = [
  'success',
  'failed'
];

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '{"error":"serialization_failed"}';
  }
}

function normalizeString(value) {
  return typeof value === 'string'
    ? value.trim()
    : '';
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

  return /^254[17]\d{8}$/.test(phone)
    ? phone
    : null;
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
    if (item && typeof item.Name === 'string') {
      result[item.Name] = item.Value;
    }

    return result;
  }, {});
}

function getRequestIdentifiers(callback) {
  return {
    checkoutRequestId: normalizeString(
      callback?.CheckoutRequestID
    ),
    merchantRequestId: normalizeString(
      callback?.MerchantRequestID
    )
  };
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
      status: status || null,
      response_payload:
        payload !== undefined
          ? safeJson(payload)
          : undefined
    });
  } catch (error) {
    console.error(
      '[KCB CALLBACK] Payment log failed:',
      error.message
    );
  }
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

async function findKcbTransaction({
  checkoutRequestId,
  merchantRequestId
}) {
  if (checkoutRequestId && merchantRequestId) {
    const exactMatch = await MpesaTransaction.findOne({
      provider: PROVIDER,
      checkout_request_id: checkoutRequestId,
      merchant_request_id: merchantRequestId
    });

    if (exactMatch) {
      return exactMatch;
    }
  }

  if (merchantRequestId) {
    const merchantMatch = await MpesaTransaction.findOne({
      provider: PROVIDER,
      merchant_request_id: merchantRequestId
    });

    if (merchantMatch) {
      return merchantMatch;
    }
  }

  if (checkoutRequestId) {
    return MpesaTransaction.findOne({
      provider: PROVIDER,
      checkout_request_id: checkoutRequestId
    });
  }

  return null;
}

async function markTransactionForReview(
  transaction,
  reason,
  payload = {}
) {
  if (transaction) {

    transaction.status = 'pending';

    transaction.result_description = String(reason || '')
      .slice(0, 1000);

    transaction.callback_payload =
      transaction.callback_payload || payload;

    await transaction.save();
  }

  await writeLog({
    orderId: transaction?.order_id,
    eventType: 'KCB_CALLBACK_REQUIRES_REVIEW',
    status: 'review_required',
    payload: {
      transactionId: transaction?._id
        ? String(transaction._id)
        : null,
      reason,
      ...payload
    }
  });
}

async function claimTransaction(transaction, callback, reqBody) {
  return MpesaTransaction.findOneAndUpdate(
    {
      _id: transaction._id,
      provider: PROVIDER,
      status: {
        $in: CLAIMABLE_STATUSES
      }
    },
    {
      $set: {
        status: 'processing',
        callback_payload: reqBody,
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
}

router.post('/cb', async (req, res) => {
  let transaction = null;

  let checkoutRequestId = '';
  let merchantRequestId = '';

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

      return reject(
        res,
        400,
        'Invalid callback payload.'
      );
    }

    ({
      checkoutRequestId,
      merchantRequestId
    } = getRequestIdentifiers(callback));

    if (!checkoutRequestId && !merchantRequestId) {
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

    transaction = await findKcbTransaction({
      checkoutRequestId,
      merchantRequestId
    });

    if (!transaction) {
      await writeLog({
        eventType: 'KCB_CALLBACK_UNKNOWN',
        status: 'not_found',
        payload: {
          checkoutRequestId,
          merchantRequestId
        }
      });

      return acknowledge(
        res,
        'Callback acknowledged. No matching transaction found.'
      );
    }

    if (TERMINAL_STATUSES.includes(transaction.status)) {
      await writeLog({
        orderId: transaction.order_id,
        eventType: 'KCB_CALLBACK_DUPLICATE',
        status: 'duplicate',
        payload: {
          checkoutRequestId,
          merchantRequestId,
          transactionId: String(transaction._id),
          transactionStatus: transaction.status
        }
      });

      return acknowledge(
        res,
        'Callback already processed.'
      );
    }

    const claimed = await claimTransaction(
      transaction,
      callback,
      req.body
    );

    if (!claimed) {
      return acknowledge(
        res,
        'Callback already received or being processed.'
      );
    }

    transaction = claimed;

    const resultCode = Number(callback.ResultCode);

    if (!Number.isInteger(resultCode)) {
      await markTransactionForReview(
        transaction,
        'Invalid callback result code.',
        {
          callback
        }
      );

      return acknowledge(
        res,
        'Callback received and flagged for review.'
      );
    }


    if (resultCode !== 0) {
      transaction.status = 'failed';
      transaction.completed_at = new Date();
      transaction.result_code = resultCode;

      transaction.result_description = String(
        callback.ResultDesc || 'Payment failed.'
      ).slice(0, 1000);

      transaction.callback_payload = req.body;

      await transaction.save();

      const anotherActiveTransaction =
        await MpesaTransaction.findOne({
          _id: {
            $ne: transaction._id
          },
          order_id: transaction.order_id,
          provider: PROVIDER,
          status: {
            $in: CLAIMABLE_STATUSES
          }
        });

      if (!anotherActiveTransaction) {
        await Order.updateOne(
          {
            _id: transaction.order_id,
            payment_status: 'pending'
          },
          {
            $set: {
              payment_status: 'failed'
            }
          }
        );
      }

      await clearOrderPaymentLock(transaction.order_id);

      await writeLog({
        orderId: transaction.order_id,
        eventType: 'KCB_PAYMENT_FAILED',
        status: 'failed',
        payload: {
          checkoutRequestId,
          merchantRequestId,
          resultCode,
          resultDescription:
            transaction.result_description
        }
      });

      return acknowledge(
        res,
        'Payment failure callback processed.'
      );
    }

    const metadata = getCallbackMetadata(callback);

    const callbackAmount = Number(metadata.Amount);

    const callbackPhone = normalizePhone(
      metadata.PhoneNumber
    );

    const receipt = normalizeString(
      metadata.MpesaReceiptNumber
    );

    const expectedAmount = Number(
      transaction.amount_kes
    );

    if (
      !Number.isSafeInteger(callbackAmount) ||
      callbackAmount <= 0
    ) {
      await markTransactionForReview(
        transaction,
        'Successful callback has an invalid amount.',
        {
          callback,
          metadata
        }
      );

      return acknowledge(
        res,
        'Payment received and flagged for review.'
      );
    }

    if (
      !Number.isSafeInteger(expectedAmount) ||
      expectedAmount <= 0 ||
      callbackAmount !== expectedAmount
    ) {
      await markTransactionForReview(
        transaction,
        'Callback amount does not match the saved KCB transaction.',
        {
          expectedAmount,
          callbackAmount,
          callback
        }
      );

      return acknowledge(
        res,
        'Payment received and flagged for reconciliation.'
      );
    }

    if (!callbackPhone) {
      await markTransactionForReview(
        transaction,
        'Callback contains an invalid phone number.',
        {
          callback
        }
      );

      return acknowledge(
        res,
        'Payment received and flagged for reconciliation.'
      );
    }

    if (
      callbackPhone !== normalizePhone(transaction.phone)
    ) {
      await markTransactionForReview(
        transaction,
        'Callback phone number does not match the saved transaction.',
        {
          expectedPhone: transaction.phone,
          callbackPhone,
          callback
        }
      );

      return acknowledge(
        res,
        'Payment received and flagged for reconciliation.'
      );
    }

    if (!receipt || receipt.length > 100) {
      await markTransactionForReview(
        transaction,
        'Successful callback is missing a valid M-Pesa receipt.',
        {
          callback
        }
      );

      return acknowledge(
        res,
        'Payment received and flagged for reconciliation.'
      );
    }

    /*
     * Check whether the receipt was already used by another
     * KCB transaction.
     */
    const existingReceipt = await MpesaTransaction.findOne({
      _id: {
        $ne: transaction._id
      },
      provider: PROVIDER,
      mpesa_receipt: receipt
    }).select('_id order_id status');

    if (existingReceipt) {
      await markTransactionForReview(
        transaction,
        'M-Pesa receipt is already associated with another KCB transaction.',
        {
          receipt,
          existingTransactionId: String(existingReceipt._id),
          existingOrderId: String(existingReceipt.order_id)
        }
      );

      return acknowledge(
        res,
        'Duplicate receipt flagged for reconciliation.'
      );
    }

    const order = await Order.findById(
      transaction.order_id
    );

    if (!order) {
      await markTransactionForReview(
        transaction,
        'Payment transaction references an order that does not exist.',
        {
          receipt,
          callbackAmount
        }
      );

      return acknowledge(
        res,
        'Payment received and flagged for reconciliation.'
      );
    }

    const orderAmount = Number(order.total_kes);

    if (
      !Number.isSafeInteger(orderAmount) ||
      orderAmount !== callbackAmount
    ) {
      await markTransactionForReview(
        transaction,
        'Callback amount does not match the current order total.',
        {
          receipt,
          callbackAmount,
          orderAmount
        }
      );

      return acknowledge(
        res,
        'Payment received and flagged for reconciliation.'
      );
    }

    /*
     * A successful payment for a cancelled order must be
     * reviewed rather than silently applied.
     */
    if (order.order_status === 'cancelled') {
      await markTransactionForReview(
        transaction,
        'Successful payment received for a cancelled order.',
        {
          checkoutRequestId,
          merchantRequestId,
          receipt,
          amount: callbackAmount
        }
      );

      await clearOrderPaymentLock(order._id);

      return acknowledge(
        res,
        'Payment received for a cancelled order and flagged for review.'
      );
    }

    /*
     * Handle an order that was already paid.
     */
    if (order.payment_status === 'paid') {
      const savedReference = normalizeString(
        order.payment_reference
      );

      const sameReference =
        Boolean(checkoutRequestId) &&
        savedReference === checkoutRequestId;

      const sameMerchantReference =
        Boolean(merchantRequestId) &&
        savedReference === merchantRequestId;

      const sameReceipt =
        normalizeString(order.mpesa_receipt) === receipt;

      if (
        sameReference ||
        sameMerchantReference ||
        sameReceipt
      ) {
        transaction.status = 'success';
        transaction.mpesa_receipt = receipt;
        transaction.completed_at =
          transaction.completed_at || new Date();

        transaction.result_code = 0;

        transaction.result_description =
          'Payment already applied to this order.';

        transaction.callback_payload = req.body;

        await transaction.save();

        await clearOrderPaymentLock(order._id);

        await writeLog({
          orderId: order._id,
          eventType: 'KCB_PAYMENT_RECONCILED',
          status: 'success',
          payload: {
            checkoutRequestId,
            merchantRequestId,
            receipt,
            amount: callbackAmount
          }
        });

        return acknowledge(
          res,
          'Payment reconciled.'
        );
      }

      await markTransactionForReview(
        transaction,
        'Order is already paid using a different payment reference. Possible duplicate customer charge.',
        {
          checkoutRequestId,
          merchantRequestId,
          receipt,
          amount: callbackAmount,
          existingOrderReceipt: order.mpesa_receipt || null,
          existingPaymentReference:
            order.payment_reference || null
        }
      );

      await clearOrderPaymentLock(order._id);

      return acknowledge(
        res,
        'Additional successful payment flagged for reconciliation.'
      );
    }

    /*
     * Apply payment using the existing order payment workflow.
     */
    if (typeof orderController.markPaid !== 'function') {
      throw new Error(
        'orderController.markPaid is not available.'
      );
    }

    const paymentReference =
      checkoutRequestId || merchantRequestId;

    try {
      await orderController.markPaid(order._id, {
        mpesa_receipt: receipt,
        payment_reference: paymentReference
      });
    } catch (paymentError) {
      /*
       * Check whether markPaid saved the payment before
       * a later operation failed.
       */
      const refreshedOrder = await Order.findById(order._id);

      if (
        refreshedOrder?.payment_status === 'paid' &&
        normalizeString(refreshedOrder.mpesa_receipt) === receipt
      ) {
        transaction.status = 'success';
        transaction.mpesa_receipt = receipt;
        transaction.completed_at = new Date();
        transaction.result_code = 0;

        transaction.result_description =
          'Payment applied. A post-payment operation requires investigation.';

        transaction.callback_payload = req.body;

        await transaction.save();

        await clearOrderPaymentLock(order._id);

        await writeLog({
          orderId: order._id,
          eventType: 'KCB_PAYMENT_APPLIED_POST_PROCESSING_ERROR',
          status: 'success',
          payload: {
            receipt,
            error: paymentError.message || null
          }
        });

        return acknowledge(
          res,
          'Payment applied. Post-payment processing requires review.'
        );
      }

      throw paymentError;
    }

    /*
     * Confirm that markPaid actually updated the order.
     */
    const updatedOrder = await Order.findById(order._id)
      .select(
        'payment_status payment_reference mpesa_receipt'
      );

    if (
      !updatedOrder ||
      updatedOrder.payment_status !== 'paid' ||
      normalizeString(updatedOrder.mpesa_receipt) !== receipt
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
      callback.ResultDesc || 'Payment successful.'
    ).slice(0, 1000);

    transaction.callback_payload = req.body;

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

    return acknowledge(
      res,
      'Successful payment callback processed.'
    );
  } catch (error) {
    console.error(
      '[KCB CALLBACK PROCESSING ERROR]',
      {
        message: error.message,
        transactionId: transaction?._id
          ? String(transaction._id)
          : null
      }
    );

    if (transaction) {
      try {
        await markTransactionForReview(
          transaction,
          error.message || 'Callback processing failed.',
          {
            checkoutRequestId,
            merchantRequestId
          }
        );
      } catch (saveError) {
        console.error(
          '[KCB CALLBACK] Could not save review status:',
          saveError.message
        );
      }
    } else {
      await writeLog({
        eventType: 'KCB_CALLBACK_PROCESSING_ERROR',
        status: 'error',
        payload: {
          message: error.message || null,
          checkoutRequestId,
          merchantRequestId
        }
      });
    }

    /*
     * Return HTTP 200 after preserving the callback for review.
     * This prevents repeated provider deliveries from repeatedly
     * applying an uncertain payment.
     */
    return acknowledge(
      res,
      'Callback received. Payment status requires reconciliation.'
    );
  }
});

module.exports = router;