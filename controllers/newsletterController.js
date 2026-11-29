
'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');

const {
  NewsletterSubscriber,
  NewsletterCampaign,
} = require('../models');

const {
  sendNewsletterEmail,
  newsletterEmailLayout,
  escapeHtml,
} = require('../services/newsletterEmailService');

// ============================================================
// CONFIGURATION
// ============================================================

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const TOKEN_EXPIRY_HOURS = 24;
const CAMPAIGN_BATCH_SIZE = 10;
const MAX_CAMPAIGN_CONTENT = 50000;
const MAX_SUBJECT_LENGTH = 200;
const MAX_PREVIEW_LENGTH = 250;

const PUBLIC_API_URL = (
  process.env.NEWSLETTER_PUBLIC_API_URL ||
  process.env.API_PUBLIC_URL ||
  'http://localhost:3000/api'
).replace(/\/+$/, '');

const UNSUBSCRIBE_SECRET =
  process.env.NEWSLETTER_UNSUBSCRIBE_SECRET ||
  process.env.JWT_SECRET;

// ============================================================
// VALIDATION HELPERS
// ============================================================

const isValidEmail = (email) => {
  return (
    typeof email === 'string' &&
    email.length <= 254 &&
    EMAIL_PATTERN.test(email)
  );
};

const isValidToken = (token) => {
  return /^[a-f0-9]{64}$/i.test(token);
};

const isValidObjectId = (id) => {
  return mongoose.isValidObjectId(id);
};

const normalizeEmail = (email) => {
  return String(email || '').trim().toLowerCase();
};

// ============================================================
// SECURITY HELPERS
// ============================================================

const validateUnsubscribeSecret = () => {
  if (
    !UNSUBSCRIBE_SECRET ||
    UNSUBSCRIBE_SECRET.length < 32
  ) {
    throw new Error(
      'NEWSLETTER_UNSUBSCRIBE_SECRET must contain at least 32 characters.'
    );
  }
};

const hashToken = (token) => {
  return crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');
};

const createToken = () => {
  return crypto.randomBytes(32).toString('hex');
};

const createUnsubscribeToken = (subscriber) => {
  validateUnsubscribeSecret();

  return crypto
    .createHmac('sha256', UNSUBSCRIBE_SECRET)
    .update(`${subscriber._id}:${subscriber.email}`)
    .digest('hex');
};

const safeCompare = (first, second) => {
  const a = Buffer.from(String(first || ''));
  const b = Buffer.from(String(second || ''));

  return (
    a.length === b.length &&
    crypto.timingSafeEqual(a, b)
  );
};

// ============================================================
// URL HELPERS
// ============================================================

const verificationUrl = (token) => {
  return `${PUBLIC_API_URL}/newsletter/verify?token=${encodeURIComponent(token)}`;
};

const unsubscribeUrl = (token) => {
  return `${PUBLIC_API_URL}/newsletter/unsubscribe?token=${encodeURIComponent(token)}`;
};

// ============================================================
// HTML HELPERS
// ============================================================

const successMessage = (message) => `
  <h2 style="color:#087653;">
    ${escapeHtml(message)}
  </h2>
  <p>You can close this page.</p>
`;

const htmlPage = (content) => `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Mawego Bookshop</title>
  </head>

  <body style="
    margin:0;
    padding:35px 15px;
    background:#f4f7f5;
    font-family:Arial,sans-serif;
  ">

    <main style="
      max-width:520px;
      margin:auto;
      padding:30px;
      background:#ffffff;
      border-radius:12px;
      text-align:center;
      color:#26352e;
    ">

      <h1 style="color:#087653;">
        Mawego Bookshop
      </h1>

      ${content}

    </main>

  </body>
  </html>
`;

// ============================================================
// CAMPAIGN CONTENT PROCESSING
// ============================================================

const prepareCampaignContent = (content) => {
  const value = String(content || '').trim();

  if (!value) {
    throw new Error('Campaign email content is empty.');
  }

  // Detect HTML supplied by the admin campaign editor.
  const containsHtml = /<[a-z][\s\S]*>/i.test(value);

  // Preserve HTML instead of escaping it.
  // Plain text is safely escaped before conversion.
  const html = containsHtml
    ? value
    : escapeHtml(value).replace(/\r\n|\r|\n/g, '<br>');

  // Generate a plain-text alternative.
  const text = value
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h1|h2|h3|h4|li|tr)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();

  return {
    html,
    text,
  };
};

// ============================================================
// EMAIL LAYOUT HELPERS
// ============================================================

const createHiddenPreheader = (previewText) => {
  if (!previewText) {
    return '';
  }

  return `
    <div style="
      display:none!important;
      visibility:hidden;
      opacity:0;
      color:transparent;
      height:0;
      width:0;
      max-height:0;
      max-width:0;
      overflow:hidden;
      mso-hide:all;
      font-size:1px;
      line-height:1px;
    ">
      ${escapeHtml(previewText)}
    </div>
  `;
};

const createUnsubscribeFooter = (url) => {
  return `
    <hr style="
      margin:30px 0;
      border:0;
      border-top:1px solid #e5eae7;
    ">

    <div style="
      font-family:Arial,sans-serif;
      font-size:12px;
      line-height:1.7;
      color:#64736b;
      text-align:center;
    ">
      <p>
        You are receiving this email because you subscribed
        to Mawego Bookshop.
      </p>

      <p>
        <a href="${url}"
           style="color:#087653;text-decoration:underline;">
          Unsubscribe from our newsletter
        </a>
      </p>

      <p>
        Mawego Bookshop
      </p>
    </div>
  `;
};

// ============================================================
// EMAIL SENDING HELPERS
// ============================================================

const sendVerificationEmail = async (subscriber, token) => {
  const url = verificationUrl(token);

  const html = newsletterEmailLayout(`
    <h2>Confirm your subscription</h2>

    <p>
      Thank you for joining the Mawego Bookshop newsletter.
    </p>

    <p>
      Please confirm your email address by clicking below.
    </p>

    <p style="text-align:center;margin:30px 0;">
      <a href="${url}"
         style="
           display:inline-block;
           background:#087653;
           color:#ffffff;
           padding:14px 25px;
           border-radius:7px;
           text-decoration:none;
           font-weight:bold;
         ">
        Confirm my subscription
      </a>
    </p>

    <p>
      If you did not request this subscription,
      you can safely ignore this email.
    </p>

    <p>
      This link expires in ${TOKEN_EXPIRY_HOURS} hours.
    </p>
  `);

  return sendNewsletterEmail({
    to: subscriber.email,
    subject: 'Confirm your Mawego Bookshop newsletter subscription',
    html,
    text: `Confirm your subscription: ${url}`,
  });
};

const sendWelcomeEmail = async (subscriber) => {
  const token = createUnsubscribeToken(subscriber);
  const url = unsubscribeUrl(token);

  const html = newsletterEmailLayout(`
    <h2>Welcome to Mawego Bookshop!</h2>

    <p>
      Your email address has been verified successfully.
    </p>

    <p>
      Thank you for subscribing. We look forward to sharing
      new arrivals, learning resources and bookshop updates.
    </p>

    <p>
      Keep discovering. Keep learning!
    </p>

    <p style="margin-top:30px;font-size:12px;color:#64736b;">
      <a href="${url}">Unsubscribe from our newsletter</a>
    </p>
  `);

  return sendNewsletterEmail({
    to: subscriber.email,
    subject: 'Welcome to Mawego Bookshop',
    html,
    text: `Welcome to Mawego Bookshop!\n\nUnsubscribe: ${url}`,
  });
};

// ============================================================
// SUBSCRIBE
// POST /api/newsletter/subscribe
// ============================================================

exports.subscribe = async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);

    if (!isValidEmail(email)) {
      return res.status(400).json({
        error: 'Please provide a valid email address.',
      });
    }

    let subscriber = await NewsletterSubscriber.findOne({
      email,
    }).select(
      '+verification_token_hash +unsubscribe_token_hash'
    );

    if (subscriber?.status === 'active') {
      return res.status(200).json({
        message:
          'Thank you. If confirmation is required, please check your email.',
      });
    }

    const verificationToken = createToken();

    if (!subscriber) {
      subscriber = new NewsletterSubscriber({
        email,
        status: 'pending',
        source: 'website',
        consent_at: new Date(),
      });
    }

    subscriber.status = 'pending';

    subscriber.verification_token_hash =
      hashToken(verificationToken);

    subscriber.verification_expires_at = new Date(
      Date.now() + TOKEN_EXPIRY_HOURS * 60 * 60 * 1000
    );

    subscriber.unsubscribe_token_hash = hashToken(
      createUnsubscribeToken(subscriber)
    );

    await subscriber.save();

    await sendVerificationEmail(
      subscriber,
      verificationToken
    );

    return res.status(200).json({
      message:
        'Please check your email to confirm your newsletter subscription.',
    });

  } catch (error) {
    if (error.code === 11000) {
      return res.status(200).json({
        message:
          'Thank you. If confirmation is required, please check your email.',
      });
    }

    console.error('[Newsletter] Subscription error:', {
      name: error.name,
      message: error.message,
    });

    return res.status(500).json({
      error:
        'Unable to process your subscription right now. Please try again later.',
    });
  }
};

// ============================================================
// VERIFY SUBSCRIPTION
// GET /api/newsletter/verify?token=...
// ============================================================

exports.verifySubscription = async (req, res) => {
  try {
    const token = String(req.query.token || '');

    if (!isValidToken(token)) {
      return res.status(400).send(
        htmlPage(
          '<h2>Invalid verification link</h2><p>Please subscribe again.</p>'
        )
      );
    }

    const subscriber = await NewsletterSubscriber.findOne({
      verification_token_hash: hashToken(token),
      verification_expires_at: {
        $gt: new Date(),
      },
      status: 'pending',
    }).select(
      '+verification_token_hash +unsubscribe_token_hash'
    );

    if (!subscriber) {
      return res.status(400).send(
        htmlPage(`
          <h2>Link expired or already used</h2>
          <p>Please subscribe again to receive a new confirmation link.</p>
        `)
      );
    }

    subscriber.status = 'active';
    subscriber.verified_at = new Date();

    subscriber.verification_token_hash = null;
    subscriber.verification_expires_at = null;

    await subscriber.save();

    try {
      await sendWelcomeEmail(subscriber);
    } catch (emailError) {
      console.error('[Newsletter] Welcome email error:', {
        message: emailError.message,
      });
    }

    return res.status(200).send(
      htmlPage(
        successMessage('Your subscription is confirmed!')
      )
    );

  } catch (error) {
    console.error('[Newsletter] Verification error:', {
      name: error.name,
      message: error.message,
    });

    return res.status(500).send(
      htmlPage(
        '<h2>Something went wrong</h2><p>Please try again later.</p>'
      )
    );
  }
};

// ============================================================
// SHOW UNSUBSCRIBE PAGE
// GET /api/newsletter/unsubscribe?token=...
// ============================================================

exports.showUnsubscribe = async (req, res) => {
  try {
    const token = String(req.query.token || '');

    if (!isValidToken(token)) {
      return res.status(400).send(
        htmlPage('<h2>Invalid unsubscribe link</h2>')
      );
    }

    return res.status(200).send(
      htmlPage(`
        <h2>Unsubscribe from our newsletter?</h2>

        <p>
          We are sorry to see you go. Confirm below if you
          no longer want to receive our emails.
        </p>

        <form method="POST"
              action="${PUBLIC_API_URL}/newsletter/unsubscribe">

          <input
            type="hidden"
            name="token"
            value="${escapeHtml(token)}"
          >

          <button type="submit"
            style="
              background:#087653;
              color:#ffffff;
              border:0;
              border-radius:7px;
              padding:13px 24px;
              cursor:pointer;
            ">
            Confirm unsubscribe
          </button>

        </form>
      `)
    );

  } catch (error) {
    console.error('[Newsletter] Unsubscribe page error:', {
      message: error.message,
    });

    return res.status(500).send(
      htmlPage('<h2>Unable to load unsubscribe page</h2>')
    );
  }
};

// ============================================================
// UNSUBSCRIBE
// POST /api/newsletter/unsubscribe
// ============================================================

exports.unsubscribe = async (req, res) => {
  try {
    const token = String(req.body?.token || '');

    if (!isValidToken(token)) {
      return res.status(400).send(
        htmlPage('<h2>Invalid unsubscribe link</h2>')
      );
    }

    const subscriber = await NewsletterSubscriber.findOne({
      unsubscribe_token_hash: hashToken(token),
      status: 'active',
    }).select('+unsubscribe_token_hash');

    if (!subscriber) {
      return res.status(200).send(
        htmlPage(
          successMessage(
            'You are already unsubscribed or the link is invalid.'
          )
        )
      );
    }

    subscriber.status = 'unsubscribed';
    subscriber.unsubscribed_at = new Date();

    await subscriber.save();

    return res.status(200).send(
      htmlPage(
        successMessage(
          'You have been unsubscribed successfully.'
        )
      )
    );

  } catch (error) {
    console.error('[Newsletter] Unsubscribe error:', {
      name: error.name,
      message: error.message,
    });

    return res.status(500).send(
      htmlPage(
        '<h2>Unable to unsubscribe</h2><p>Please try again later.</p>'
      )
    );
  }
};

// ============================================================
// NEWSLETTER STATISTICS
// GET /api/newsletter/admin/stats
// ============================================================

exports.getStats = async (req, res) => {
  try {
    const [
      active,
      pending,
      unsubscribed,
      campaigns,
    ] = await Promise.all([
      NewsletterSubscriber.countDocuments({
        status: 'active',
      }),

      NewsletterSubscriber.countDocuments({
        status: 'pending',
      }),

      NewsletterSubscriber.countDocuments({
        status: 'unsubscribed',
      }),

      NewsletterCampaign.countDocuments(),
    ]);

    return res.json({
      subscribers: {
        active,
        pending,
        unsubscribed,
        total: active + pending + unsubscribed,
      },
      campaigns,
    });

  } catch (error) {
    console.error('[Newsletter] Stats error:', {
      name: error.name,
      message: error.message,
    });

    return res.status(500).json({
      error: 'Unable to load newsletter statistics.',
    });
  }
};

// ============================================================
// GET SUBSCRIBERS
// GET /api/newsletter/admin/subscribers
// ============================================================

exports.getSubscribers = async (req, res) => {
  try {
    const page = Math.max(
      1,
      parseInt(req.query.page, 10) || 1
    );

    const limit = Math.min(
      100,
      Math.max(
        1,
        parseInt(req.query.limit, 10) || 20
      )
    );

    const status = String(
      req.query.status || ''
    ).trim();

    const search = String(
      req.query.search || ''
    ).trim();

    const filter = {};

    if (
      ['pending', 'active', 'unsubscribed'].includes(status)
    ) {
      filter.status = status;
    }

    if (search) {
      const escapedSearch = search.replace(
        /[.*+?^${}()|[\]\\]/g,
        '\\$&'
      );

      filter.email = {
        $regex: escapedSearch,
        $options: 'i',
      };
    }

    const [subscribers, total] = await Promise.all([
      NewsletterSubscriber.find(filter)
        .select(
          'email status source consent_at verified_at unsubscribed_at created_at'
        )
        .sort({
          created_at: -1,
        })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),

      NewsletterSubscriber.countDocuments(filter),
    ]);

    return res.json({
      subscribers,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });

  } catch (error) {
    console.error('[Newsletter] Subscriber listing error:', {
      name: error.name,
      message: error.message,
    });

    return res.status(500).json({
      error: 'Unable to load subscribers.',
    });
  }
};

// ============================================================
// CREATE CAMPAIGN
// POST /api/newsletter/admin/campaigns
// ============================================================

exports.createCampaign = async (req, res) => {
  try {
    const subject = String(
      req.body?.subject || ''
    ).trim();

    const previewText = String(
      req.body?.preview_text || ''
    ).trim();

    const content = String(
      req.body?.content || ''
    ).trim();

    if (
      !subject ||
      subject.length > MAX_SUBJECT_LENGTH
    ) {
      return res.status(400).json({
        error:
          `A subject between 1 and ${MAX_SUBJECT_LENGTH} characters is required.`,
      });
    }

    if (
      !content ||
      content.length > MAX_CAMPAIGN_CONTENT
    ) {
      return res.status(400).json({
        error:
          `Campaign content is required and must not exceed ${MAX_CAMPAIGN_CONTENT} characters.`,
      });
    }

    if (previewText.length > MAX_PREVIEW_LENGTH) {
      return res.status(400).json({
        error:
          `Preview text cannot exceed ${MAX_PREVIEW_LENGTH} characters.`,
      });
    }

    const campaign = await NewsletterCampaign.create({
      subject,
      preview_text: previewText,
      content,
      status: 'draft',
      created_by: req.user.id,
    });

    return res.status(201).json({
      message: 'Newsletter campaign saved as a draft.',
      campaign,
    });

  } catch (error) {
    console.error('[Newsletter] Campaign creation error:', {
      name: error.name,
      message: error.message,
    });

    return res.status(500).json({
      error: 'Unable to create campaign.',
    });
  }
};

// ============================================================
// GET CAMPAIGNS
// GET /api/newsletter/admin/campaigns
// ============================================================

exports.getCampaigns = async (req, res) => {
  try {
    const page = Math.max(
      1,
      parseInt(req.query.page, 10) || 1
    );

    const limit = Math.min(
      100,
      Math.max(
        1,
        parseInt(req.query.limit, 10) || 20
      )
    );

    const [campaigns, total] = await Promise.all([
      NewsletterCampaign.find()
        .sort({
          created_at: -1,
        })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),

      NewsletterCampaign.countDocuments(),
    ]);

    return res.json({
      campaigns,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });

  } catch (error) {
    console.error('[Newsletter] Campaign listing error:', {
      name: error.name,
      message: error.message,
    });

    return res.status(500).json({
      error: 'Unable to load campaigns.',
    });
  }
};

// ============================================================
// SEND CAMPAIGN
// POST /api/admin/campaigns/:id/send
// ============================================================

exports.sendCampaign = async (req, res) => {
  let campaign = null;

  try {
    const campaignId = req.params.id;

    // 1. Validate ID.
    if (!isValidObjectId(campaignId)) {
      return res.status(400).json({
        error: 'Invalid campaign ID.',
      });
    }

    // 2. Atomically claim the draft.
    campaign = await NewsletterCampaign.findOneAndUpdate(
      {
        _id: campaignId,
        status: 'draft',
      },
      {
        $set: {
          status: 'sending',
          started_at: new Date(),
          recipient_count: 0,
          sent_count: 0,
          failed_count: 0,
          failure_reason: '',
        },
      },
      {
        new: true,
        runValidators: true,
      }
    );

    if (!campaign) {
      const existingCampaign =
        await NewsletterCampaign.findById(campaignId);

      if (!existingCampaign) {
        return res.status(404).json({
          error: 'Campaign not found.',
        });
      }

      return res.status(409).json({
        error: 'Only draft campaigns can be sent.',
      });
    }

    // 3. Validate campaign content.
    const subject = String(
      campaign.subject || ''
    ).trim();

    const previewText = String(
      campaign.preview_text || ''
    ).trim();

    if (!subject || !campaign.content) {
      throw new Error(
        'Campaign subject and email content are required.'
      );
    }

    const {
      html: campaignHtml,
      text: campaignText,
    } = prepareCampaignContent(campaign.content);

    // 4. Get active subscribers.
    const subscribers = await NewsletterSubscriber.find({
      status: 'active',
    }).select('email status');

    if (!subscribers.length) {
      campaign.status = 'failed';

      campaign.failure_reason =
        'There are no active subscribers to receive this campaign.';

      campaign.completed_at = new Date();

      await campaign.save();

      return res.status(400).json({
        error:
          'There are no active subscribers to receive this campaign.',
      });
    }

    // 5. Initialize recipient count.
    campaign.recipient_count = subscribers.length;

    await campaign.save();

    console.info('[Newsletter] Campaign started:', {
      campaignId: campaign._id,
      recipients: subscribers.length,
      subject,
    });

    // 6. Send in batches.
    for (
      let i = 0;
      i < subscribers.length;
      i += CAMPAIGN_BATCH_SIZE
    ) {
      const batch = subscribers.slice(
        i,
        i + CAMPAIGN_BATCH_SIZE
      );

      const results = await Promise.allSettled(
        batch.map(async (subscriber) => {
          const token = createUnsubscribeToken(subscriber);

          const url = unsubscribeUrl(token);

          // Hidden preheader.
          const preheader = createHiddenPreheader(
            previewText
          );

          // Email body.
          // Subject is deliberately NOT inserted here.
          const emailBody = `
            ${preheader}

            <div style="
              font-family:Arial,sans-serif;
              line-height:1.8;
              color:#333333;
            ">
              ${campaignHtml}
            </div>

            ${createUnsubscribeFooter(url)}
          `;

          const html = newsletterEmailLayout(emailBody);

          const text = [
            campaignText,
            '',
            'Unsubscribe from our newsletter:',
            url,
          ].join('\n');

          // IMPORTANT:
          // Send HTML as HTML, not as escaped text.
          await sendNewsletterEmail({
            to: subscriber.email,
            subject,
            html,
            text,
          });

          return subscriber._id;
        })
      );

      // 7. Update delivery results.
      for (const result of results) {
        if (result.status === 'fulfilled') {
          campaign.sent_count += 1;
        } else {
          campaign.failed_count += 1;

          console.error(
            '[Newsletter] Email delivery failed:',
            result.reason?.message || result.reason
          );
        }
      }

      // 8. Persist batch progress.
      campaign.last_batch_at = new Date();

      await campaign.save();

      console.info('[Newsletter] Batch completed:', {
        campaignId: campaign._id,
        processed: Math.min(
          i + batch.length,
          subscribers.length
        ),
        total: subscribers.length,
        sent: campaign.sent_count,
        failed: campaign.failed_count,
      });
    }

    // 9. Final campaign status.
    campaign.status =
      campaign.failed_count === 0
        ? 'sent'
        : 'failed';

    campaign.completed_at = new Date();

    campaign.failure_reason =
      campaign.failed_count > 0
        ? `${campaign.failed_count} email(s) could not be delivered.`
        : '';

    await campaign.save();

    console.info('[Newsletter] Campaign completed:', {
      campaignId: campaign._id,
      recipients: campaign.recipient_count,
      sent: campaign.sent_count,
      failed: campaign.failed_count,
      status: campaign.status,
    });

    return res.status(200).json({
      message: 'Campaign sending process completed.',
      campaign: {
        id: campaign._id,
        status: campaign.status,
        recipient_count: campaign.recipient_count,
        sent_count: campaign.sent_count,
        failed_count: campaign.failed_count,
      },
    });

  } catch (error) {
    console.error('[Newsletter] Campaign sending error:', {
      campaignId: campaign?._id || req.params.id,
      name: error.name,
      message: error.message,
      stack: error.stack,
    });

    // 10. Record campaign failure.
    if (campaign) {
      try {
        campaign.status = 'failed';

        campaign.failure_reason = String(
          error.message || 'Campaign sending failed'
        ).slice(0, 2000);

        campaign.completed_at = new Date();

        await campaign.save();

      } catch (saveError) {
        console.error(
          '[Newsletter] Could not save campaign failure:',
          {
            campaignId: campaign._id,
            message: saveError.message,
          }
        );
      }
    }

    return res.status(500).json({
      error:
        'Campaign sending failed. Check the campaign record and server logs.',
    });
  }
};