
'use strict';

// ============================================================
// MAWEGO BOOKSHOP - NEWSLETTER EMAIL SERVICE
// Provider: Brevo Transactional Email API
// ============================================================

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';

const REQUEST_TIMEOUT_MS = 30000;

const DEFAULT_SENDER_NAME = 'Mawego Bookshop';

// ============================================================
// HTML HELPERS
// ============================================================

const escapeHtml = (value = '') => {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
};

// Extract the body when the admin provides a complete HTML document.
// Prevents nested DOCTYPE, HTML and BODY tags inside the email layout.

const extractEmailBody = (html) => {
  let content = String(html || '').trim();

  if (!content) {
    return '';
  }

  // Remove script blocks.
  content = content.replace(
    /<script\b[^>]*>[\s\S]*?<\/script>/gi,
    ''
  );

  // Remove document declarations.
  content = content.replace(
    /<!doctype[^>]*>/gi,
    ''
  );

  // Extract body contents if a complete document was supplied.
  const bodyMatch = content.match(
    /<body\b[^>]*>([\s\S]*?)<\/body>/i
  );

  if (bodyMatch) {
    content = bodyMatch[1];
  } else {
    // Remove head section if there is no body wrapper.
    content = content.replace(
      /<head\b[^>]*>[\s\S]*?<\/head>/gi,
      ''
    );

    // Remove outer document tags.
    content = content
      .replace(/<\/?html\b[^>]*>/gi, '')
      .replace(/<\/?body\b[^>]*>/gi, '');
  }

  return content.trim();
};

// ============================================================
// CONFIGURATION
// ============================================================

const getEmailConfiguration = () => {
  const apiKey = process.env.BREVO_API_KEY;

  const senderEmail = process.env.NEWSLETTER_FROM_EMAIL;

  const senderName =
    process.env.NEWSLETTER_FROM_NAME ||
    DEFAULT_SENDER_NAME;

  if (!apiKey) {
    throw new Error(
      'BREVO_API_KEY is not configured.'
    );
  }

  if (!senderEmail) {
    throw new Error(
      'NEWSLETTER_FROM_EMAIL is not configured.'
    );
  }

  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail)
  ) {
    throw new Error(
      'NEWSLETTER_FROM_EMAIL is not a valid email address.'
    );
  }

  if (!globalThis.fetch) {
    throw new Error(
      'Node.js fetch is unavailable. Use Node.js 18 or newer.'
    );
  }

  return {
    apiKey,
    senderEmail,
    senderName,
  };
};

// ============================================================
// RESPONSE HANDLING
// ============================================================

const parseBrevoResponse = async (response) => {
  const responseText = await response.text();

  if (!responseText) {
    return {};
  }

  try {
    return JSON.parse(responseText);
  } catch {
    return {
      message: responseText,
    };
  }
};

// ============================================================
// SEND NEWSLETTER EMAIL
// ============================================================

async function sendNewsletterEmail({
  to,
  subject,
  html,
  text,
}) {
  const config = getEmailConfiguration();

  const recipient = String(to || '').trim();

  const emailSubject = String(subject || '').trim();

  const emailHtml = String(html || '').trim();

  const emailText = String(text || '').trim();

  // ----------------------------------------------------------
  // VALIDATION
  // ----------------------------------------------------------

  if (
    !recipient ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)
  ) {
    throw new Error(
      'A valid recipient email address is required.'
    );
  }

  if (!emailSubject) {
    throw new Error(
      'Email subject is required.'
    );
  }

  if (emailSubject.length > 998) {
    throw new Error(
      'Email subject is too long.'
    );
  }

  if (!emailHtml) {
    throw new Error(
      'HTML email content is required.'
    );
  }

  // ----------------------------------------------------------
  // EMAIL PAYLOAD
  // ----------------------------------------------------------

  const payload = {
    sender: {
      name: config.senderName,
      email: config.senderEmail,
    },

    to: [
      {
        email: recipient,
      },
    ],

    subject: emailSubject,

    // IMPORTANT:
    // Send actual HTML, never escape it here.
    htmlContent: emailHtml,

    // Plain-text alternative.
    textContent: emailText || 'Please view this email in an HTML-compatible email client.',
  };

  // ----------------------------------------------------------
  // BREVO REQUEST
  // ----------------------------------------------------------

  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(BREVO_API_URL, {
      method: 'POST',

      headers: {
        accept: 'application/json',
        'api-key': config.apiKey,
        'content-type': 'application/json',
      },

      body: JSON.stringify(payload),

      signal: controller.signal,
    });

    const result = await parseBrevoResponse(response);

    // --------------------------------------------------------
    // ERROR HANDLING
    // --------------------------------------------------------

    if (!response.ok) {
      const errorMessage =
        result.message ||
        result.code ||
        `Brevo request failed with HTTP ${response.status}.`;

      console.error('[Newsletter] Brevo API error:', {
        status: response.status,
        code: result.code,
        message: errorMessage,
        recipient,
      });

      throw new Error(errorMessage);
    }

    // --------------------------------------------------------
    // SUCCESS
    // --------------------------------------------------------

    console.info('[Newsletter] Email accepted by Brevo:', {
      recipient,
      messageId: result.messageId || null,
      subject: emailSubject,
      status: response.status,
    });

    return {
      success: true,
      messageId: result.messageId || null,
      response: result,
    };

  } catch (error) {
    if (error.name === 'AbortError') {
      console.error('[Newsletter] Brevo request timed out:', {
        recipient,
        timeout: REQUEST_TIMEOUT_MS,
      });

      throw new Error(
        'Brevo email request timed out.'
      );
    }

    console.error('[Newsletter] Email sending error:', {
      recipient,
      message: error.message,
    });

    throw error;

  } finally {
    clearTimeout(timeout);
  }
}

// ============================================================
// NEWSLETTER EMAIL LAYOUT
// Responsive, table-based email structure.
// ============================================================

function newsletterEmailLayout(content) {
  const emailContent = extractEmailBody(content);

  return `
<!DOCTYPE html>
<html lang="en">

<head>
  <meta charset="UTF-8">

  <meta
    name="viewport"
    content="width=device-width, initial-scale=1.0"
  >

  <meta
    http-equiv="X-UA-Compatible"
    content="IE=edge"
  >

  <meta name="format-detection" content="telephone=no">

  <title>Mawego Bookshop</title>

  <style>
    body {
      margin: 0 !important;
      padding: 0 !important;
      width: 100% !important;
      background-color: #f4f7f5;
      font-family: Arial, Helvetica, sans-serif;
    }

    table {
      border-spacing: 0;
      border-collapse: collapse;
    }

    img {
      max-width: 100%;
      height: auto;
      border: 0;
      display: block;
    }

    a {
      color: #087653;
    }

    @media only screen and (max-width: 600px) {
      .email-wrapper {
        width: 100% !important;
      }

      .email-content {
        padding: 22px 18px !important;
      }

      .email-header {
        padding: 22px 15px !important;
      }
    }
  </style>
</head>

<body style="
  margin:0;
  padding:0;
  background:#f4f7f5;
  font-family:Arial,Helvetica,sans-serif;
">

  <table
    role="presentation"
    width="100%"
    cellpadding="0"
    cellspacing="0"
    border="0"
    bgcolor="#f4f7f5"
  >

    <tr>
      <td align="center" style="padding:25px 10px;">

        <table
          role="presentation"
          class="email-wrapper"
          width="600"
          cellpadding="0"
          cellspacing="0"
          border="0"
          bgcolor="#ffffff"
          style="
            width:100%;
            max-width:600px;
            background:#ffffff;
          "
        >

          <!-- HEADER -->

          <tr>
            <td
              class="email-header"
              align="center"
              bgcolor="#087653"
              style="
                padding:28px 20px;
                background:#087653;
              "
            >

              <h1 style="
                margin:0;
                color:#ffffff;
                font-family:Arial,Helvetica,sans-serif;
                font-size:27px;
                font-weight:bold;
                letter-spacing:1px;
              ">
                MAWEGO BOOKSHOP
              </h1>

              <p style="
                margin:9px 0 0;
                color:#e4f4eb;
                font-size:14px;
              ">
                Books, Stationery &amp; Learning
              </p>

            </td>
          </tr>

          <!-- EMAIL CONTENT -->

          <tr>
            <td
              class="email-content"
              bgcolor="#ffffff"
              style="
                padding:32px 28px;
                background:#ffffff;
                color:#26352e;
                font-size:15px;
                line-height:1.7;
                font-family:Arial,Helvetica,sans-serif;
                overflow-wrap:break-word;
              "
            >

              ${emailContent}

            </td>
          </tr>

          <!-- FOOTER -->

          <tr>
            <td
              align="center"
              bgcolor="#f4f7f5"
              style="
                padding:22px 15px;
                background:#f4f7f5;
                color:#64736b;
                font-size:12px;
                line-height:1.6;
                font-family:Arial,Helvetica,sans-serif;
              "
            >

              <p style="margin:0;">
                <strong>Mawego Bookshop</strong>
              </p>

              <p style="margin:6px 0 0;">
                Keep discovering. Keep learning.
              </p>

            </td>
          </tr>

        </table>

      </td>
    </tr>

  </table>

</body>
</html>
  `;
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
  sendNewsletterEmail,
  newsletterEmailLayout,
  escapeHtml,
};