const crypto = require('crypto');
const Shipment = require('../models/Shipment');
const DeliveryReceipt = require('../models/DeliveryReceipt');
const { RELATIONS, CONDITIONS } = require('../models/DeliveryReceipt');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const env = require('../config/env');
const { syncDeliveredAt } = require('../utils/deliveredAt');

/**
 * Proof of delivery. The receiver - client, watchman, receptionist - opens the receipt
 * link (QR on the delivery slip, or a link the team shares) on their own phone, and
 * gives their name, who they are, a photo and a signature, and ticks what came: the
 * parcel, the invoice, the delivery challan. The link goes to the client by email - in
 * the automatic "Delivered" email, or sent by hand from the shipment page.
 */

const MAX_PHOTOS = 3;

const newToken = () => crypto.randomBytes(18).toString('base64url');

/** The receipt link for a shipment, creating its secret token the first time. */
async function receiptLink(shipment) {
  if (!shipment.receiptToken) {
    // Only if there's still none - two pages asking at once must not end up with two
    // different links, one of which no longer works.
    await Shipment.updateOne({ _id: shipment._id, receiptToken: null }, { $set: { receiptToken: newToken() } });
    const saved = await Shipment.findById(shipment._id).select('receiptToken').lean();
    shipment.receiptToken = saved.receiptToken;
  }
  return `${env.clientUrl}/receive/${shipment.receiptToken}`;
}

/** What a file really is, from its first bytes - never trust the name or the browser's label. */
function imageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

/** The invoice number(s) the client should have got - Zoho's, else the one on the booking. */
function invoiceNumberOf(shipment) {
  return shipment.zohoInvoice?.number || shipment.booking?.invoiceNumber || '';
}
const challanNumberOf = (shipment) => shipment.booking?.challanNumber || '';

/** One optional picture field (invoice / challan photo), checked by its real bytes. */
function imageFile(file, what) {
  if (!file) return undefined;
  const type = imageType(file.buffer);
  if (!type) throw new ApiError(400, `The ${what} photo must be a JPG, PNG or WebP picture`);
  return { data: file.buffer, type };
}

/** "true" / "false" from the form; null when the question wasn't answered. */
function answer(v) {
  if (v === true || v === 'true' || v === 'on' || v === '1' || v === 'yes') return true;
  if (v === false || v === 'false' || v === '0' || v === 'no') return false;
  return null;
}

/**
 * Checks and shapes a submitted receipt (multer files + text fields). `strict` is the
 * receiver's own link: mobile, details and location are required there. Photos (parcel,
 * invoice, challan) are optional for now. Staff recording a receipt the client sent
 * some other way may not have all of that.
 */
function parseReceipt(body = {}, files = {}, shipment, { strict = false } = {}) {
  const receivedBy = text(body.receivedBy, 80);
  if (receivedBy.length < 2) throw new ApiError(400, 'Enter the name of the person who received the parcel');
  const relation = RELATIONS.includes(body.relation) ? body.relation : null;
  if (!relation) throw new ApiError(400, 'Choose who received it (yourself, security, reception...)');
  const relationNote = text(body.relationNote, 80);
  if (strict && relation !== 'self' && relationNote.length < 2) {
    throw new ApiError(400, 'Add a few words about who received it (e.g. Gate 2 guard, store in-charge)');
  }
  const phone = text(body.phone, 20).replace(/[^\d+ -]/g, '');
  if (strict && phone.replace(/\D/g, '').length < 10) throw new ApiError(400, 'Enter a valid 10-digit mobile number');
  const condition = CONDITIONS.includes(body.condition) ? body.condition : 'good';

  const checks = { parcel: answer(body.parcelReceived) === true, invoice: answer(body.invoiceReceived), challan: answer(body.challanReceived) };
  if (!checks.parcel) throw new ApiError(400, 'Tick “Parcel received” to confirm the delivery');
  if (checks.invoice === null) throw new ApiError(400, 'Answer whether the invoice came with the parcel');
  if (checks.challan === null) throw new ApiError(400, 'Answer whether the delivery challan came with the parcel');
  const invoicePhoto = checks.invoice ? imageFile(files.invoicePhoto?.[0], 'invoice') : undefined;
  const challanPhoto = checks.challan ? imageFile(files.challanPhoto?.[0], 'delivery challan') : undefined;

  const sigFile = files.signature?.[0];
  const sigType = imageType(sigFile?.buffer);
  if (!sigType) throw new ApiError(400, 'Add the receiver’s signature');
  const photos = (files.photos || []).slice(0, MAX_PHOTOS).map((f) => {
    const type = imageType(f.buffer);
    if (!type) throw new ApiError(400, 'Photos must be JPG, PNG or WebP pictures');
    return { data: f.buffer, type };
  });

  // The receiver's own clock (they may have filled it in offline and sent it later),
  // kept within sense: not before the shipment left, not in the future.
  let receivedAt = body.receivedAt ? new Date(body.receivedAt) : new Date();
  const earliest = new Date(shipment.shippingDate || shipment.createdAt).getTime() - 24 * 60 * 60 * 1000;
  if (Number.isNaN(receivedAt.getTime()) || receivedAt.getTime() > Date.now() + 10 * 60 * 1000 || receivedAt.getTime() < earliest) {
    receivedAt = new Date();
  }

  const lat = num(body.lat);
  const lng = num(body.lng);
  const validGeo = lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  if (strict && !validGeo) throw new ApiError(400, 'Share your location - it is part of the proof of delivery');
  return {
    receivedBy,
    relation,
    relationNote,
    phone,
    condition,
    checks,
    remarks: text(body.remarks, 500),
    receivedAt,
    photos,
    invoicePhoto,
    challanPhoto,
    documents: { invoiceNumber: invoiceNumberOf(shipment), challanNumber: challanNumberOf(shipment) },
    signature: { data: sigFile.buffer, type: sigType },
    location: validGeo ? { lat, lng, accuracy: num(body.accuracy) } : undefined,
  };
}

/**
 * Saves the receipt (once - a second one is refused until staff reset it), keeps a
 * summary on the shipment, and marks it delivered if the courier hasn't yet.
 */
async function saveReceipt(shipment, fields, { via, user = null, ip = '', userAgent = '' }) {
  if (await DeliveryReceipt.exists({ shipmentId: shipment._id })) {
    throw new ApiError(409, 'Receipt for this shipment has already been confirmed');
  }
  const receipt = await DeliveryReceipt.create({
    ...fields,
    shipmentId: shipment._id,
    via,
    recordedBy: user?._id || null,
    recordedByName: user?.name || '',
    ip: String(ip || '').slice(0, 64),
    userAgent: String(userAgent || '').slice(0, 200),
  });

  shipment.receipt = {
    confirmedAt: receipt.createdAt,
    receivedAt: receipt.receivedAt,
    receivedBy: receipt.receivedBy,
    relation: receipt.relation,
    condition: receipt.condition,
    via,
    invoiceReceived: receipt.checks?.invoice === true,
    challanReceived: receipt.checks?.challan === true,
  };
  if (shipment.status !== 'delivered') {
    shipment.checkpoints.push({
      status: 'delivered',
      statusRaw: 'receipt',
      description: `Received by ${receipt.receivedBy} (${receipt.relation}) - confirmed on the delivery receipt`,
      checkpointTime: receipt.receivedAt,
      source: 'manual',
    });
    shipment.checkpoints.sort((a, b) => new Date(a.checkpointTime) - new Date(b.checkpointTime));
    shipment.status = shipment.checkpoints[shipment.checkpoints.length - 1].status;
    syncDeliveredAt(shipment);
  }
  await shipment.save();
  require('../sockets').emitShipmentUpdate(String(shipment.createdBy), shipment);
  logger.info(`Delivery receipt for ${shipment.trackingNumber}: ${receipt.receivedBy} (${receipt.relation}) via ${via}`);
  // Thank-you copy to the client, and an alert to our team if a paper is missing -
  // in the background, so the receiver isn't kept waiting on email.
  require('./customerNotification.service')
    .notifyReceiptConfirmed(shipment, receipt)
    .catch((err) => logger.error(`After-receipt emails for ${shipment.trackingNumber} failed: ${err.message}`));
  return receipt;
}

/** Removes a wrong receipt; the old link stops working and a fresh one is made when next shared. */
async function resetReceipt(shipment) {
  await DeliveryReceipt.deleteOne({ shipmentId: shipment._id });
  // The "delivered" scan the receipt itself added goes too - the courier's own scans stay.
  const before = shipment.checkpoints.length;
  shipment.checkpoints = shipment.checkpoints.filter((c) => c.statusRaw !== 'receipt');
  if (shipment.checkpoints.length !== before) {
    shipment.status = shipment.checkpoints.length ? shipment.checkpoints[shipment.checkpoints.length - 1].status : 'pending';
    syncDeliveredAt(shipment);
  }
  shipment.receipt = { confirmedAt: null, receivedAt: null, receivedBy: '', relation: '', condition: '', via: '', invoiceReceived: null, challanReceived: null };
  shipment.receiptToken = undefined; // the old link stops working
  shipment.receiptReminderSentAt = null;
  shipment.receiptFinalReminderSentAt = null;
  await shipment.save();
}

/** The receipt without its pictures - counts and flags only. */
function receiptView(r) {
  if (!r) return null;
  return {
    receivedBy: r.receivedBy,
    relation: r.relation,
    relationNote: r.relationNote,
    phone: r.phone,
    condition: r.condition,
    checks: r.checks?.parcel == null ? null : { parcel: r.checks.parcel === true, invoice: r.checks.invoice === true, challan: r.checks.challan === true },
    remarks: r.remarks,
    receivedAt: r.receivedAt,
    confirmedAt: r.createdAt,
    photoCount: r.photos?.length || 0,
    // Works on a receipt loaded without picture bytes too (the type stays).
    hasInvoicePhoto: Boolean(r.invoicePhoto?.type),
    hasChallanPhoto: Boolean(r.challanPhoto?.type),
    documents: { invoiceNumber: r.documents?.invoiceNumber || '', challanNumber: r.documents?.challanNumber || '' },
    location: r.location?.lat != null ? r.location : null,
    via: r.via,
    recordedByName: r.recordedByName,
    ip: r.ip || '',
    userAgent: r.userAgent || '',
  };
}

module.exports = {
  receiptLink,
  parseReceipt,
  saveReceipt,
  resetReceipt,
  receiptView,
  imageType,
  invoiceNumberOf,
  challanNumberOf,
  MAX_PHOTOS,
};
