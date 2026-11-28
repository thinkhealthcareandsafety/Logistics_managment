const ApiError = require('./ApiError');

/**
 * One shipment per AWB. Every way a shipment comes in (Add shipment, label scan, CSV,
 * ingest API, history import, Zoho import, changing the AWB) asks here first, so the
 * same shipment can never be added twice - whatever courier was picked, whoever added
 * it, archived or not. Compared ignoring spaces and capitals.
 */
const normAwb = (awb) => String(awb || '').replace(/\s+/g, '').toUpperCase();
const escape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The shipment already holding this AWB (a full document), or null. */
async function findByAwb(awb, { excludeId = null } = {}) {
  const n = normAwb(awb);
  if (!n) return null;
  const Shipment = require('../models/Shipment');
  // Stored AWBs may carry stray spaces - allow them between characters.
  const pattern = `^\\s*${n.split('').map(escape).join('\\s*')}\\s*$`;
  return Shipment.findOne({ trackingNumber: { $regex: pattern, $options: 'i' }, ...(excludeId ? { _id: { $ne: excludeId } } : {}) }).sort({ createdAt: 1 });
}

function duplicateError(existing) {
  const who = existing.customerInfo?.name ? ` for ${existing.customerInfo.name}` : '';
  const archived = existing.isArchived ? ' (archived)' : '';
  const err = new ApiError(
    409,
    `AWB ${existing.trackingNumber} is already added${who} with ${existing.carrierName || existing.carrierCode}${archived} - open that shipment instead of adding it again.`,
    { existingId: String(existing._id) }
  );
  err.isDuplicate = true;
  err.existing = existing;
  return err;
}

/** Throws a 409 naming the existing shipment when the AWB is taken. */
async function assertNewAwb(awb, opts) {
  const existing = await findByAwb(awb, opts);
  if (existing) throw duplicateError(existing);
}

module.exports = { normAwb, findByAwb, assertNewAwb, duplicateError };
