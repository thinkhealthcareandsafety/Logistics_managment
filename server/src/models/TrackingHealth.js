const mongoose = require('mongoose');

/**
 * Is TrackingMore actually answering? The last good call, the last failure (with
 * TrackingMore's own message), and what the last courier check found - so a wrong or
 * exhausted key shows up on screen instead of tracking silently stopping.
 */
const trackingHealthSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true },
    lastOkAt: { type: Date, default: null },
    lastErrorAt: { type: Date, default: null },
    lastError: { type: String, default: '' },
    lastErrorStatus: { type: Number, default: null },
    lastPoll: {
      at: { type: Date, default: null },
      asked: { type: Number, default: 0 },
      answered: { type: Number, default: 0 },
      unknown: { type: Number, default: 0 },
      error: { type: String, default: '' },
    },
  },
  { timestamps: false }
);

module.exports = mongoose.model('TrackingHealth', trackingHealthSchema);
