const Shipment = require('../models/Shipment');
const env = require('../config/env');
const logger = require('../config/logger');
const { resolveDeliveredAt } = require('../utils/deliveredAt');
const { sendDeliveryFeedbackEmail, sendReceiptRequestEmail, isEmailConfigured } = require('./email.service');
const { sendWhatsAppDeliveryMessage, sendWhatsAppBookedMessage, sendWhatsAppCustomerStatus, isWhatsAppConfigured } = require('./whatsapp.service');

/** How long after delivery we keep trying to get the thank-you out. */
const RETRY_WINDOW_DAYS = 7;
/** Stage messages only for shipments sent in the last couple of weeks - never old ones. */
const STAGE_MESSAGE_DAYS = 15;

/**
 * Links handed to the customer. Both are public and keyed by tracking number - the
 * number itself is the credential, same model as the tracking page, so there's no
 * account for the customer to create and no token to expire.
 */
function customerLinks(shipment) {
  const awb = encodeURIComponent(shipment.trackingNumber);
  return {
    trackingUrl: `${env.clientUrl}/track/${awb}`,
    feedbackUrl: `${env.clientUrl}/feedback/${awb}`,
  };
}

/**
 * The delivery-receipt link for the "please confirm" email on delivery - only while
 * automatic receipt emails are on (RECEIPT_AUTO_SEND) and nobody has confirmed yet.
 * Email only: receipts are never asked for on WhatsApp.
 */
async function deliveredReceiptUrl(shipment) {
  if (!env.receiptAutoSend || shipment.receipt?.confirmedAt) return null;
  return require('./receipt.service').receiptLink(shipment);
}

/** Which ways of reaching a customer are actually connected on this server. */
function deliveryChannels() {
  return { email: isEmailConfigured(), whatsapp: isWhatsAppConfigured() };
}

/**
 * Fires once, when a shipment first reaches `delivered`: thanks the customer, links
 * the feedback form, and includes the tracking link so they can still pull up the
 * delivery details later.
 *
 * This goes to the *customer* on the shipment, not the dashboard user - a different
 * recipient from notifyStatusChange, which is why it lives in its own service.
 *
 * Guarded by `deliveryNoticeSentAt` on the shipment: carriers do re-issue checkpoints,
 * and a manual re-sync shouldn't mail the same customer twice. The caller saves.
 */
/** Something we bought, coming to us: the "customer" is the supplier - never message them. */
const isInbound = (shipment) => shipment.direction === 'inbound';

async function notifyCustomerDelivered(shipment, { manual = false } = {}) {
  if (shipment.deliveryNoticeSentAt || isInbound(shipment)) return false;

  const { phone } = shipment.customerInfo || {};
  // No client email goes out by itself while automatic emails are off (RECEIPT_AUTO_SEND) -
  // only when someone presses send. WhatsApp has its own pause switch.
  const email = manual || env.receiptAutoSend ? shipment.customerInfo?.email : '';
  if (!email && !phone) {
    logger.debug(`${shipment.trackingNumber} delivered - no client email to send to automatically (or automatic emails are off) - skipping thank-you`);
    return false;
  }

  const { trackingUrl, feedbackUrl } = customerLinks(shipment);
  const receiptUrl = email ? await deliveredReceiptUrl(shipment) : null;
  // Automatic receipt emails on: the client gets "Delivered - please confirm" (email 1);
  // the feedback request follows in the thank-you once they confirm. Off: the usual
  // thank-you + feedback email.
  const results = await Promise.allSettled([
    email
      ? receiptUrl
        ? sendReceiptRequestEmail({ to: email, shipment, receiptUrl, stage: 'first' })
        : sendDeliveryFeedbackEmail({ to: email, shipment, trackingUrl, feedbackUrl })
      : null,
    phone ? sendWhatsAppDeliveryMessage({ to: phone, shipment, trackingUrl, feedbackUrl, receiptUrl: null }) : null,
  ]);

  // Only stamp the shipment if something actually went out. If email and WhatsApp are
  // both unconfigured the customer got nothing, and the retry below tries again
  // rather than silently marking them as notified.
  const delivered = results.some((r) => r.status === 'fulfilled' && r.value === true);
  // The receipt link went out in that email - the confirmation dashboard counts on this.
  if (receiptUrl && results[0].status === 'fulfilled' && results[0].value === true) shipment.receiptEmailSentAt = new Date();
  if (delivered) {
    shipment.deliveryNoticeSentAt = new Date();
    logger.info(`Sent delivery thank-you + feedback request for ${shipment.trackingNumber}`);
  }
  return delivered;
}

const isRecent = (shipment) =>
  Date.now() - new Date(shipment.shippingDate || shipment.createdAt || Date.now()).getTime() <= STAGE_MESSAGE_DAYS * 24 * 60 * 60 * 1000;

/**
 * WhatsApp to the customer at each stage - booked, in transit (picked up), out for
 * delivery - once each (the caller saves); the delivered thank-you is
 * notifyCustomerDelivered. One message per stage, not per courier scan: a shipment
 * passes through many hubs and every message is billed. Off with
 * WHATSAPP_CUSTOMER_UPDATES=false.
 */
async function notifyCustomerBooked(shipment) {
  const phone = shipment.customerInfo?.phone;
  if (!env.anantya.customerUpdates || shipment.bookedNoticeSentAt || !phone || isInbound(shipment) || !isWhatsAppConfigured()) return false;
  if (shipment.status === 'delivered' || !isRecent(shipment)) return false;
  const { trackingUrl } = customerLinks(shipment);
  const ok = await sendWhatsAppBookedMessage({ to: phone, shipment, trackingUrl });
  if (ok) shipment.bookedNoticeSentAt = new Date();
  return ok;
}

const STAGE_STAMP = { in_transit: 'inTransitNoticeSentAt', out_for_delivery: 'outForDeliveryNoticeSentAt' };

/** The in-transit or out-for-delivery message, if the shipment is at that stage and hasn't had it. */
async function notifyCustomerStage(shipment) {
  const stamp = STAGE_STAMP[shipment.status];
  const phone = shipment.customerInfo?.phone;
  if (!stamp || !env.anantya.customerUpdates || shipment[stamp] || !phone || isInbound(shipment) || !isWhatsAppConfigured()) return false;
  // Already out for delivery? "In transit" would be old news.
  if (shipment.status === 'in_transit' && shipment.outForDeliveryNoticeSentAt) return false;
  if (!isRecent(shipment)) return false;
  const { trackingUrl } = customerLinks(shipment);
  const ok = await sendWhatsAppCustomerStatus({ to: phone, shipment, status: shipment.status, trackingUrl });
  if (ok) shipment[stamp] = new Date();
  return ok;
}

function deliveredAt(shipment) {
  return resolveDeliveredAt(shipment) || shipment.updatedAt;
}

/**
 * The safety net for the automation. The refresh job stops polling a shipment once
 * it's delivered, so if the thank-you couldn't go out at that moment (email/WhatsApp
 * not connected yet, provider down) nothing would ever try again. This sweeps
 * recently delivered shipments that still haven't been sent one, on every cycle.
 */
async function retryPendingDeliveryNotices() {
  const channels = deliveryChannels();
  if (!channels.email && !channels.whatsapp) return { attempted: 0, sent: 0 };

  const since = new Date(Date.now() - RETRY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const pending = await Shipment.find({
    status: 'delivered',
    isArchived: false,
    deliveryNoticeSentAt: null,
    direction: { $ne: 'inbound' },
    $or: [{ 'customerInfo.email': { $nin: [null, ''] } }, { 'customerInfo.phone': { $nin: [null, ''] } }],
  });

  let attempted = 0;
  let sent = 0;
  for (const shipment of pending) {
    if (new Date(deliveredAt(shipment)) < since) continue;
    attempted += 1;
    if (await notifyCustomerDelivered(shipment)) {
      await shipment.save();
      sent += 1;
    }
  }
  if (attempted) logger.info(`Delivery thank-you retry: sent ${sent}/${attempted}`);
  return { attempted, sent };
}

// ─────────────────────────── Delivery receipt schedule ───────────────────────────

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Reminder 1: this long after the "please confirm" email, if nobody has confirmed. */
const RECEIPT_REMINDER_AFTER = 2 * DAY;
/** Final reminder (CC sales): this long after delivery - at least a day after reminder 1. */
const RECEIPT_FINAL_AFTER = 5 * DAY;
/** Never chase a delivery older than this. */
const RECEIPT_WINDOW = 10 * DAY;

/**
 * Reminders wait for a sensible hour: 10 AM to 8 PM India time, Monday to Saturday.
 * Anything due outside that goes out at the next sweep inside it.
 */
function isSendingHours(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * HOUR); // read the UTC fields as IST
  const hour = ist.getUTCHours();
  return ist.getUTCDay() !== 0 && hour >= 10 && hour < 20;
}

/**
 * The next receipt email in the sequence, whether or not it's due yet:
 * first -> reminder -> final -> null (all three sent).
 */
function nextReceiptStage(shipment) {
  if (!shipment.receiptEmailSentAt) return 'first';
  if (!shipment.receiptReminderSentAt) return 'reminder';
  if (!shipment.receiptFinalReminderSentAt) return 'final';
  return null;
}

/**
 * Which receipt email is due for this shipment by the schedule, if any:
 * first | reminder | final | null. Used by the automatic sweep and, while that's
 * off, to suggest who staff should email today.
 */
function receiptStageSuggested(shipment, now = Date.now()) {
  if (shipment.receipt?.confirmedAt || shipment.status !== 'delivered' || isInbound(shipment)) return null;
  const delivered = new Date(deliveredAt(shipment)).getTime();
  if (now - delivered > RECEIPT_WINDOW) return null;
  if (!shipment.receiptEmailSentAt) return 'first';
  if (!shipment.receiptReminderSentAt) {
    return now - new Date(shipment.receiptEmailSentAt).getTime() >= RECEIPT_REMINDER_AFTER ? 'reminder' : null;
  }
  if (!shipment.receiptFinalReminderSentAt) {
    const sinceReminder = now - new Date(shipment.receiptReminderSentAt).getTime();
    return now - delivered >= RECEIPT_FINAL_AFTER && sinceReminder >= DAY ? 'final' : null;
  }
  return null; // all three sent - staff follow up by phone
}

/** The automatic sweep's version: as suggested, but "first" only once the delivery email has gone. */
function receiptStageDue(shipment, now = Date.now()) {
  // Still waiting for the delivery email itself? retryPendingDeliveryNotices sends
  // "please confirm" as part of it - don't send two.
  if (!shipment.receiptEmailSentAt && !shipment.deliveryNoticeSentAt) return null;
  return receiptStageSuggested(shipment, now);
}

const STAGE_STAMPS = { first: 'receiptEmailSentAt', reminder: 'receiptReminderSentAt', final: 'receiptFinalReminderSentAt' };

/**
 * Sends one receipt email (first / reminder / final - final CCs sales) and stamps it on
 * the shipment. Returns false if the email didn't go.
 */
async function sendReceiptStage(shipment, stage, to = shipment.customerInfo?.email) {
  const { receiptLink } = require('./receipt.service');
  const ok = await sendReceiptRequestEmail({ to, shipment, receiptUrl: await receiptLink(shipment), stage });
  if (!ok) return false;
  shipment[STAGE_STAMPS[stage]] = new Date();
  await shipment.save();
  return true;
}

/**
 * "Send all suggested" from the Delivery confirmation page: every one of this user's
 * unconfirmed deliveries whose next email is due today, sent now (staff clicked it, so
 * no sending-hours wait). Returns what went and what didn't.
 */
async function sendSuggestedReceiptRequests(userId) {
  const candidates = await Shipment.find({
    createdBy: userId,
    status: 'delivered',
    direction: { $ne: 'inbound' },
    'receipt.confirmedAt': null,
    'customerInfo.email': { $nin: [null, ''] },
    receiptFinalReminderSentAt: null,
  });
  const result = { first: 0, reminder: 0, final: 0, failed: [] };
  for (const shipment of candidates) {
    const stage = receiptStageSuggested(shipment);
    if (!stage) continue;
    try {
      if (await sendReceiptStage(shipment, stage)) result[stage] += 1;
      else result.failed.push(shipment.trackingNumber);
    } catch (err) {
      logger.error(`Receipt ${stage} email for ${shipment.trackingNumber} failed: ${err.message}`);
      result.failed.push(shipment.trackingNumber);
    }
  }
  return result;
}

/**
 * The receipt schedule (only with RECEIPT_AUTO_SEND=true), run on every refresh cycle:
 *   day 0  "Delivered - please confirm"   (on delivery; here only if that email missed it)
 *   day 2  reminder
 *   day 5  final reminder, CC sales
 *   then   stop - the shipment shows "Not confirmed" for staff to follow up.
 * Stops the moment anyone confirms. Reminders only go out 10 AM-8 PM IST, Mon-Sat.
 */
async function sendPendingReceiptRequests() {
  if (!env.receiptAutoSend || !isEmailConfigured()) return { first: 0, reminder: 0, final: 0 };
  const counts = { first: 0, reminder: 0, final: 0 };
  if (!isSendingHours()) return counts;

  const candidates = await Shipment.find({
    status: 'delivered',
    isArchived: false,
    direction: { $ne: 'inbound' },
    'receipt.confirmedAt': null,
    'customerInfo.email': { $nin: [null, ''] },
    receiptFinalReminderSentAt: null,
  });

  for (const shipment of candidates) {
    const stage = receiptStageDue(shipment);
    if (!stage) continue;
    try {
      if (!(await sendReceiptStage(shipment, stage))) continue;
      counts[stage] += 1;
    } catch (err) {
      logger.error(`Receipt ${stage} email for ${shipment.trackingNumber} failed: ${err.message}`);
    }
  }
  if (counts.first || counts.reminder || counts.final) {
    logger.info(`Delivery receipt emails: ${counts.first} first, ${counts.reminder} reminders, ${counts.final} final`);
  }
  return counts;
}

/**
 * Right after a receipt is confirmed:
 *  - the client gets a thank-you with a copy of what was confirmed and the feedback
 *    link (only with RECEIPT_AUTO_SEND=true, like every automatic client email here);
 *  - if the invoice or challan didn't come, our team is told (RECEIPT_ALERT_EMAIL, else
 *    the shipment's owner) - internal, so it goes whenever email is set up.
 * Never throws: a failed email mustn't undo a saved receipt.
 */
async function notifyReceiptConfirmed(shipment, receipt) {
  if (!isEmailConfigured()) return;
  const { sendReceiptConfirmedEmail, sendMissingPapersAlert } = require('./email.service');
  const clientEmail = shipment.customerInfo?.email;
  if (env.receiptAutoSend && clientEmail && !isInbound(shipment)) {
    await sendReceiptConfirmedEmail({ to: clientEmail, shipment, receipt, feedbackUrl: customerLinks(shipment).feedbackUrl }).catch((err) =>
      logger.error(`Receipt thank-you for ${shipment.trackingNumber} failed: ${err.message}`)
    );
  }
  if (receipt.checks?.invoice === false || receipt.checks?.challan === false) {
    let to = env.contact.receiptAlertEmail;
    if (!to) {
      const owner = await require('../models/User').findById(shipment.createdBy).select('email').lean();
      to = owner?.email;
    }
    if (to) {
      await sendMissingPapersAlert({ to, shipment, receipt, shipmentUrl: `${env.clientUrl}/shipments/${shipment._id}` }).catch((err) =>
        logger.error(`Missing-papers alert for ${shipment.trackingNumber} failed: ${err.message}`)
      );
    }
  }
}

module.exports = {
  sendPendingReceiptRequests,
  notifyReceiptConfirmed,
  receiptStageDue,
  receiptStageSuggested,
  nextReceiptStage,
  sendReceiptStage,
  sendSuggestedReceiptRequests,
  isSendingHours,
  notifyCustomerBooked,
  notifyCustomerStage,
  notifyCustomerDelivered,
  retryPendingDeliveryNotices,
  deliveryChannels,
  customerLinks,
  RETRY_WINDOW_DAYS,
};
