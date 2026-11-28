const axios = require('axios');
const env = require('../config/env');
const logger = require('../config/logger');
const ApiError = require('../utils/ApiError');

const http = axios.create({
  baseURL: env.trackingMore.baseUrl,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json',
    'Tracking-Api-Key': env.trackingMore.apiKey,
  },
});

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;

/** Saves whether TrackingMore answered (models/TrackingHealth) - never holds up or fails a call. */
function noteHealth(fields) {
  require('../models/TrackingHealth')
    .updateOne({ key: 'default' }, { $set: fields }, { upsert: true })
    .catch(() => {});
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Thin retry wrapper: exponential backoff on rate limits (429) and transient
 * 5xx errors. Anything else (4xx validation errors, auth failures) fails fast.
 * Every attempt counts against the daily TrackingMore limit (services/apiBudget).
 */
async function request(config, { background = false } = {}) {
  // No key: don't call (or count) anything - TrackingMore would only refuse it.
  if (!env.trackingMore.apiKey) throw new ApiError(503, 'Courier tracking is off - no TRACKINGMORE_API_KEY on the server');
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await require('./apiBudget').take('trackingmore', { background });
    try {
      const response = await http.request(config);
      noteHealth({ lastOkAt: new Date() });
      return response.data;
    } catch (err) {
      const status = err.response?.status;
      attempt += 1;
      const canRetry = RETRYABLE_STATUS.has(status) && attempt <= MAX_RETRIES;
      if (!canRetry) {
        const meta = err.response?.data?.meta;
        const message = meta?.message || err.message;
        logger.error(`TrackingMore request failed: ${config.method} ${config.url} - ${message}`);
        // "Already exists" on a registration is TrackingMore working normally, not a fault.
        if (!/exist/i.test(message)) {
          noteHealth({ lastErrorAt: new Date(), lastError: String(message).slice(0, 300), lastErrorStatus: status || null });
        } else {
          noteHealth({ lastOkAt: new Date() });
        }
        // Carry TrackingMore's own code/message through so callers can branch on the
        // specific failure (e.g. "not registered yet") instead of re-parsing strings.
        // TrackingMore refusing the key must not look like the person's own session
        // expiring (a 401 here signs the browser out) - pass it on as a 502.
        throw new ApiError([401, 403].includes(status) ? 502 : status || 502, `TrackingMore API error: ${message}`, {
          trackingMoreCode: meta?.code,
          trackingMoreMessage: meta?.message,
          httpStatus: status || null,
        });
      }
      const backoffMs = 500 * 2 ** (attempt - 1);
      logger.warn(
        `TrackingMore ${status} on ${config.url}, retrying in ${backoffMs}ms (attempt ${attempt}/${MAX_RETRIES})`
      );
      await sleep(backoffMs);
    }
  }
}

/**
 * Registers a tracking number with TrackingMore so it starts polling the carrier.
 * `extra` carries the fields some couriers require (e.g. `tracking_postal_code` for
 * ~80 international couriers) - only non-empty values are sent.
 */
async function createTracking({ trackingNumber, carrierCode, extra = {}, credit = {} }) {
  if (!env.trackingMore.apiKey) throw new ApiError(503, 'Courier tracking is off - no TRACKINGMORE_API_KEY on the server');
  const fields = Object.fromEntries(Object.entries(extra).filter(([, v]) => v));
  // Each registration costs a TrackingMore credit: take one first (or refuse), and hand
  // it back if TrackingMore didn't register the number (already there, or an error).
  const release = await require('./trackingCredits.service').take({ trackingNumber, carrierCode, ...credit });
  try {
    return await request({
      method: 'post',
      url: '/trackings/create',
      // TrackingMore's actual v4 field is `courier_code`, confirmed against a live
      // request/response in their dashboard's API debugging console - not `carrier_code`.
      data: { tracking_number: trackingNumber, courier_code: carrierCode, ...fields },
    });
  } catch (err) {
    await release();
    throw err;
  }
}

/** Fetches the latest tracking result (status + checkpoints) for one shipment. */
function getTracking({ trackingNumber, carrierCode }) {
  return request({
    method: 'get',
    url: '/trackings/get',
    params: { tracking_numbers: trackingNumber, courier_code: carrierCode },
  });
}

/**
 * Latest results for many shipments in one call (TrackingMore takes up to 40 numbers),
 * so the scheduled refresh costs one call per 40 shipments, not one each.
 */
const BATCH_SIZE = 40;
function getTrackings(trackingNumbers, { background = true } = {}) {
  return request(
    { method: 'get', url: '/trackings/get', params: { tracking_numbers: trackingNumbers.slice(0, BATCH_SIZE).join(',') } },
    { background }
  );
}

/** TrackingMore's full courier catalog (v4: /couriers/all - ~1,700 couriers). */
function listCarriers() {
  return request({ method: 'get', url: '/couriers/all' }, { background: true });
}

/** Couriers whose tracking-number format matches - a guess to suggest, not to trust. */
function detectCourier(trackingNumber) {
  return request({ method: 'post', url: '/couriers/detect', data: { tracking_number: trackingNumber } });
}

module.exports = { createTracking, getTracking, getTrackings, listCarriers, detectCourier, BATCH_SIZE };
