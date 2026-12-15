const mongoose = require('mongoose');
const { STATUSES } = require('../utils/statusMap');

const checkpointSchema = new mongoose.Schema(
  {
    status: { type: String, enum: STATUSES, required: true },
    statusRaw: { type: String, default: '' },
    location: { type: String, default: '' },
    description: { type: String, default: '' },
    checkpointTime: { type: Date, required: true },
    source: { type: String, enum: ['trackingmore', 'manual'], default: 'trackingmore' },
  },
  { _id: false }
);

const productDetailsSchema = new mongoose.Schema(
  {
    name: { type: String, default: '' },
    sku: { type: String, default: '' },
    quantity: { type: Number, default: 1 },
    category: { type: String, default: '' },
  },
  { _id: false }
);

const customerInfoSchema = new mongoose.Schema(
  {
    name: { type: String, default: '' },
    email: { type: String, default: '' },
    phone: { type: String, default: '' },
    address: { type: String, default: '' },
  },
  { _id: false }
);

/** Where the client wants it delivered - from the booking, typed in, CSV or ingest API. */
const deliveryAddressSchema = new mongoose.Schema(
  {
    line: { type: String, default: '', trim: true, maxlength: 300 },
    city: { type: String, default: '', trim: true, maxlength: 80 },
    state: { type: String, default: '', trim: true, maxlength: 80 },
    pincode: { type: String, default: '', trim: true, match: /^(\d{6})?$/ },
  },
  { _id: false }
);

/**
 * What the courier itself reports about the route, refreshed on every sync. Shree
 * Maruti (via TrackingMore) gives origin + destination city/state and milestone
 * dates - but no street address, pincode or weight, so those stay booking data.
 */
const carrierRouteSchema = new mongoose.Schema(
  {
    originCity: { type: String, default: '' },
    originState: { type: String, default: '' },
    destinationCity: { type: String, default: '' },
    destinationState: { type: String, default: '' },
    pickupAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    fetchedAt: { type: Date, default: null },
  },
  { _id: false }
);

const exceptionNoteSchema = new mongoose.Schema(
  {
    text: { type: String, required: true },
    authorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    authorName: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

const exceptionFollowUpSchema = new mongoose.Schema(
  {
    isBeingFollowedUp: { type: Boolean, default: false },
    notes: { type: [exceptionNoteSchema], default: [] },
  },
  { _id: false }
);

const shipmentSchema = new mongoose.Schema(
  {
    trackingNumber: { type: String, required: true, trim: true },
    carrierCode: { type: String, required: true, trim: true, lowercase: true },
    carrierName: { type: String, default: '' },
    trackingMoreId: { type: String, default: '' },

    /**
     * outbound: we're sending it to a client (the default). inbound: something we bought
     * or imported, coming to us - customerInfo is then the supplier, and no client
     * messages or Zoho sales-invoice matching apply.
     */
    direction: { type: String, enum: ['outbound', 'inbound'], default: 'outbound' },

    productDetails: { type: productDetailsSchema, default: () => ({}) },
    customerInfo: { type: customerInfoSchema, default: () => ({}) },

    shippingDate: { type: Date },
    estimatedDelivery: { type: Date },

    /** Chargeable weight in kg, and the freight charged for the consignment in ₹. Optional. */
    weightKg: { type: Number, min: 0, default: null },
    freightAmount: { type: Number, min: 0, default: null },

    deliveryAddress: { type: deliveryAddressSchema, default: () => ({}) },

    /**
     * Extra details a few couriers on TrackingMore need besides the AWB (88 of ~1,700):
     * a destination postcode in any country's format, a tracking key, or an account
     * number. Sent when the tracking is registered. Empty for everyone else.
     */
    /** The Zoho Books invoice this shipment was matched to (freight / e-way bill come from it). */
    zohoInvoice: {
      invoiceId: { type: String, default: '' },
      number: { type: String, default: '' },
      matchedBy: { type: String, default: '' },
      /** Invoice total (₹) - over ₹50,000 the goods need an e-way bill. */
      total: { type: Number, default: null },
    },

    /** The Zoho Books shipment this was imported from (or linked to by its AWB). */
    zohoShipment: {
      shipmentId: { type: String, default: '' },
      shipmentNumber: { type: String, default: '' },
      packageId: { type: String, default: '' },
      salesorderId: { type: String, default: '' },
      salesorderNumber: { type: String, default: '' },
      /** Zoho's own status for it (shipped / delivered). */
      status: { type: String, default: '' },
      syncedAt: { type: Date, default: null },
      /** How much of Zoho's record the import read (see zohoShipments DETAIL_VERSION). */
      detailVersion: { type: Number, default: 0 },
    },

    /** When an older shipment was looked for in Zoho invoices and none matched (not retried). */
    invoiceCheckedAt: { type: Date, default: null },

    /** GST e-way bill for the consignment (read from the scanned label / e-way bill, or typed). */
    ewayBill: {
      number: { type: String, default: '', trim: true, maxlength: 20 },
      generatedAt: { type: Date, default: null },
      validUntil: { type: Date, default: null },
    },

    /** Booking details from the logistics master sheet (invoice, value, boxes, payment...). */
    booking: {
      invoiceNumber: { type: String, default: '', trim: true, maxlength: 120 },
      /** Delivery challan sent with the goods - shown to the receiver on the delivery receipt. */
      challanNumber: { type: String, default: '', trim: true, maxlength: 120 },
      shipmentValue: { type: Number, min: 0, default: null },
      boxes: { type: Number, min: 0, default: null },
      dimensions: { type: String, default: '', trim: true, maxlength: 200 },
      shipmentType: { type: String, default: '', trim: true, maxlength: 40 },
      paymentType: { type: String, default: '', trim: true, maxlength: 60 },
      pickupPincode: { type: String, default: '', trim: true, maxlength: 10 },
      trackingLink: { type: String, default: '', trim: true, maxlength: 300 },
      notes: { type: String, default: '', trim: true, maxlength: 500 },
      source: { type: String, default: '', trim: true, maxlength: 60 },
    },

    trackingExtras: {
      postalCode: { type: String, default: '', trim: true, maxlength: 20 },
      trackingKey: { type: String, default: '', trim: true, maxlength: 100 },
      accountNumber: { type: String, default: '', trim: true, maxlength: 100 },
    },
    carrierRoute: { type: carrierRouteSchema, default: () => ({}) },

    status: { type: String, enum: STATUSES, default: 'pending' },
    /**
     * When it was actually delivered - set by every status update (courier sync, manual
     * refresh), cleared if the courier walks the status back. null until delivered.
     */
    deliveredAt: { type: Date, default: null },
    currentLocation: { type: String, default: '' },
    checkpoints: { type: [checkpointSchema], default: [] },

    lastCheckedAt: { type: Date },
    /**
     * Proof of delivery. `receiptToken` is the secret in the delivery-slip QR / receipt
     * link (not the AWB, which is printed on the box and guessable). `receipt` is a
     * summary for lists; the photos and signature are in DeliveryReceipt.
     */
    // No default: only shipments whose link was shared have one (see the index below).
    receiptToken: { type: String },
    receipt: {
      confirmedAt: { type: Date, default: null },
      receivedAt: { type: Date, default: null },
      receivedBy: { type: String, default: '' },
      relation: { type: String, default: '' },
      condition: { type: String, default: '' },
      via: { type: String, default: '' },
      /** Ticked on the receipt: invoice / delivery challan came with the parcel. */
      invoiceReceived: { type: Boolean, default: null },
      challanReceived: { type: Boolean, default: null },
    },
    /** Last time the receipt link was emailed to the client - in the automatic "Delivered" email, or by hand. */
    receiptEmailSentAt: { type: Date, default: null },
    /** The one reminder sent when nobody confirmed within a couple of days of the link going out. */
    receiptReminderSentAt: { type: Date, default: null },
    /** The final reminder (day 5, CC sales). After it nothing more goes out - staff follow up. */
    receiptFinalReminderSentAt: { type: Date, default: null },
    /** Last time this AWB was (re-)registered with TrackingMore - at most once a day. */
    trackingRegisterTriedAt: { type: Date, default: null },
    /** The last courier check asked TrackingMore and it didn't know this AWB (not registered in this account). */
    trackingUnknown: { type: Boolean, default: false },
    isArchived: { type: Boolean, default: false },
    exceptionFollowUp: { type: exceptionFollowUpSchema, default: () => ({}) },

    // When the customer's "delivered, thanks, please rate us" message went out.
    // Set once and checked before sending, so a carrier re-issuing the delivered
    // checkpoint (or a manual re-sync) can't mail the same customer twice.
    deliveryNoticeSentAt: { type: Date },
    // Same once-only guard for the customer's WhatsApp "booked", "in transit" and "out for delivery" messages.
    bookedNoticeSentAt: { type: Date },
    inTransitNoticeSentAt: { type: Date },
    outForDeliveryNoticeSentAt: { type: Date },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  },
  { timestamps: true }
);

// Unique among shipments that have a receipt link; the rest have no token at all.
shipmentSchema.index({ receiptToken: 1 }, { unique: true, partialFilterExpression: { receiptToken: { $type: 'string' } } });

// Any write empties the ready-made shipment list (utils/shipmentListCache).
const { bump } = require('../utils/shipmentListCache');
shipmentSchema.post(['save', 'updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndDelete', 'deleteOne', 'deleteMany', 'replaceOne'], bump);
shipmentSchema.post('insertMany', bump);

shipmentSchema.index({ createdBy: 1, isArchived: 1, status: 1 });
shipmentSchema.index({ trackingNumber: 1, carrierCode: 1 });
shipmentSchema.index({ 'zohoShipment.packageId': 1 }, { partialFilterExpression: { 'zohoShipment.packageId': { $gt: '' } } });

module.exports = mongoose.model('Shipment', shipmentSchema);
