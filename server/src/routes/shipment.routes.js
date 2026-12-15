const express = require('express');
const { costlyLimiter, clientKey } = require('../middleware/rateLimiter');
const rateLimit = require('express-rate-limit');
const {
  receiptUpload,
  getReceipt,
  getReceiptImage,
  recordReceipt,
  deleteReceipt,
  getReceiptSettings,
  updateReceiptSettings,
  getDeliveredPreview,
  emailReceiptLink,
  sendSuggestedReceipts,
} = require('../controllers/receipt.controller');

// Invoices come from Zoho Books (free, but Zoho caps calls a day): plenty for people,
// not enough for a script to pull every invoice out.
const invoiceLimiter = rateLimit({
  keyGenerator: clientKey,
  windowMs: 60 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many invoice downloads - try again in a while.' },
});
const multer = require('multer');
const {
  createShipment,
  listShipments,
  getShipment,
  updateShipment,
  changeShipmentCourier,
  deleteShipment,
  refreshShipmentNow,
  getInvoicePdf,
  getInvoiceLink,
  refreshAllShipments,
  bulkUpdateShipments,
  addExceptionNote,
  bulkImportShipments,
  importShipmentHistory,
  backfillDeliveredDates,
  backfillDeliveredDatesStatus,
  resendDeliveryNotice,
  extractFromLabel,
  setManualStatus,
} = require('../controllers/shipment.controller');
const { getShipmentFeedback, setFeedbackPublished } = require('../controllers/feedback.controller');
const { requireAuth } = require('../middleware/auth.middleware');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
// Label photos: the browser downsizes them first, PDFs arrive as-is.
const labelUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

const router = express.Router();
router.use(requireAuth);

router.post('/', createShipment);
router.get('/', listShipments);

// Literal paths must come before '/:id' or Express matches them as an id.
router.post('/bulk-import', costlyLimiter, upload.single('file'), bulkImportShipments);
router.post('/import-history', costlyLimiter, importShipmentHistory);
router.post('/delivered-dates/backfill', backfillDeliveredDates);
router.get('/delivered-dates/backfill', backfillDeliveredDatesStatus);
router.post('/extract', costlyLimiter, labelUpload.single('file'), extractFromLabel);
router.post('/refresh-all', costlyLimiter, refreshAllShipments);
router.patch('/bulk', bulkUpdateShipments);

// Is this AWB already in SureShip? (Add shipment disables itself when it is.)
router.get(
  '/check-awb',
  require('../utils/asyncHandler')(async (req, res) => {
    const s = await require('../utils/duplicates').findByAwb(String(req.query.awb || '').slice(0, 60));
    res.json({
      existing: s
        ? { id: s._id, trackingNumber: s.trackingNumber, carrierName: s.carrierName || s.carrierCode, customer: s.customerInfo?.name || '', status: s.status, isArchived: s.isArchived }
        : null,
    });
  })
);
router.get('/receipt-settings', getReceiptSettings);
router.patch('/receipt-settings', updateReceiptSettings);
router.post('/receipts/send-suggested', costlyLimiter, sendSuggestedReceipts);
router.get('/:id/receipt', getReceipt);
router.get('/:id/receipt/image', getReceiptImage);
router.get('/:id/receipt/delivered-preview', getDeliveredPreview);
router.post('/:id/receipt', costlyLimiter, receiptUpload, recordReceipt);
router.post('/:id/receipt/email', costlyLimiter, emailReceiptLink);
router.delete('/:id/receipt', deleteReceipt);
router.get('/:id/invoice.pdf', invoiceLimiter, getInvoicePdf);
router.get('/:id/invoice-link', invoiceLimiter, getInvoiceLink);
router.get('/:id', getShipment);
router.patch('/:id', updateShipment);
router.post('/:id/courier', costlyLimiter, changeShipmentCourier);
router.delete('/:id', deleteShipment);
router.post('/:id/refresh', costlyLimiter, refreshShipmentNow);
router.post('/:id/notes', addExceptionNote);
router.post('/:id/status', setManualStatus);
router.get('/:id/feedback', getShipmentFeedback);
router.patch('/:id/feedback', setFeedbackPublished);
router.post('/:id/delivery-notice', resendDeliveryNotice);

module.exports = router;
