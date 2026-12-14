const Shipment = require('../models/Shipment');
const User = require('../models/User');
const { getAdapterForCarrier } = require('../adapters');
const { emitShipmentUpdate } = require('../sockets');
const { notifyStatusChange } = require('./notification.service');
const { notifyCustomerDelivered, notifyCustomerBooked, notifyCustomerStage } = require('./customerNotification.service');
const logger = require('../config/logger');
const { deductForShipment } = require('./stock.service');
const { syncDeliveredAt } = require('../utils/deliveredAt');
const { PROGRESS } = require('../utils/statusMap');
const { isTrackable } = require('../utils/couriers');

/**
 * A shipment no courier tracks gets its status from how it went: collected at the
 * office is delivered there and then; Porter / transport / bus is on its way until
 * someone (or Zoho) marks it delivered.
 */
function markHandled(shipment) {
  const at = shipment.shippingDate ? new Date(shipment.shippingDate) : new Date();
  const self = shipment.carrierCode === 'self';
  shipment.checkpoints.push({
    status: self ? 'delivered' : 'in_transit',
    statusRaw: 'manual',
    description: self
      ? shipment.direction === 'inbound' ? 'Collected from the supplier by us (self pickup)' : 'Collected from the office by the client (self pickup)'
      : `Sent by ${shipment.carrierName || shipment.carrierCode} - not tracked by a courier`,
    checkpointTime: at,
    source: 'manual',
  });
  shipment.status = self ? 'delivered' : 'in_transit';
  // Nothing to tell the client about a parcel they carried out themselves.
  if (self) shipment.bookedNoticeSentAt = new Date();
  syncDeliveredAt(shipment);
}

/** Creates a shipment record and registers it with the appropriate tracking adapter. */
async function registerShipment(payload, userId) {
  // One shipment per AWB - the same one can't be added twice, by any route.
  await require('../utils/duplicates').assertNewAwb(payload.trackingNumber);
  const shipment = await Shipment.create({
    ...payload,
    createdBy: userId,
  });

  // Booked goods leave the shelf: if the product code is linked to a stock line, take
  // the quantity off now. Runs for every entry path (manual, CSV, ingest API). Not for
  // something we bought that's coming in - that goes on the shelf when it's received.
  if (shipment.direction !== 'inbound') await deductForShipment(shipment, userId);

  // Self pickup / Porter / transport: nothing to track - no TrackingMore call, no credit.
  if (!isTrackable(shipment.carrierCode)) {
    markHandled(shipment);
    await shipment.save();
    return shipment;
  }

  const adapter = getAdapterForCarrier(shipment.carrierCode);
  const byName = userId ? (await User.findById(userId, 'name').lean())?.name || '' : '';
  let registered = true;
  try {
    const { externalId } = await adapter.createTracking(shipment, { byName });
    if (externalId) {
      shipment.trackingMoreId = externalId;
      await shipment.save();
    }
  } catch (err) {
    // No TrackingMore credits left: the shipment is still saved, just not tracked yet.
    if (!err.isCredit) throw err;
    registered = false;
    shipment.$locals.trackingWarning = err.message;
    logger.warn(`${shipment.trackingNumber} saved but not registered: ${err.message}`);
  }

  // Best-effort initial fetch so the shipment doesn't sit empty until the next cron tick.
  if (registered) {
    try {
      await refreshShipment(shipment);
    } catch (err) {
      logger.warn(`Initial refresh failed for ${shipment.trackingNumber}: ${err.message}`);
    }
  }

  // The customer hears it's booked, with the AWB, courier and live tracking link.
  try {
    if (await notifyCustomerBooked(shipment)) await shipment.save();
  } catch (err) {
    logger.error(`notifyCustomerBooked failed for ${shipment.trackingNumber}: ${err.message}`);
  }

  return shipment;
}

/**
 * Moves a shipment to the furthest stage the courier reports - its latest scan, or
 * TrackingMore's verdict on the whole shipment (V-Xpress and others mark the shipment
 * delivered while the last scan still reads as "in transit"). Only ever forward, so
 * nothing the courier confirmed is undone; an exception only gives way to "delivered".
 * Returns whether it moved.
 */
function promoteStatus(shipment, candidates) {
  const best = candidates
    .filter((s) => s && PROGRESS[s] > 0)
    .sort((a, b) => PROGRESS[b] - PROGRESS[a])[0];
  if (!best) return false;
  const current = shipment.status;
  const ahead = current === 'exception' ? best === 'delivered' : PROGRESS[best] > (PROGRESS[current] ?? 0);
  if (!ahead) return false;
  shipment.status = best;
  // Delivered by the courier's verdict with no "delivered" scan: date it by the latest scan.
  if (best === 'delivered' && !shipment.checkpoints.some((c) => c.status === 'delivered') && !shipment.carrierRoute?.deliveredAt) {
    const last = shipment.checkpoints[shipment.checkpoints.length - 1];
    shipment.deliveredAt = last?.checkpointTime || new Date();
  }
  return true;
}

/**
 * Stores the courier's own view of the route (destination city/state etc.) and fills
 * gaps the booking left - never overwrites what someone entered by hand.
 */
function applyCarrierRoute(shipment, route) {
  if (!route) return;
  const { weightKg, ...rest } = route;
  const hasAny = Object.values(rest).some(Boolean);
  if (hasAny) shipment.carrierRoute = { ...rest, fetchedAt: new Date() };
  if (!shipment.shippingDate && route.pickupAt) shipment.shippingDate = route.pickupAt;
  if (shipment.weightKg == null && weightKg) shipment.weightKg = weightKg;
}

/**
 * Fetches the latest checkpoints for one shipment, persists any that are new,
 * and fans out real-time + notification side effects for each newly-seen checkpoint.
 */
async function refreshShipment(shipment, { silent = false, prefetched = null } = {}) {
  const adapter = getAdapterForCarrier(shipment.carrierCode);
  // `prefetched`: this shipment's result from a batched lookup (no extra API call).
  const { checkpoints, route, overall } = prefetched || (await adapter.refreshTracking(shipment));

  shipment.lastCheckedAt = new Date();
  applyCarrierRoute(shipment, route);
  const previousStatus = shipment.status;

  if (checkpoints.length === 0) {
    const promoted = promoteStatus(shipment, [overall]);
    syncDeliveredAt(shipment);
    await shipment.save();
    if (promoted) emitShipmentUpdate(shipment.createdBy.toString(), shipment);
    return { shipment, newCheckpoints: [] };
  }

  const lastKnownTime = shipment.checkpoints.length
    ? shipment.checkpoints[shipment.checkpoints.length - 1].checkpointTime
    : null;

  const newCheckpoints = lastKnownTime
    ? checkpoints.filter((cp) => cp.checkpointTime > lastKnownTime)
    : checkpoints;

  if (newCheckpoints.length > 0) {
    shipment.checkpoints = checkpoints;
    const latest = checkpoints[checkpoints.length - 1];
    shipment.status = latest.status;
    shipment.currentLocation = latest.location || shipment.currentLocation;
  }
  // Still "pending" though the courier says it's moving (no new scans needed for this).
  const freshest = checkpoints[checkpoints.length - 1];
  const promoted = promoteStatus(shipment, [freshest.status, overall]);
  if (promoted && !shipment.currentLocation) shipment.currentLocation = freshest.location || '';
  // Every status update carries the delivered date with it (and also catches a
  // delivered shipment whose date was never filled in).
  const deliveredChanged = syncDeliveredAt(shipment);

  // The customer's thank-you + feedback request goes out the first time a shipment
  // lands on `delivered`. Done before the save so the sent-stamp persists with it.
  // In transit / out for delivery: tell the customer once per stage, only when the
  // shipment has just moved into it (not on old history, not on every hub scan).
  // `silent`: a back-filled shipment's first fetch - its history isn't news to anyone.
  const statusChanged = shipment.status !== previousStatus;
  if (!silent && statusChanged && newCheckpoints.length > 0) {
    await notifyCustomerStage(shipment).catch((err) =>
      logger.error(`notifyCustomerStage failed for ${shipment.trackingNumber}: ${err.message}`)
    );
  }
  if (!silent && shipment.status === 'delivered') {
    await notifyCustomerDelivered(shipment).catch((err) =>
      logger.error(`notifyCustomerDelivered failed for ${shipment.trackingNumber}: ${err.message}`)
    );
  }

  await shipment.save();

  if (newCheckpoints.length > 0 || deliveredChanged || promoted) {
    emitShipmentUpdate(shipment.createdBy.toString(), shipment);
  }
  if (!silent && newCheckpoints.length > 0) {
    const last = newCheckpoints[newCheckpoints.length - 1];
    for (const checkpoint of newCheckpoints) {
      // WhatsApp (billed) only for the scan that changed the status; in-app/email for every scan.
      await notifyStatusChange(shipment, checkpoint, { whatsapp: statusChanged && checkpoint === last }).catch((err) =>
        logger.error(`notifyStatusChange failed: ${err.message}`)
      );
    }
  }

  return { shipment, newCheckpoints };
}

/**
 * One-off catch-up for shipments delivered before deliveredAt existed (or whose
 * delivered scan arrived without it being set). Runs at startup; cheap and idempotent.
 */
/**
 * A date in the future can't be a scan that happened - it's a typo'd year (a master
 * sheet saying 18/05/2028 for a shipment sent 15/05/2026). Put in the shipping year
 * when that gives a date between shipping and now; otherwise leave it for a person.
 */
function correctedYear(at, shippedAt) {
  const t = new Date(at);
  if (!shippedAt || t.getTime() <= Date.now() + 24 * 60 * 60 * 1000) return null;
  const shipped = new Date(shippedAt);
  const fixed = new Date(t);
  fixed.setUTCFullYear(shipped.getUTCFullYear());
  if (fixed < shipped) fixed.setUTCFullYear(shipped.getUTCFullYear() + 1);
  return fixed >= shipped && fixed.getTime() <= Date.now() ? fixed : null;
}

async function fixFutureDates() {
  const soon = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const odd = await Shipment.find({ $or: [{ deliveredAt: { $gt: soon } }, { 'checkpoints.checkpointTime': { $gt: soon } }] });
  for (const shipment of odd) {
    const shipped = shipment.shippingDate || shipment.createdAt;
    let changed = false;
    for (const cp of shipment.checkpoints) {
      const fixed = correctedYear(cp.checkpointTime, shipped);
      if (fixed) {
        logger.warn(`${shipment.trackingNumber}: scan dated ${cp.checkpointTime.toISOString().slice(0, 10)} is in the future - corrected to ${fixed.toISOString().slice(0, 10)}`);
        cp.checkpointTime = fixed;
        changed = true;
      }
    }
    const fixedDelivered = shipment.deliveredAt && correctedYear(shipment.deliveredAt, shipped);
    if (fixedDelivered) {
      shipment.deliveredAt = fixedDelivered;
      changed = true;
    }
    if (changed) {
      shipment.checkpoints.sort((a, b) => new Date(a.checkpointTime) - new Date(b.checkpointTime));
      syncDeliveredAt(shipment);
      await shipment.save();
    }
  }
}

async function backfillDeliveredAt() {
  await fixFutureDates().catch((err) => logger.warn(`Future-date check failed: ${err.message}`));
  const stale = await Shipment.find({ status: 'delivered', deliveredAt: null });
  let fixed = 0;
  for (const shipment of stale) {
    if (syncDeliveredAt(shipment)) {
      await Shipment.updateOne({ _id: shipment._id }, { $set: { deliveredAt: shipment.deliveredAt } });
      fixed += 1;
    }
  }
  if (fixed) logger.info(`Filled in the delivered date on ${fixed} shipment(s)`);
  return fixed;
}

const REGISTER_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * Refreshes many shipments with as few TrackingMore calls as possible: one batched
 * lookup per 40, then each shipment is updated from its share of the answer. One the
 * batch didn't return isn't registered with TrackingMore: it gets one registration
 * call (at most once a day - a wrong AWB must not cost calls every hour), and the next
 * batch picks it up. Returns { refreshed, failed }.
 */
async function refreshBatch(shipments, { background = true, register = false } = {}) {
  const adapter = getAdapterForCarrier();
  const TrackingHealth = require('../models/TrackingHealth');
  // Never ask TrackingMore about self pickup / Porter / transport - there's nothing to find.
  const list = shipments.filter((s) => isTrackable(s.carrierCode));
  let lookupOk = true;
  let lookupError = '';
  const results = await adapter.refreshMany(list).catch((err) => {
    lookupOk = false;
    lookupError = err.message;
    TrackingHealth.updateOne({ key: 'default' }, { $set: { lastPoll: { at: new Date(), asked: list.length, answered: 0, unknown: 0, error: err.message.slice(0, 300) } } }, { upsert: true }).catch(() => {});
    if (err.isBudget || !background) throw err;
    logger.warn(`Batched tracking lookup failed: ${err.message}`);
    return new Map();
  });
  let refreshed = 0;
  let failed = 0;
  let unknown = 0;
  // Registering costs a credit: only when asked, and it stops (without stopping the
  // updates) once credits or today's calls run out.
  let canRegister = register;
  for (const shipment of list) {
    const prefetched =
      results.get(adapter.batchKey(shipment.trackingNumber, shipment.carrierCode)) ||
      results.get(adapter.batchKey(shipment.trackingNumber, '*'));
    try {
      if (prefetched) {
        shipment.trackingUnknown = false;
        await refreshShipment(shipment, { prefetched });
        refreshed += 1;
        continue;
      }
      // TrackingMore answered but doesn't know this AWB - not registered in this account.
      if (lookupOk) {
        unknown += 1;
        if (!shipment.trackingUnknown) await Shipment.updateOne({ _id: shipment._id }, { $set: { trackingUnknown: true } });
      }
      if (!canRegister) continue;
      const tried = shipment.trackingRegisterTriedAt;
      if (tried && Date.now() - new Date(tried).getTime() < REGISTER_RETRY_MS) continue;
      await Shipment.updateOne({ _id: shipment._id }, { $set: { trackingRegisterTriedAt: new Date() } });
      await adapter.createTracking(shipment, { background });
    } catch (err) {
      // No credits (or the hourly check isn't allowed to spend them), or today's calls
      // are used up: stop registering - but keep applying the answers already in hand.
      if (err.isCredit || err.isBudget) {
        canRegister = false;
        continue;
      }
      failed += 1;
      logger.warn(`Refresh failed for ${shipment.trackingNumber}: ${err.message}`);
    }
  }
  if (lookupOk) {
    await TrackingHealth.updateOne(
      { key: 'default' },
      { $set: { lastPoll: { at: new Date(), asked: list.length, answered: refreshed, unknown, error: '' } } },
      { upsert: true }
    ).catch(() => {});
  }
  return { refreshed, failed, unknown, error: lookupError || undefined };
}

/**
 * Fixes a courier or AWB picked by mistake. The old courier's scans and route are
 * cleared (hand-entered updates stay until the new courier's scans replace them), and
 * the shipment is registered again under the right courier - 1 TrackingMore credit.
 * Returns { shipment, warning }.
 */
async function changeCourier(shipment, { carrierCode, carrierName, trackingNumber }, userId) {
  shipment.carrierCode = carrierCode;
  shipment.carrierName = carrierName;
  shipment.trackingNumber = trackingNumber;
  shipment.checkpoints = shipment.checkpoints.filter((c) => c.source !== 'trackingmore');
  const last = shipment.checkpoints[shipment.checkpoints.length - 1];
  shipment.status = last?.status || 'pending';
  shipment.currentLocation = last?.location || '';
  shipment.carrierRoute = {};
  shipment.trackingMoreId = '';
  shipment.trackingRegisterTriedAt = null;
  shipment.lastCheckedAt = null;
  syncDeliveredAt(shipment);
  // Changed to self pickup / Porter / transport: nothing to register.
  if (!isTrackable(carrierCode)) {
    markHandled(shipment);
    await shipment.save();
    emitShipmentUpdate(shipment.createdBy.toString(), shipment);
    return { shipment, warning: undefined };
  }
  await shipment.save();

  const byName = userId ? (await User.findById(userId, 'name').lean())?.name || '' : '';
  let warning;
  try {
    const { externalId } = await getAdapterForCarrier(carrierCode).createTracking(shipment, { byName });
    if (externalId) shipment.trackingMoreId = externalId;
    await shipment.save();
    await refreshShipment(shipment).catch((err) => logger.warn(`Refresh after courier change failed for ${trackingNumber}: ${err.message}`));
  } catch (err) {
    if (!err.isCredit && !err.isBudget) throw err;
    warning = `Saved, but not tracked yet: ${err.message}`;
  }
  logger.info(`Courier/AWB changed to ${carrierName} ${trackingNumber} on shipment ${shipment._id} by ${byName || userId}`);
  emitShipmentUpdate(shipment.createdBy.toString(), shipment);
  return { shipment, warning };
}

module.exports = { registerShipment, refreshShipment, refreshBatch, backfillDeliveredAt, correctedYear, changeCourier };
