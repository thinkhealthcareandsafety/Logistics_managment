const multer = require('multer');
const Shipment = require('../models/Shipment');
const DeliveryReceipt = require('../models/DeliveryReceipt');
const User = require('../models/User');
const StockSettings = require('../models/StockSettings');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const {
  receiptLink,
  parseReceipt,
  saveReceipt,
  resetReceipt,
  receiptView,
  invoiceNumberOf,
  challanNumberOf,
  MAX_PHOTOS,
} = require('../services/receipt.service');

/** Photos are shrunk on the phone before sending; these caps stop anything oversized. */
const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: MAX_PHOTOS + 3, fields: 20, fieldSize: 2000 },
}).fields([
  { name: 'photos', maxCount: MAX_PHOTOS },
  { name: 'invoicePhoto', maxCount: 1 },
  { name: 'challanPhoto', maxCount: 1 },
  { name: 'signature', maxCount: 1 },
]);

/** Picture bytes stay out of anything that isn't the image endpoint itself. */
const NO_IMAGE_BYTES = '-photos.data -signature.data -invoicePhoto.data -challanPhoto.data';

/** City and state it's going to - the address entered, else what the courier reports. */
const placeOf = (s) =>
  [s.deliveryAddress?.city, s.deliveryAddress?.state].filter(Boolean).join(', ') ||
  [s.carrierRoute?.destinationCity, s.carrierRoute?.destinationState].filter(Boolean).join(', ');

const validToken = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{20,40}$/.test(t);

async function shipmentForToken(token) {
  if (!validToken(token)) throw new ApiError(404, 'This receipt link is not valid');
  const shipment = await Shipment.findOne({ receiptToken: token });
  if (!shipment) throw new ApiError(404, 'This receipt link is not valid or has been replaced');
  return shipment;
}

// ─────────────────────────── Public: the receiver's link ───────────────────────────

/** What the confirmed screen shows - and the reference the receiver can quote back to us. */
const confirmedView = (shipment, receipt) => ({
  receivedBy: receipt.receivedBy,
  relation: receipt.relation,
  receivedAt: receipt.receivedAt,
  confirmedAt: receipt.confirmedAt || receipt.createdAt || null,
  invoiceReceived: receipt.invoiceReceived ?? receipt.checks?.invoice ?? null,
  challanReceived: receipt.challanReceived ?? receipt.checks?.challan ?? null,
  reference: `POD-${shipment.trackingNumber}`,
});

/**
 * What the receiver needs to recognise the parcel and check the papers that came with
 * it: the invoice and delivery challan numbers - never prices or amounts.
 */
const getPublicReceipt = asyncHandler(async (req, res) => {
  const shipment = await shipmentForToken(req.params.token);
  res.json({
    trackingNumber: shipment.trackingNumber,
    carrierName: shipment.carrierName,
    productName: shipment.productDetails?.name || '',
    quantity: shipment.productDetails?.quantity || null,
    customerName: shipment.customerInfo?.name || '',
    deliverTo: placeOf(shipment),
    shippingDate: shipment.shippingDate,
    deliveredAt: shipment.deliveredAt || null,
    boxes: shipment.booking?.boxes || null,
    invoiceNumber: invoiceNumberOf(shipment),
    challanNumber: challanNumberOf(shipment),
    orderNumber: shipment.zohoShipment?.salesorderNumber || '',
    confirmed: shipment.receipt?.confirmedAt ? confirmedView(shipment, shipment.receipt) : null,
  });
});

const submitPublicReceipt = asyncHandler(async (req, res) => {
  const shipment = await shipmentForToken(req.params.token);
  const fields = parseReceipt(req.body, req.files, shipment, { strict: true });
  const receipt = await saveReceipt(shipment, fields, { via: 'link', ip: req.ip, userAgent: req.headers['user-agent'] });
  res.status(201).json({ confirmed: confirmedView(shipment, receipt) });
});

// ─────────────────────────── Staff ───────────────────────────

async function ownShipment(req) {
  const shipment = await Shipment.findOne({ _id: req.params.id, createdBy: req.userId });
  if (!shipment) throw new ApiError(404, 'Shipment not found');
  return shipment;
}

/** The receipt (without pictures) and the link to share with whoever will receive it. */
const getReceipt = asyncHandler(async (req, res) => {
  const shipment = await ownShipment(req);
  const receipt = await DeliveryReceipt.findOne({ shipmentId: shipment._id }).select(NO_IMAGE_BYTES);
  res.json({ link: await receiptLink(shipment), receipt: receiptView(receipt) });
});

/** A receipt photo (?n=0..2), the signature (?n=signature), or the invoice / challan photo (?n=invoice|challan). */
const getReceiptImage = asyncHandler(async (req, res) => {
  const shipment = await ownShipment(req);
  const receipt = await DeliveryReceipt.findOne({ shipmentId: shipment._id });
  if (!receipt) throw new ApiError(404, 'No receipt yet');
  const named = { signature: receipt.signature, invoice: receipt.invoicePhoto, challan: receipt.challanPhoto };
  const image = Object.hasOwn(named, String(req.query.n)) ? named[req.query.n] : receipt.photos[Number(req.query.n) || 0];
  if (!image) throw new ApiError(404, 'No such picture');
  res.set('Content-Type', image.type);
  res.set('Cache-Control', 'private, max-age=3600');
  res.send(image.data);
});

/** Staff record it - when the client sends the photo and signature later, by any means. */
const recordReceipt = asyncHandler(async (req, res) => {
  const shipment = await ownShipment(req);
  const fields = parseReceipt(req.body, req.files, shipment);
  const user = await User.findById(req.userId).select('name');
  const receipt = await saveReceipt(shipment, fields, { via: 'staff', user, ip: req.ip, userAgent: req.headers['user-agent'] });
  res.status(201).json({ receipt: receiptView(receipt), shipment });
});

const deleteReceipt = asyncHandler(async (req, res) => {
  const shipment = await ownShipment(req);
  await resetReceipt(shipment);
  res.status(204).send();
});

/**
 * What the client would get when this shipment is delivered, with the receipt link in
 * it - built by the same code that sends it. Nothing is sent.
 */
const getDeliveredPreview = asyncHandler(async (req, res) => {
  const { customerLinks } = require('../services/customerNotification.service');
  const { buildDeliveryFeedbackEmail, buildReceiptRequestEmail } = require('../services/email.service');
  const shipment = await ownShipment(req);
  const { trackingUrl, feedbackUrl } = customerLinks(shipment);
  const receiptUrl = await receiptLink(shipment);
  res.json({
    receiptUrl,
    feedbackUrl,
    // The email that really goes on delivery: "please confirm" with automatic receipt
    // emails on (RECEIPT_AUTO_SEND), else the thank-you + feedback email.
    email: require('../config/env').receiptAutoSend
      ? buildReceiptRequestEmail({ shipment, receiptUrl, stage: 'first' })
      : buildDeliveryFeedbackEmail({ shipment, trackingUrl, feedbackUrl }),
  });
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Emails the client the next receipt email now: the link, then the reminder, then the
 * final reminder (CC sales). `stage` (optional) picks one, e.g. "first" to send the
 * link again. `to` (optional) is an address typed in when the shipment has none - it's
 * saved on the shipment for next time.
 */
const emailReceiptLink = asyncHandler(async (req, res) => {
  const { isEmailConfigured } = require('../services/email.service');
  const { nextReceiptStage, sendReceiptStage } = require('../services/customerNotification.service');
  const shipment = await ownShipment(req);
  if (shipment.receipt?.confirmedAt) throw new ApiError(409, 'This delivery is already confirmed');
  if (!isEmailConfigured()) throw new ApiError(503, 'Email isn’t set up on the server yet (SMTP settings), so nothing can be sent');
  const typed = typeof req.body?.to === 'string' ? req.body.to.trim().slice(0, 200) : '';
  const to = typed || shipment.customerInfo?.email || '';
  if (!to) throw new ApiError(422, 'This shipment has no client email - enter one to send the link');
  if (!EMAIL_RE.test(to)) throw new ApiError(400, 'That email address doesn’t look right');
  const asked = typeof req.body?.stage === 'string' ? req.body.stage : '';
  if (asked && !['first', 'reminder', 'final'].includes(asked)) throw new ApiError(400, 'stage must be first, reminder or final');
  const stage = asked || nextReceiptStage(shipment) || 'first';
  if (typed && !shipment.customerInfo?.email) shipment.set('customerInfo.email', typed);
  const sent = await sendReceiptStage(shipment, stage, to);
  if (!sent) throw new ApiError(502, 'The email could not be sent - try again in a minute');
  res.json({ sent: true, to, stage, sentAt: new Date() });
});

/** "Send all suggested": every unconfirmed delivery whose next email is due today. */
const sendSuggestedReceipts = asyncHandler(async (req, res) => {
  const { isEmailConfigured } = require('../services/email.service');
  if (!isEmailConfigured()) throw new ApiError(503, 'Email isn’t set up on the server yet (SMTP settings), so nothing can be sent');
  const { sendSuggestedReceiptRequests } = require('../services/customerNotification.service');
  res.json(await sendSuggestedReceiptRequests(req.userId));
});

/**
 * Whether email can go out from this server. The receipt link always rides in the
 * automatic "Delivered" email now; it's never sent on WhatsApp.
 */
async function receiptSettingsView() {
  const settings = await StockSettings.get();
  const { isEmailConfigured } = require('../services/email.service');
  const env = require('../config/env');
  return {
    inDeliveredMessage: env.receiptAutoSend,
    autoSend: env.receiptAutoSend,
    emailConfigured: isEmailConfigured(),
    whatsappPaused: settings.whatsappPaused !== false,
  };
}

const getReceiptSettings = asyncHandler(async (req, res) => res.json(await receiptSettingsView()));

const updateReceiptSettings = asyncHandler(async (req, res) => {
  if (typeof req.body.inDeliveredMessage !== 'boolean') throw new ApiError(400, 'inDeliveredMessage must be true or false');
  await StockSettings.updateOne({ key: 'default' }, { $set: { receiptInDeliveredMessage: req.body.inDeliveredMessage } }, { upsert: true });
  res.json(await receiptSettingsView());
});

module.exports = {
  receiptUpload,
  getPublicReceipt,
  submitPublicReceipt,
  getReceipt,
  getReceiptImage,
  recordReceipt,
  deleteReceipt,
  getReceiptSettings,
  updateReceiptSettings,
  getDeliveredPreview,
  emailReceiptLink,
  sendSuggestedReceipts,
};
