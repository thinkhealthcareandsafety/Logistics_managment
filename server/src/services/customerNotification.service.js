const Shipment = require('../models/Shipment');
const env = require('../config/env');
const logger = require('../config/logger');
const { resolveDeliveredAt } = require('../utils/deliveredAt');
const { sendDeliveryFeedbackEmail, isEmailConfigured } = require('./email.service');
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
 * The delivery-receipt link for the "Delivered" email - always, until someone has
 * confirmed the receipt. Email only: receipts are never asked for on WhatsApp.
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

async function notifyCustomerDelivered(shipment) {
  if (shipment.deliveryNoticeSentAt || isInbound(shipment)) return false;

  const { email, phone } = shipment.customerInfo || {};
  if (!email && !phone) {
    logger.debug(`${shipment.trackingNumber} delivered but has no customer contact - skipping thank-you`);
    return false;
  }

  const { trackingUrl, feedbackUrl } = customerLinks(shipment);
  const receiptUrl = email ? await deliveredReceiptUrl(shipment) : null;
  const results = await Promise.allSettled([
    email ? sendDeliveryFeedbackEmail({ to: email, shipment, trackingUrl, feedbackUrl, receiptUrl }) : null,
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

/** A reminder goes once, this long after the link first went out, if nobody has confirmed. */
const RECEIPT_REMINDER_HOURS = 48;

/**
 * Makes sure every delivered shipment's client is asked to confirm receipt - our proof
 * that the invoice and delivery challan reached them. Runs on every refresh cycle:
 *
 *  1. Delivered, the "Delivered" thank-you already went out, but the receipt link
 *     wasn't in it (WhatsApp got through and the email didn't, or the email was added
 *     to the shipment later) - email the link on its own.
 *  2. The link went out two days ago and nobody has confirmed - one reminder.
 *
 * Shipments still waiting for the thank-you are left to retryPendingDeliveryNotices,
 * which carries the link itself - so a client is never sent two in a row.
 */
async function sendPendingReceiptRequests() {
  if (!env.receiptAutoSend || !isEmailConfigured()) return { requested: 0, reminded: 0 };
  const { sendReceiptRequestEmail } = require('./email.service');
  const { receiptLink } = require('./receipt.service');
  const since = new Date(Date.now() - RETRY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const remindBefore = new Date(Date.now() - RECEIPT_REMINDER_HOURS * 60 * 60 * 1000);

  const candidates = await Shipment.find({
    status: 'delivered',
    isArchived: false,
    direction: { $ne: 'inbound' },
    'receipt.confirmedAt': null,
    'customerInfo.email': { $nin: [null, ''] },
    $or: [
      { deliveryNoticeSentAt: { $ne: null }, receiptEmailSentAt: null },
      { receiptEmailSentAt: { $ne: null, $lte: remindBefore }, receiptReminderSentAt: null },
    ],
  });

  let requested = 0;
  let reminded = 0;
  for (const shipment of candidates) {
    if (new Date(deliveredAt(shipment)) < since) continue;
    const reminder = Boolean(shipment.receiptEmailSentAt);
    try {
      const ok = await sendReceiptRequestEmail({ to: shipment.customerInfo.email, shipment, receiptUrl: await receiptLink(shipment), reminder });
      if (!ok) continue;
      if (reminder) {
        shipment.receiptReminderSentAt = new Date();
        reminded += 1;
      } else {
        shipment.receiptEmailSentAt = new Date();
        requested += 1;
      }
      await shipment.save();
    } catch (err) {
      logger.error(`Receipt request for ${shipment.trackingNumber} failed: ${err.message}`);
    }
  }
  if (requested || reminded) logger.info(`Delivery receipt links: ${requested} sent, ${reminded} reminders`);
  return { requested, reminded };
}

module.exports = {
  sendPendingReceiptRequests,
  notifyCustomerBooked,
  notifyCustomerStage,
  notifyCustomerDelivered,
  retryPendingDeliveryNotices,
  deliveryChannels,
  customerLinks,
  RETRY_WINDOW_DAYS,
};
