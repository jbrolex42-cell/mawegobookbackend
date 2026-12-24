'use strict';

const TOKEN_URL = process.env.KCB_TOKEN_URL;
const STK_URL = process.env.KCB_STK_URL;

const REQUEST_TIMEOUT_MS = Number(
  process.env.KCB_REQUEST_TIMEOUT_MS || 20000
);

const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;

let cachedToken = null;
let tokenExpiresAt = 0;
let tokenPromise = null;

class KcbError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'KcbError';
    this.statusCode = options.statusCode || 502;
    this.providerCode = options.providerCode || null;
    this.providerResponse = options.providerResponse || null;
  }
}

function requiredEnv(name) {
  const value = process.env[name];

  if (!value || !String(value).trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return String(value).trim();
}

function validateConfig() {
  requiredEnv('KCB_CONSUMER_KEY');
  requiredEnv('KCB_CONSUMER_SECRET');
  requiredEnv('KCB_TOKEN_URL');
  requiredEnv('KCB_STK_URL');
  requiredEnv('KCB_SHORTCODE');
  requiredEnv('KCB_CALLBACK_URL');

  if (typeof fetch !== 'function') {
    throw new Error(
      'Node.js 18 or later is required for native fetch.'
    );
  }

  for (const name of ['KCB_TOKEN_URL', 'KCB_STK_URL', 'KCB_CALLBACK_URL']) {
    const value = requiredEnv(name);
    const parsed = new URL(value);

    if (parsed.protocol !== 'https:') {
      throw new Error(`${name} must use HTTPS.`);
    }
  }
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new KcbError('KCB request timed out.', {
        statusCode: 504
      });
    }

    throw new KcbError('Unable to connect to KCB.', {
      statusCode: 502
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function readJson(response) {
  const raw = await response.text();

  if (!raw) {
    return {};
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new KcbError('KCB returned an invalid response.', {
      statusCode: 502
    });
  }
}

async function requestAccessToken() {
  const key = requiredEnv('KCB_CONSUMER_KEY');
  const secret = requiredEnv('KCB_CONSUMER_SECRET');

  const credentials = Buffer
    .from(`${key}:${secret}`)
    .toString('base64');

  const response = await fetchWithTimeout(
    requiredEnv('KCB_TOKEN_URL'),
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials'
      })
    }
  );

  const data = await readJson(response);

  if (!response.ok || !data.access_token) {
    throw new KcbError('KCB authentication failed.', {
      statusCode: 502,
      providerCode: data.error || data.error_description || null
    });
  }

  const expiresIn = Math.max(
    60,
    Number(data.expires_in) || 3600
  );

  cachedToken = data.access_token;
  tokenExpiresAt =
    Date.now() + (expiresIn * 1000) - TOKEN_REFRESH_MARGIN_MS;

  return cachedToken;
}

async function getAccessToken({ forceRefresh = false } = {}) {
  if (
    !forceRefresh &&
    cachedToken &&
    Date.now() < tokenExpiresAt
  ) {
    return cachedToken;
  }

  if (tokenPromise) {
    return tokenPromise;
  }

  tokenPromise = requestAccessToken();

  try {
    return await tokenPromise;
  } finally {
    tokenPromise = null;
  }
}

function normalizePhone(phone) {
  let value = String(phone || '')
    .trim()
    .replace(/[^\d+]/g, '');

  if (value.startsWith('+')) {
    value = value.slice(1);
  }

  if (value.startsWith('00254')) {
    value = value.slice(2);
  }

  if (/^0[17]\d{8}$/.test(value)) {
    value = `254${value.slice(1)}`;
  }

  if (/^[17]\d{8}$/.test(value)) {
    value = `254${value}`;
  }

  if (!/^254[17]\d{8}$/.test(value)) {
    throw new KcbError('Enter a valid Kenyan mobile number.', {
      statusCode: 400
    });
  }

  return value;
}

function normalizeAmount(amount) {
  const value = Number(amount);

  if (
    !Number.isFinite(value) ||
    value <= 0 ||
    !Number.isInteger(value)
  ) {
    throw new KcbError(
      'KCB M-PESA payments must use a positive whole-KES amount.',
      { statusCode: 400 }
    );
  }

  return value;
}

function extractStkResponse(data) {
  const response = data?.response || data || {};
  const header = data?.header || {};

  const responseCode = String(
    response.ResponseCode ??
    response.responseCode ??
    header.statusCode ??
    ''
  );

  const merchantRequestId =
    response.MerchantRequestID ||
    response.merchantRequestID ||
    response.merchant_request_id ||
    null;

  const checkoutRequestId =
    response.CheckoutRequestID ||
    response.checkoutRequestID ||
    response.checkout_request_id ||
    null;

  const accepted =
    responseCode === '0' ||
    (
      responseCode === '' &&
      String(header.statusCode ?? '') === '0'
    );

  if (!accepted || !checkoutRequestId) {
    throw new KcbError(
      response.ResponseDescription ||
      response.responseDescription ||
      header.statusDescription ||
      'KCB did not accept the STK Push request.',
      {
        statusCode: 502,
        providerCode: responseCode || null,
        providerResponse: data
      }
    );
  }

  return {
    merchantRequestId: merchantRequestId
      ? String(merchantRequestId)
      : null,

    checkoutRequestId: String(checkoutRequestId),

    responseCode,

    responseDescription:
      response.ResponseDescription ||
      response.responseDescription ||
      header.statusDescription ||
      'Request accepted',

    customerMessage:
      response.CustomerMessage ||
      response.customerMessage ||
      'Check your phone to complete payment.'
  };
}

async function initiateSTKPush({
  phoneNumber,
  amount,
  invoiceNumber,
  description
}) {
  validateConfig();

  const phone = normalizePhone(phoneNumber);
  const kesAmount = normalizeAmount(amount);

  const invoice = String(invoiceNumber || '').trim();

  if (!invoice || invoice.length > 80) {
    throw new KcbError('Invalid payment invoice reference.', {
      statusCode: 400
    });
  }

  const callbackUrl = requiredEnv('KCB_CALLBACK_URL');

  const payload = {
    phoneNumber: phone,
    amount: String(kesAmount),
    invoiceNumber: invoice,
    sharedShortCode:
      String(process.env.KCB_SHARED_SHORT_CODE || 'true') === 'true',
    orgShortCode: requiredEnv('KCB_SHORTCODE'),
    orgPassKey: process.env.KCB_ORG_PASSKEY || '',
    callbackUrl,
    transactionDescription: String(
      description || 'Bookshop payment'
    ).slice(0, 13)
  };

  let token = await getAccessToken();

  // A timeout here does not prove the prompt was not sent.
  const sendPush = (url, options) =>
    fetchWithTimeout(url, options).catch((error) => {
      error.paymentOutcomeUnknown = true;
      throw error;
    });

  let response = await sendPush(
    requiredEnv('KCB_STK_URL'),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(payload)
    }
  );

  // Refresh once after an authentication failure.
  if (response.status === 401) {
    cachedToken = null;
    tokenExpiresAt = 0;

    token = await getAccessToken({ forceRefresh: true });

    response = await sendPush(
      requiredEnv('KCB_STK_URL'),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(payload)
      }
    );
  }

  const data = await readJson(response);

  if (!response.ok) {
    throw new KcbError(
      data.message ||
      data.error ||
      'KCB STK Push request failed.',
      {
        statusCode: 502,
        providerCode: String(response.status),
        providerResponse: data
      }
    );
  }

  return {
    ...extractStkResponse(data),
    phoneNumber: phone,
    amount: kesAmount,
    invoiceNumber: invoice,
    rawResponse: data
  };
}

module.exports = {
  KcbError,
  validateConfig,
  getAccessToken,
  normalizePhone,
  normalizeAmount,
  initiateSTKPush
};