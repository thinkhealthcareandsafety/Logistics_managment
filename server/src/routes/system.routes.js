const express = require('express');
const { requireAuth } = require('../middleware/auth.middleware');
const asyncHandler = require('../utils/asyncHandler');
const env = require('../config/env');

const router = express.Router();
router.use(requireAuth);

/** Today's calls to each paid API against its daily limit, plus WhatsApp messages sent. */
router.get(
  '/usage',
  asyncHandler(async (req, res) => {
    const [apis, messages] = await Promise.all([
      require('../services/apiBudget').usageToday(),
      require('../services/whatsappBudget').usage().catch(() => null),
    ]);
    res.json({
      apis: apis.map((a) => ({
        ...a,
        configured:
          a.provider === 'gemini'
            ? Boolean(env.gemini.apiKey)
            : a.provider === 'trackingmore'
              ? Boolean(env.trackingMore.apiKey)
              : a.provider === 'zohoInvoices'
                ? true
                : Boolean(env.anantya.apiKey || env.gupshup.apiKey),
      })),
      whatsappMessages: messages,
      signupEnabled: env.signupEnabled,
    });
  })
);

/** TrackingMore credits used and left in the plan, with the latest ones spent. */
router.get(
  '/tracking-credits',
  asyncHandler(async (req, res) => {
    res.json(await require('../services/trackingCredits.service').status({ recent: 20 }));
  })
);

/** The plan: credits in it, when the count starts, monthly refill, used so far, hourly auto-register. */
router.patch(
  '/tracking-credits',
  asyncHandler(async (req, res) => {
    const user = await require('../models/User').findById(req.userId, 'name').lean();
    const { allowance, periodStart, resetsMonthly, usedSoFar, autoRegister } = req.body || {};
    res.json(
      await require('../services/trackingCredits.service').updateSettings(
        { allowance, periodStart, resetsMonthly, usedSoFar, autoRegister },
        user?.name
      )
    );
  })
);

/** Active shipments a courier tracks that TrackingMore doesn't know (or that were never checked). */
async function untrackedShipments(userId) {
  const Shipment = require('../models/Shipment');
  const { NOT_TRACKABLE } = require('../utils/couriers');
  return Shipment.find(
    {
      createdBy: userId,
      isArchived: false,
      status: { $ne: 'delivered' },
      carrierCode: { $nin: NOT_TRACKABLE },
      $or: [{ trackingUnknown: true }, { trackingMoreId: { $in: ['', null] }, lastCheckedAt: null }],
    },
    'trackingNumber carrierCode carrierName customerInfo.name shippingDate createdAt status zohoShipment.packageId'
  )
    .sort({ shippingDate: -1, createdAt: -1 })
    .limit(300)
    .lean();
}

/**
 * Is tracking working? Whether the key is set (and its last 4 characters, to tell which
 * TrackingMore account it belongs to), TrackingMore's last answer or error, and the
 * shipments it doesn't know yet.
 */
router.get(
  '/tracking-health',
  asyncHandler(async (req, res) => {
    const health = (await require('../models/TrackingHealth').findOne({ key: 'default' }).lean()) || {};
    const key = env.trackingMore.apiKey;
    const list = await untrackedShipments(req.userId);
    res.json({
      keySet: Boolean(key),
      keyEnding: key ? key.slice(-4) : '',
      lastOkAt: health.lastOkAt || null,
      lastErrorAt: health.lastErrorAt || null,
      lastError: health.lastError || '',
      lastErrorStatus: health.lastErrorStatus ?? null,
      lastPoll: health.lastPoll?.at ? health.lastPoll : null,
      untracked: list.map((s) => ({
        _id: s._id,
        trackingNumber: s.trackingNumber,
        carrierName: s.carrierName || s.carrierCode,
        customer: s.customerInfo?.name || '',
        shippedAt: s.shippingDate || s.createdAt,
        status: s.status,
        fromZoho: Boolean(s.zohoShipment?.packageId),
      })),
    });
  })
);

/**
 * Registers the chosen shipments with TrackingMore (1 credit each - only the ones
 * picked, never past the credits left), then fetches their scans in one batched call.
 */
router.post(
  '/tracking-health/track',
  require('../middleware/rateLimiter').costlyLimiter,
  asyncHandler(async (req, res) => {
    const Shipment = require('../models/Shipment');
    const client = require('../services/trackingmore.client');
    const adapter = require('../adapters/trackingmore.adapter');
    const { isTrackable } = require('../utils/couriers');
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter((id) => /^[a-f0-9]{24}$/i.test(String(id))).slice(0, 100);
    if (!ids.length) return res.status(400).json({ message: 'Pick at least one shipment' });
    const user = await require('../models/User').findById(req.userId, 'name').lean();
    const shipments = (await Shipment.find({ _id: { $in: ids }, createdBy: req.userId, isArchived: false })).filter((s) => isTrackable(s.carrierCode));

    const out = { registered: 0, alreadyThere: 0, failed: 0, stopped: '', errors: [] };
    for (const s of shipments) {
      try {
        const r = await client.createTracking({
          trackingNumber: s.trackingNumber,
          carrierCode: s.carrierCode,
          extra: await adapter.requiredExtras(s),
          credit: { shipmentId: s._id, byName: user?.name || '', source: 'new-shipment' },
        });
        if (r?.data?.id) s.trackingMoreId = r.data.id;
        out.registered += 1;
      } catch (err) {
        if (err.isCredit || err.isBudget) {
          out.stopped = err.message;
          break;
        }
        // Already registered in this account: no credit used (it was handed back).
        if (/exist/i.test(err.message)) {
          out.alreadyThere += 1;
          continue;
        }
        out.failed += 1;
        out.errors.push(`${s.trackingNumber}: ${err.message.replace(/^TrackingMore API error: /, '')}`);
        // A wrong or blocked key fails every one the same way - stop rather than repeat it.
        if ([401, 403].includes(err.details?.httpStatus)) {
          out.stopped = `TrackingMore refused the API key (${err.message.replace(/^TrackingMore API error: /, '')})`;
          break;
        }
      }
      s.trackingRegisterTriedAt = new Date();
      await s.save();
    }
    // Their scans, straight away (free lookups).
    const fetched = await require('../services/tracking.service')
      .refreshBatch(shipments, { background: false, register: false })
      .catch((err) => ({ error: err.message }));
    res.json({ ...out, errors: out.errors.slice(0, 10), refreshed: fetched.refreshed || 0, lookupError: fetched.error || '' });
  })
);

module.exports = router;
