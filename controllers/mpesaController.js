'use strict';

const mongoose = require('mongoose');

const {
  Order,
  MpesaTransaction,
  PaymentLog
} = require('../models');

const mpesaService = require('../services/mpesaService');
const orderController = require('./orderController');

const PROVIDER = 'mpesa';

const ACTIVE_STATUSES = [
  'initiated',
  'pending'
];

const CALLBACK_SUCCESS_CODE = 0;

function isValidObjectId(value) {
  return (
    typeof value === 'string' &&
    /^[a-f\d]{24}$/i.test(value) &&
    mongoose.Types.ObjectId.isValid(value)
  );
}

function normalizeString(value) {
  return typeof value === 'string'
    ? value.trim()
    : '';
}

function normalizePhone(value) {
  if (typeof mpesaService.normalizePhone === 'function') {
    return mpesaService.normalizePhone(value);
  }

  let phone = String(value || '').replace(/\D/g, '');

  if (phone.startsWith('0') && phone.length === 10) {
    phone = `254${phone.slice(1)}`;
  }

  if (
    (phone.startsWith('7') || phone.startsWith('1')) &&
    phone.length === 9
  ) {
    phone = `254${phone}`;
  }

  return /^254[17]\d{8}$/.test(phone)
    ? phone
    : null;
}

function normalizeAmount(value) {
  const amount = Number(value);

  if (
    !Number.isFinite(amount) ||
    !Number.isInteger(amount) ||
    amount <= 0
  ) {
    return null;
  }

  return amount;
}

function getUserId(req) {
  return req.user?._id || req.user?.id || null;
}

function serialize(value) {
  if (value === undefined || value === null) {
    return null;
  }

  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function sendError(res, status, message, extra = {}) {
  return res.status(status).json({
    success: false,
    message,
    ...extra
  });
}

function logError(context, error) {
  console.error(`[${context}]`, {
    message: error?.message || String(error),
    code: error?.code || null,
    providerCode: error?.providerCode || null
  });
}

function safeMessage(error) {
  const message = String(error?.message || '');

  if (
    /consumer.?key|consumer.?secret|passkey|access.?token|authorization|bearer/i.test(
      message
    )
  ) {
    return 'M-Pesa authentication failed. Please contact support.';
  }

  return 'Unable to initiate M-Pesa payment. Please try again or contact support.';
}

function callbackAck(res, description = 'Accepted') {
  return res.status(200).json({
    ResultCode: 0,
    ResultDesc: description
  });
}

function isSuccessResultCode(value) {
  return Number(value) === CALLBACK_SUCCESS_CODE;
}

function isUncertainError(error) {
  return Boolean(
    error?.uncertain ||
    error?.code === 'ETIMEDOUT' ||
    error?.code === 'ECONNRESET' ||
    error?.code === 'ECONNABORTED' ||
    error?.name === 'AbortError'
  );
}

async function logPayment(
  orderId,
  eventType,
  requestPayload,
  responsePayload,
  status
) {
  try {
    await PaymentLog.create({
      order_id: orderId || null,
      provider: PROVIDER,
      event_type: eventType,
      request_payload: serialize(requestPayload),
      response_payload: serialize(responsePayload),
      status: status || null
    });
  } catch (error) {
    logError('Payment log write failed', error);
  }
}

async function findActiveTransaction(orderId) {
  return MpesaTransaction.findOne({
    order_id: orderId,
    provider: PROVIDER,
    status: {
      $in: ACTIVE_STATUSES
    }
  })
    .sort({
      created_at: -1
    })
    .select(
      '_id order_id provider status checkout_request_id merchant_request_id amount_kes phone created_at'
    );
}

async function setTransactionFailure(
  transaction,
  message,
  payload
) {
  transaction.status = 'failed';
  transaction.result_description = message;

  if (payload !== undefined) {
    transaction.request_response = payload;
  }

  await transaction.save();
}

async function setTransactionPending(
  transaction,
  message,
  payload
) {
  transaction.status = 'pending';
  transaction.result_description = message;

  if (payload !== undefined) {
    transaction.request_response = payload;
  }

  await transaction.save();
}

async function findCallbackTransaction(
  checkoutRequestId,
  merchantRequestId
) {
  const query = {
    provider: PROVIDER
  };

  if (checkoutRequestId) {
    query.checkout_request_id = checkoutRequestId;
  } else if (merchantRequestId) {
    query.merchant_request_id = merchantRequestId;
  } else {
    return null;
  }

  return MpesaTransaction.findOne(query);
}

function callbackMetadata(callback) {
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

function getCallbackBody(req) {
  return req.body?.Body?.stkCallback || null;
}

function validateCallbackMetadata(metadata) {
  const receipt = normalizeString(
    metadata.MpesaReceiptNumber
  );

  const amount = normalizeAmount(metadata.Amount);

  const phone = normalizePhone(metadata.PhoneNumber);

  if (!receipt) {
    return {
      valid: false,
      reason: 'Missing M-Pesa receipt number.'
    };
  }

  if (!amount) {
    return {
      valid: false,
      reason: 'Invalid M-Pesa transaction amount.'
    };
  }

  if (!phone) {
    return {
      valid: false,
      reason: 'Invalid customer phone in M-Pesa callback.'
    };
  }

  return {
    valid: true,
    receipt,
    amount,
    phone,
    transactionDate: metadata.TransactionDate || null
  };
}

async function flagTransactionForReview(
  transaction,
  description,
  eventType,
  payload
) {
  transaction.status = 'pending';
  transaction.result_description = description;
  transaction.callback_payload = payload;

  await transaction.save();

  await logPayment(
    transaction.order_id,
    eventType,
    {
      transaction_id: String(transaction._id),
      checkout_request_id:
        transaction.checkout_request_id || null,
      merchant_request_id:
        transaction.merchant_request_id || null
    },
    payload,
    'review_required'
  );
}

exports.initiateStk = async (req, res) => {
  let transaction = null;

  try {
    const orderId = normalizeString(req.body?.order_id);
    const suppliedPhone = normalizePhone(req.body?.phone);

    if (!isValidObjectId(orderId)) {
      return sendError(
        res,
        400,
        'A valid order ID is required.'
      );
    }

    if (!suppliedPhone) {
      return sendError(
        res,
        400,
        'Please provide a valid Kenyan M-Pesa phone number.'
      );
    }

    const order = await Order.findById(orderId);

    if (!order) {
      return sendError(
        res,
        404,
        'Order not found.'
      );
    }

    if (order.payment_method !== PROVIDER) {
      return sendError(
        res,
        400,
        'This order is not configured for M-Pesa payment.'
      );
    }

    if (order.order_status === 'cancelled') {
      return sendError(
        res,
        400,
        'This order has been cancelled and cannot be paid.'
      );
    }

    if (order.payment_status === 'paid') {
      return sendError(
        res,
        409,
        'This order has already been paid.'
      );
    }

    if (
      !['pending', 'failed'].includes(order.payment_status)
    ) {
      return sendError(
        res,
        400,
        'This order is not currently available for payment.'
      );
    }

    const userId = getUserId(req);

    if (
      userId &&
      order.user_id &&
      String(order.user_id) !== String(userId)
    ) {
      return sendError(
        res,
        403,
        'You are not authorized to pay for this order.'
      );
    }

    const orderPhone = normalizePhone(order.customer_phone);

    if (!orderPhone || suppliedPhone !== orderPhone) {
      return sendError(
        res,
        400,
        'The M-Pesa phone number must match the phone number on your order.'
      );
    }

    const amount = normalizeAmount(order.total_kes);

    if (!amount) {
      return sendError(
        res,
        400,
        'The order has an invalid payment amount.'
      );
    }

    const orderNumber = normalizeString(order.order_number);

    if (!orderNumber) {
      return sendError(
        res,
        400,
        'The order is missing its reference number.'
      );
    }

    const activeTransaction = await findActiveTransaction(order._id);

    if (activeTransaction) {
      return sendError(
        res,
        409,
        'An M-Pesa payment request is already active for this order. Check your phone before trying again.',
        {
          pending: true,
          transaction: {
            id: String(activeTransaction._id),
            status: activeTransaction.status,
            checkout_request_id:
              activeTransaction.checkout_request_id || null,
            merchant_request_id:
              activeTransaction.merchant_request_id || null
          }
        }
      );
    }

    transaction = await MpesaTransaction.create({
      order_id: order._id,
      provider: PROVIDER,
      phone: suppliedPhone,
      amount_kes: amount,
      account_reference: orderNumber,
      status: 'initiated'
    });

    await logPayment(
      order._id,
      'stk_initiated',
      {
        order_id: String(order._id),
        order_number: orderNumber,
        phone: suppliedPhone,
        amount
      },
      {
        transaction_id: String(transaction._id)
      },
      'initiated'
    );

    const result = await mpesaService.initiateStkPush({
      phone: suppliedPhone,
      amount,
      orderNumber
    });

    if (!result || result.success !== true) {
      const message =
        result?.responseDescription ||
        result?.message ||
        'Safaricom did not accept the payment request.';

      await setTransactionFailure(
        transaction,
        message,
        result || null
      );

      await logPayment(
        order._id,
        'stk_rejected',
        {
          transaction_id: String(transaction._id)
        },
        result || null,
        'failed'
      );

      return sendError(
        res,
        400,
        'Safaricom could not initiate your payment. Please try again.',
        {
          transaction_id: String(transaction._id)
        }
      );
    }

    const checkoutRequestId = normalizeString(
      result.checkoutRequestId
    );

    const merchantRequestId = normalizeString(
      result.merchantRequestId
    );

    if (!checkoutRequestId && !merchantRequestId) {
      const error = new Error(
        'Safaricom response did not include valid request identifiers.'
      );

      error.uncertain = true;

      throw error;
    }

    transaction.checkout_request_id =
      checkoutRequestId || null;

    transaction.merchant_request_id =
      merchantRequestId || null;

    transaction.status = 'pending';

    transaction.result_description =
      result.responseDescription ||
      'STK Push request accepted.';

    transaction.request_response = result;

    await transaction.save();

    order.payment_reference =
      checkoutRequestId || merchantRequestId;

    await order.save();

    await logPayment(
      order._id,
      'stk_accepted',
      {
        transaction_id: String(transaction._id),
        phone: suppliedPhone,
        amount
      },
      result,
      'pending'
    );

    return res.status(200).json({
      success: true,
      message:
        result.customerMessage ||
        'M-Pesa payment request sent. Please check your phone and enter your PIN.',
      pending: true,
      transaction_id: String(transaction._id),
      checkout_request_id: checkoutRequestId || null,
      merchant_request_id: merchantRequestId || null,
      amount,
      phone: suppliedPhone
    });
  } catch (error) {
    logError('M-Pesa STK initiation failed', error);

    if (transaction) {
      try {
        if (isUncertainError(error)) {
          await setTransactionPending(
            transaction,
            'Payment request outcome is uncertain. Awaiting Safaricom callback or reconciliation.',
            {
              error: error.message || 'Uncertain STK response',
              uncertain: true
            }
          );

          await logPayment(
            transaction.order_id,
            'stk_uncertain',
            {
              transaction_id: String(transaction._id)
            },
            {
              message: error.message || null
            },
            'pending'
          );

          return res.status(202).json({
            success: true,
            pending: true,
            message:
              'Your payment request may have reached Safaricom. Check your phone and do not submit another payment until its status is confirmed.',
            transaction_id: String(transaction._id),
            checkout_request_id:
              transaction.checkout_request_id || null,
            merchant_request_id:
              transaction.merchant_request_id || null
          });
        }

        await setTransactionFailure(
          transaction,
          'M-Pesa payment initiation failed.',
          {
            error: error.message || null
          }
        );

        await logPayment(
          transaction.order_id,
          'stk_failed',
          {
            transaction_id: String(transaction._id)
          },
          {
            message: error.message || null
          },
          'failed'
        );
      } catch (saveError) {
        logError(
          'Unable to update failed STK transaction',
          saveError
        );
      }
    }

    return sendError(
      res,
      500,
      safeMessage(error)
    );
  }
};

exports.callback = async (req, res) => {
  const callback = getCallbackBody(req);

  if (!callback) {
    await logPayment(
      null,
      'invalid_callback',
      null,
      req.body || null,
      'invalid'
    );

    return callbackAck(
      res,
      'Invalid callback payload acknowledged.'
    );
  }

  const checkoutRequestId = normalizeString(
    callback.CheckoutRequestID
  );

  const merchantRequestId = normalizeString(
    callback.MerchantRequestID
  );

  if (!checkoutRequestId && !merchantRequestId) {
    await logPayment(
      null,
      'callback_missing_request_ids',
      null,
      callback,
      'invalid'
    );

    return callbackAck(
      res,
      'Missing request identifiers acknowledged.'
    );
  }

  let transaction = null;

  try {
    transaction = await findCallbackTransaction(
      checkoutRequestId,
      merchantRequestId
    );

    if (!transaction) {
      await logPayment(
        null,
        'callback_transaction_not_found',
        {
          checkout_request_id: checkoutRequestId || null,
          merchant_request_id: merchantRequestId || null
        },
        callback,
        'not_found'
      );

      return callbackAck(
        res,
        'Callback acknowledged. No matching transaction found.'
      );
    }

    if (transaction.status === 'success') {
      await logPayment(
        transaction.order_id,
        'duplicate_success_callback',
        {
          checkout_request_id: checkoutRequestId || null,
          merchant_request_id: merchantRequestId || null
        },
        callback,
        'duplicate'
      );

      return callbackAck(
        res,
        'Payment callback already processed.'
      );
    }

    transaction.callback_payload = callback;
    transaction.result_code = callback.ResultCode;
    transaction.result_description =
      callback.ResultDesc || '';

    if (!isSuccessResultCode(callback.ResultCode)) {
      transaction.status = 'failed';

      await transaction.save();

      const anotherActiveTransaction =
        await findActiveTransaction(transaction.order_id);

      if (!anotherActiveTransaction) {
        await Order.updateOne(
          {
            _id: transaction.order_id,
            payment_method: PROVIDER,
            payment_status: 'pending'
          },
          {
            $set: {
              payment_status: 'failed'
            }
          }
        );
      }

      await logPayment(
        transaction.order_id,
        'stk_callback_failed',
        {
          checkout_request_id: checkoutRequestId || null,
          merchant_request_id: merchantRequestId || null
        },
        callback,
        'failed'
      );

      return callbackAck(
        res,
        'Failed payment callback processed.'
      );
    }

    const metadata = callbackMetadata(callback);

    const validation = validateCallbackMetadata(metadata);

    if (!validation.valid) {
      await flagTransactionForReview(
        transaction,
        `Successful callback requires review: ${validation.reason}`,
        'callback_metadata_requires_review',
        {
          callback,
          reason: validation.reason
        }
      );

      return callbackAck(
        res,
        'Successful callback received and flagged for review.'
      );
    }

    const {
      receipt,
      amount,
      phone
    } = validation;

    if (
      amount !== Number(transaction.amount_kes) ||
      phone !== normalizePhone(transaction.phone)
    ) {
      await flagTransactionForReview(
        transaction,
        'Successful callback amount or phone does not match the original transaction. Manual reconciliation required.',
        'callback_mismatch_requires_review',
        {
          receipt,
          expected_amount: transaction.amount_kes,
          received_amount: amount,
          expected_phone: transaction.phone,
          received_phone: phone,
          callback
        }
      );

      return callbackAck(
        res,
        'Payment callback received and flagged for reconciliation.'
      );
    }

    const existingReceipt = await MpesaTransaction.findOne({
      _id: {
        $ne: transaction._id
      },
      provider: PROVIDER,
      mpesa_receipt: receipt
    }).select('_id order_id status');

    if (existingReceipt) {
      await flagTransactionForReview(
        transaction,
        'M-Pesa receipt is already associated with another transaction. Manual reconciliation required.',
        'duplicate_receipt_requires_review',
        {
          receipt,
          existing_transaction_id: String(existingReceipt._id),
          existing_order_id: String(existingReceipt.order_id),
          callback
        }
      );

      return callbackAck(
        res,
        'Duplicate receipt flagged for reconciliation.'
      );
    }

    const order = await Order.findById(transaction.order_id);

    if (!order) {
      await flagTransactionForReview(
        transaction,
        'Successful M-Pesa payment received for an order that could not be found. Manual reconciliation required.',
        'payment_order_missing',
        {
          receipt,
          amount,
          phone,
          callback
        }
      );

      return callbackAck(
        res,
        'Payment received and flagged for reconciliation.'
      );
    }

    if (
      order.payment_method !== PROVIDER ||
      Number(order.total_kes) !== amount
    ) {
      await flagTransactionForReview(
        transaction,
        'Successful payment does not match the current order payment configuration. Manual reconciliation required.',
        'payment_order_mismatch',
        {
          receipt,
          callback_amount: amount,
          order_amount: order.total_kes,
          payment_method: order.payment_method,
          callback
        }
      );

      return callbackAck(
        res,
        'Payment received and flagged for reconciliation.'
      );
    }

    if (order.payment_status === 'paid') {
      if (
        normalizeString(order.mpesa_receipt) === receipt
      ) {
        transaction.status = 'success';
        transaction.mpesa_receipt = receipt;
        transaction.completed_at =
          transaction.completed_at || new Date();

        transaction.result_description =
          'Payment already applied to this order.';

        await transaction.save();

        await logPayment(
          order._id,
          'payment_already_applied',
          {
            checkout_request_id: checkoutRequestId || null,
            merchant_request_id: merchantRequestId || null
          },
          {
            receipt
          },
          'success'
        );

        return callbackAck(
          res,
          'Payment already applied.'
        );
      }

      await flagTransactionForReview(
        transaction,
        'Order is already paid using a different payment reference. Possible duplicate customer charge; reconciliation required.',
        'second_successful_payment_requires_review',
        {
          new_receipt: receipt,
          existing_order_receipt: order.mpesa_receipt || null,
          amount,
          callback
        }
      );

      return callbackAck(
        res,
        'Additional successful payment flagged for reconciliation.'
      );
    }

    if (order.order_status === 'cancelled') {
      await flagTransactionForReview(
        transaction,
        'Payment received for a cancelled order. Refund or manual reconciliation required.',
        'payment_for_cancelled_order',
        {
          receipt,
          amount,
          callback
        }
      );

      return callbackAck(
        res,
        'Payment received for a cancelled order and flagged for review.'
      );
    }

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
        payment_reference: paymentReference,
        payment_method: PROVIDER
      });
    } catch (paymentError) {

      const refreshedOrder = await Order.findById(order._id);

      if (
        refreshedOrder?.payment_status === 'paid' &&
        normalizeString(refreshedOrder.mpesa_receipt) === receipt
      ) {
        transaction.status = 'success';
        transaction.mpesa_receipt = receipt;
        transaction.completed_at = new Date();
        transaction.result_description =
          'Payment applied. A post-payment operation requires investigation.';

        transaction.callback_payload = callback;

        await transaction.save();

        await logPayment(
          order._id,
          'payment_applied_post_processing_error',
          {
            checkout_request_id: checkoutRequestId || null,
            merchant_request_id: merchantRequestId || null
          },
          {
            receipt,
            error: paymentError.message || null
          },
          'success'
        );

        return callbackAck(
          res,
          'Payment applied. Post-payment processing requires review.'
        );
      }

      throw paymentError;
    }

    const confirmedOrder = await Order.findById(order._id);

    if (
      !confirmedOrder ||
      confirmedOrder.payment_status !== 'paid' ||
      normalizeString(confirmedOrder.mpesa_receipt) !== receipt
    ) {
      throw new Error(
        'Order payment confirmation could not be verified after markPaid.'
      );
    }

    transaction.status = 'success';
    transaction.mpesa_receipt = receipt;
    transaction.completed_at = new Date();

    transaction.result_description =
      callback.ResultDesc ||
      'Payment completed successfully.';

    transaction.callback_payload = callback;

    await transaction.save();

    await logPayment(
      order._id,
      'payment_success',
      {
        checkout_request_id: checkoutRequestId || null,
        merchant_request_id: merchantRequestId || null,
        transaction_id: String(transaction._id)
      },
      {
        receipt,
        amount,
        phone
      },
      'success'
    );

    return callbackAck(
      res,
      'Payment successfully processed.'
    );
  } catch (error) {
    logError('M-Pesa callback processing failed', error);

    if (transaction) {
      try {
        transaction.status = 'pending';

        transaction.result_description =
          'Callback processing failed. Manual reconciliation required.';

        transaction.callback_payload =
          callback || transaction.callback_payload;

        await transaction.save();

        await logPayment(
          transaction.order_id,
          'callback_processing_error',
          {
            checkout_request_id: checkoutRequestId || null,
            merchant_request_id: merchantRequestId || null,
            transaction_id: String(transaction._id)
          },
          {
            message: error.message || null,
            callback
          },
          'review_required'
        );
      } catch (saveError) {
        logError(
          'Failed to preserve callback for reconciliation',
          saveError
        );
      }
    } else {
      await logPayment(
        null,
        'callback_processing_error',
        {
          checkout_request_id: checkoutRequestId || null,
          merchant_request_id: merchantRequestId || null
        },
        {
          message: error.message || null,
          callback
        },
        'review_required'
      );
    }

    return callbackAck(
      res,
      'Callback received. Payment status requires reconciliation.'
    );
  }
};

exports.findActiveTransaction = findActiveTransaction;