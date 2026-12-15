const nodemailer = require('nodemailer');
const env = require('../config/env');
const logger = require('../config/logger');

let transporter = null;

function getTransporter() {
  if (!env.smtp.host) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: env.smtp.host,
      port: env.smtp.port,
      secure: env.smtp.secure,
      auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
      // Fail fast instead of nodemailer's 2-minute default: a blocked or slow mail
      // server shouldn't keep a "Send" button spinning.
      connectionTimeout: 15_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
  }
  return transporter;
}

const STATUS_LABELS = {
  pending: 'Pending',
  in_transit: 'In Transit',
  out_for_delivery: 'Out for Delivery',
  delivered: 'Delivered',
  exception: 'Exception',
};

/** Minimal HTML escaping - every value below is user- or carrier-supplied. */
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function shell(inner) {
  return `
    <div style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; max-width: 480px; margin: auto;">
      <div style="background:#0f4c5c; padding: 20px 24px; border-radius: 8px 8px 0 0;">
        <h2 style="color:#fff; margin:0; font-size:18px;">SureShip by ThinkHealth</h2>
      </div>
      <div style="border:1px solid #e5e7eb; border-top:none; padding: 24px; border-radius: 0 0 8px 8px;">
        ${inner}
      </div>
    </div>`;
}

function button(href, label, background) {
  return `<a href="${esc(href)}" style="display:inline-block; background:${background}; color:#fff; text-decoration:none; font-weight:600; font-size:14px; padding:11px 20px; border-radius:8px;">${esc(label)}</a>`;
}

function buildStatusEmail({ shipment, checkpoint, trackingUrl }) {
  const statusLabel = STATUS_LABELS[checkpoint.status] || checkpoint.status;
  const subject = `Shipment ${shipment.trackingNumber} is now ${statusLabel}`;
  const html = shell(`
        <p style="font-size:16px; color:#111827;">
          Shipment <strong>${esc(shipment.trackingNumber)}</strong> (${esc(shipment.carrierName || shipment.carrierCode)})
          is now <strong>${esc(statusLabel)}</strong>.
        </p>
        <table style="width:100%; font-size:14px; color:#374151; margin-top:12px;">
          <tr><td style="padding:4px 0; color:#6b7280;">Location</td><td>${esc(checkpoint.location || '—')}</td></tr>
          <tr><td style="padding:4px 0; color:#6b7280;">Details</td><td>${esc(checkpoint.description || '—')}</td></tr>
          <tr><td style="padding:4px 0; color:#6b7280;">Time</td><td>${esc(new Date(checkpoint.checkpointTime).toLocaleString())}</td></tr>
          ${shipment.customerInfo?.name ? `<tr><td style="padding:4px 0; color:#6b7280;">Customer</td><td>${esc(shipment.customerInfo.name)}</td></tr>` : ''}
        </table>
        ${trackingUrl ? `<p style="margin-top:20px;">${button(trackingUrl, 'View live tracking', '#0f4c5c')}</p>` : ''}`);
  return { subject, html };
}

/**
 * The customer-facing delivery message: thanks, a feedback link, and the tracking
 * link so they can still see the full journey after the fact. Sent on delivery while
 * automatic receipt emails are off; with them on, the "please confirm" email goes
 * instead and the feedback link moves to the thank-you after they confirm.
 */
function buildDeliveryFeedbackEmail({ shipment, trackingUrl, feedbackUrl }) {
  const name = shipment.customerInfo?.name;
  const product = shipment.productDetails?.name;
  const subject = `Delivered: ${shipment.trackingNumber} — how did we do?`;
  const html = shell(`
        <p style="font-size:17px; color:#111827; margin:0 0 4px;">
          ${name ? `Hi ${esc(name)},` : 'Hello,'}
        </p>
        <p style="font-size:16px; color:#111827; margin:0 0 16px;">
          <strong>Thank you for choosing ThinkHealth.</strong> Your order has been delivered.
        </p>
        <table style="width:100%; font-size:14px; color:#374151; border-top:1px solid #e5e7eb; padding-top:12px;">
          <tr><td style="padding:6px 0; color:#6b7280;">Tracking number</td><td style="font-family:monospace;">${esc(shipment.trackingNumber)}</td></tr>
          ${product ? `<tr><td style="padding:6px 0; color:#6b7280;">Item</td><td>${esc(product)}</td></tr>` : ''}
        </table>
        <p style="font-size:15px; color:#111827; margin:20px 0 12px;">
          Please take a moment to tell us how it went — it takes under a minute.
        </p>
        <p style="margin:0 0 20px;">${button(feedbackUrl, 'Leave your feedback', '#0f4c5c')}</p>
        <p style="font-size:13px; color:#6b7280; margin:0; border-top:1px solid #e5e7eb; padding-top:16px;">
          Need the delivery details again? <a href="${esc(trackingUrl)}" style="color:#1a525d;">View your tracking page</a>.
        </p>`);
  return { subject, html };
}

// ─────────────────────────── Delivery receipt emails ───────────────────────────

const RELATION_LABELS = {
  self: 'the client',
  security: 'security / watchman',
  reception: 'reception / front desk',
  colleague: 'colleague / staff',
  family: 'family member',
  other: 'someone else',
};

const invoiceNoOf = (s) => s?.zohoInvoice?.number || s?.booking?.invoiceNumber || '';
const challanNoOf = (s) => s?.booking?.challanNumber || '';
const istDate = (d) =>
  d ? new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }) : '';
const istDateTime = (d) =>
  d
    ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '';
const greeting = (s) => `<p style="font-size:16px; color:#111827; margin:0 0 12px;">Dear ${esc(s.customerInfo?.name || 'Customer')},</p>`;
const para = (inner, extra = '') => `<p style="font-size:15px; line-height:1.5; color:#111827; margin:0 0 16px;${extra}">${inner}</p>`;

/** Label / value rows; rows with no value are left out. */
function factsTable(rows) {
  const body = rows
    .filter(([, v]) => v)
    .map(
      ([label, value, strong]) =>
        `<tr><td style="padding:5px 12px 5px 0; color:#6b7280; white-space:nowrap; vertical-align:top;">${esc(label)}</td><td style="padding:5px 0; color:#111827;${strong ? ' font-weight:700;' : ''}">${value}</td></tr>`
    )
    .join('');
  return `<table style="width:100%; font-size:14px; border-collapse:collapse; background:#f8fafc; border:1px solid #e5e7eb; border-radius:8px; margin:0 0 18px;"><tbody><tr><td style="padding:10px 14px;"><table style="border-collapse:collapse; font-size:14px;">${body}</table></td></tr></tbody></table>`;
}

/** Invoice / challan / item / courier / delivered - the block the client checks the box against. */
function orderFacts(s, { heading = true } = {}) {
  const qty = s.productDetails?.quantity;
  const item = s.productDetails?.name ? `${esc(s.productDetails.name)}${qty ? ` · ${esc(qty)} unit${qty === 1 ? '' : 's'}` : ''}` : '';
  return `${heading ? '<p style="font-size:14px; font-weight:700; color:#111827; margin:0 0 6px;">Order details</p>' : ''}${factsTable([
    ['Invoice no.', esc(invoiceNoOf(s)), true],
    ['Delivery challan no.', esc(challanNoOf(s)), true],
    ['Item', item],
    ['Courier', s.carrierName ? `${esc(s.carrierName)} · AWB ${esc(s.trackingNumber)}` : `AWB ${esc(s.trackingNumber)}`],
    ['Delivered on', esc(istDate(s.deliveredAt))],
  ])}`;
}

function signoff({ cc } = {}) {
  const { supportPhone, supportEmail } = env.contact;
  const contact = [supportPhone, supportEmail].filter(Boolean).map(esc).join(' · ');
  return `<p style="font-size:14px; color:#111827; margin:22px 0 0;">Regards,<br><strong>ThinkHealth Logistics</strong>${contact ? `<br><span style="color:#6b7280;">${contact}</span>` : ''}${
    cc ? `<br><span style="color:#6b7280;">CC: ${esc(cc)}</span>` : ''
  }</p>`;
}

const confirmButton = (url) => `<p style="margin:4px 0 0;">${button(url, 'Confirm delivery', '#0f4c5c')}</p>`;

/**
 * Asking the client to confirm receipt. `stage`:
 *  - first:    on delivery (and by hand with "Send link by email")
 *  - reminder: 2 days later, if not confirmed
 *  - final:    day 5, CC sales - after this nothing more is sent
 */
function buildReceiptRequestEmail({ shipment: s, receiptUrl, stage = 'first' }) {
  const invoiceNo = invoiceNoOf(s);
  const product = s.productDetails?.name || 'your order';
  const forInvoice = invoiceNo ? `invoice ${invoiceNo}` : `AWB ${s.trackingNumber}`;
  const helpLine = env.contact.supportPhone ? `call us on ${esc(env.contact.supportPhone)}` : 'contact us';

  if (stage === 'reminder') {
    return {
      subject: `Reminder: please confirm delivery of ${forInvoice}`,
      html: shell(`
        ${greeting(s)}
        ${para(`We haven’t yet received the delivery confirmation for your order delivered on ${esc(istDate(s.deliveredAt) || 'recently')}.`)}
        ${orderFacts(s, { heading: false })}
        ${para('Please take 2 minutes to confirm that you received the parcel along with the invoice and delivery challan.')}
        ${confirmButton(receiptUrl)}
        ${para(`If you haven’t received the parcel, please reply to this email or ${helpLine} so we can check with the courier.`, ' margin-top:18px; font-size:14px; color:#374151;')}
        ${signoff()}`),
    };
  }

  if (stage === 'final') {
    return {
      subject: `Action needed: delivery confirmation pending for ${forInvoice}`,
      html: shell(`
        ${greeting(s)}
        ${para(`This is our final reminder. The delivery confirmation for <strong>${esc(forInvoice)}</strong> (delivered on ${esc(istDate(s.deliveredAt) || 'recently')}) is still pending.`)}
        ${para('We need this confirmation for our records of the invoice and delivery challan handed over with your goods.')}
        ${orderFacts(s, { heading: false })}
        ${confirmButton(receiptUrl)}
        ${para('If there is any problem with the delivery, please reply to this email and our team will help right away.', ' margin-top:18px; font-size:14px; color:#374151;')}
        ${signoff({ cc: env.contact.salesCcEmail })}`),
    };
  }

  return {
    subject: `Delivered: ${product} (${s.trackingNumber}) - please confirm you received it`,
    html: shell(`
        ${greeting(s)}
        ${para('Your ThinkHealth order has been delivered. Thank you for choosing us.')}
        ${orderFacts(s)}
        ${para('Please confirm that the parcel reached you <strong>with the invoice and the delivery challan</strong>. It takes about 2 minutes on a phone, and anyone at your office who received it can do it.')}
        ${confirmButton(receiptUrl)}
        ${signoff()}`),
  };
}

/** Thank-you with a copy of what was confirmed - and the feedback link. */
function buildReceiptConfirmedEmail({ shipment: s, receipt, feedbackUrl }) {
  const invoiceNo = invoiceNoOf(s);
  const challanNo = challanNoOf(s);
  const got = (v) => (v ? '<span style="color:#047857; font-weight:700;">Received</span>' : '<span style="color:#b45309; font-weight:700;">Not received</span>');
  const missing = [receipt.checks?.invoice === false && 'invoice', receipt.checks?.challan === false && 'delivery challan'].filter(Boolean);
  return {
    subject: `Delivery confirmed: ${invoiceNo ? `invoice ${invoiceNo}` : s.trackingNumber} (Ref POD-${s.trackingNumber})`,
    html: shell(`
        ${greeting(s)}
        ${para('Thank you for confirming the delivery. Here is a copy for your records:')}
        ${factsTable([
          ['Reference', `<span style="font-family:monospace;">POD-${esc(s.trackingNumber)}</span>`, true],
          ['Received by', `${esc(receipt.receivedBy)} (${esc(RELATION_LABELS[receipt.relation] || receipt.relation)})`],
          ['Received on', esc(istDateTime(receipt.receivedAt))],
          ['Parcel', got(true)],
          [`Invoice${invoiceNo ? ` ${invoiceNo}` : ''}`, got(receipt.checks?.invoice)],
          [`Delivery challan${challanNo ? ` ${challanNo}` : ''}`, got(receipt.checks?.challan)],
        ])}
        ${missing.length ? para(`We’ll send a copy of the ${missing.join(' and ')} to you shortly.`, ' color:#92400e;') : ''}
        ${feedbackUrl ? `${para('How did we do? Tell us in under a minute.', ' font-size:14px; color:#374151;')}<p style="margin:0;">${button(feedbackUrl, 'Leave your feedback', '#2c8290')}</p>` : ''}
        ${signoff()}`),
  };
}

/** Internal: the receiver said the invoice and/or challan didn't come. */
function buildMissingPapersAlert({ shipment: s, receipt, shipmentUrl }) {
  const missing = [
    receipt.checks?.invoice === false && `Invoice${invoiceNoOf(s) ? ` ${invoiceNoOf(s)}` : ''}`,
    receipt.checks?.challan === false && `Delivery challan${challanNoOf(s) ? ` ${challanNoOf(s)}` : ''}`,
  ].filter(Boolean);
  const what = [receipt.checks?.invoice === false && 'Invoice', receipt.checks?.challan === false && 'Challan'].filter(Boolean).join(' & ');
  return {
    subject: `⚠ ${s.customerInfo?.name || 'Client'}: ${what} NOT received (${s.trackingNumber})`,
    html: shell(`
        ${para(`<strong>${esc(receipt.receivedBy)}</strong> (${esc(RELATION_LABELS[receipt.relation] || receipt.relation)}${receipt.phone ? `, ${esc(receipt.phone)}` : ''}) confirmed delivery of <span style="font-family:monospace;">${esc(s.trackingNumber)}</span> on ${esc(istDateTime(receipt.receivedAt))}, but said the following did not come with the parcel:`)}
        <ul style="margin:0 0 16px; padding-left:20px; font-size:15px; color:#b45309; font-weight:700;">${missing.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>
        ${para(s.customerInfo?.email ? `Please send a copy to <a href="mailto:${esc(s.customerInfo.email)}" style="color:#1a525d;">${esc(s.customerInfo.email)}</a>.` : 'Please send a copy to the client.')}
        <p style="margin:0;">${button(shipmentUrl, 'Open shipment', '#0f4c5c')}</p>`),
  };
}

async function send({ to, cc, subject, html }) {
  const client = getTransporter();
  if (!client) {
    logger.debug('SMTP not configured - skipping email notification');
    return false;
  }
  try {
    await client.sendMail({ from: env.smtp.from, to, ...(cc ? { cc } : {}), subject, html });
    return true;
  } catch (err) {
    logger.error(`Failed to send email to ${to}: ${err.message}`);
    return false;
  }
}

function sendStatusChangeEmail({ to, shipment, checkpoint, trackingUrl }) {
  return send({ to, ...buildStatusEmail({ shipment, checkpoint, trackingUrl }) });
}

function sendDeliveryFeedbackEmail({ to, shipment, trackingUrl, feedbackUrl }) {
  return send({ to, ...buildDeliveryFeedbackEmail({ shipment, trackingUrl, feedbackUrl }) });
}

/** The final reminder copies sales (SALES_CC_EMAIL), so someone can pick up the phone. */
function sendReceiptRequestEmail({ to, shipment, receiptUrl, stage = 'first' }) {
  const cc = stage === 'final' && env.contact.salesCcEmail ? env.contact.salesCcEmail : undefined;
  return send({ to, cc, ...buildReceiptRequestEmail({ shipment, receiptUrl, stage }) });
}

function sendReceiptConfirmedEmail({ to, shipment, receipt, feedbackUrl }) {
  return send({ to, ...buildReceiptConfirmedEmail({ shipment, receipt, feedbackUrl }) });
}

function sendMissingPapersAlert({ to, shipment, receipt, shipmentUrl }) {
  return send({ to, ...buildMissingPapersAlert({ shipment, receipt, shipmentUrl }) });
}

function isEmailConfigured() {
  return Boolean(env.smtp.host);
}

module.exports = {
  sendStatusChangeEmail,
  sendDeliveryFeedbackEmail,
  buildDeliveryFeedbackEmail,
  sendReceiptRequestEmail,
  buildReceiptRequestEmail,
  sendReceiptConfirmedEmail,
  buildReceiptConfirmedEmail,
  sendMissingPapersAlert,
  buildMissingPapersAlert,
  isEmailConfigured,
};
