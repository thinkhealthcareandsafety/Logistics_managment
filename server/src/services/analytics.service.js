const Shipment = require('../models/Shipment');
const Feedback = require('../models/Feedback');
const StockMovement = require('../models/StockMovement');
const { STATUSES } = require('../utils/statusMap');

const HOUR_MS = 60 * 60 * 1000;

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const weekdayInIndia = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'long' });

/** When the order was booked: the shipping date, else the first scan, else when it was added. */
function bookedAt(s) {
  return s.shippingDate || s.checkpoints[0]?.checkpointTime || s.createdAt;
}

/**
 * When the consignment physically left with the courier: the courier's pickup
 * milestone, else the first scan past "pending". null while it's still waiting to be
 * collected - an order booked Monday and picked up Tuesday is a Tuesday shipment.
 */
function dispatchedAt(s) {
  if (s.carrierRoute?.pickupAt) return s.carrierRoute.pickupAt;
  const moved = s.checkpoints.find((cp) => cp.status !== 'pending');
  return moved ? moved.checkpointTime : null;
}

function titleCase(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/**
 * Where orders go. The client's delivery address wins; without one, the destination
 * the courier reports. Grouped by city (within its state) and by state, with orders,
 * units and freight - so the team can see which locations buy the most.
 */
function locationBreakdown(shipments) {
  const cities = new Map();
  const states = new Map();
  let unknown = 0;
  const bump = (map, key, label, s) => {
    const row = map.get(key) || { key, label, orders: 0, units: 0, freight: 0, stateVotes: {} };
    row.orders += 1;
    row.units += Number(s.productDetails?.quantity) || 0;
    row.freight += Number(s.freightAmount) || 0;
    map.set(key, row);
    return row;
  };

  const located = shipments.map((s) => ({
    s,
    city: titleCase(s.deliveryAddress?.city || s.carrierRoute?.destinationCity),
    state: titleCase(s.deliveryAddress?.state || s.carrierRoute?.destinationState),
  }));
  // A city entered without its state still belongs to that city: learn each city's
  // state from the shipments that do have one, so "Pune" and "Pune, Maharashtra"
  // are one row, and the state totals include it.
  const cityState = new Map();
  for (const { city, state } of located) {
    if (!city || !state) continue;
    const votes = cityState.get(city.toLowerCase()) || {};
    votes[state] = (votes[state] || 0) + 1;
    cityState.set(city.toLowerCase(), votes);
  }
  const likelyState = (city) => {
    const votes = cityState.get(city.toLowerCase());
    return votes ? Object.entries(votes).sort((a, b) => b[1] - a[1])[0][0] : '';
  };

  for (const { s, city, state: rawState } of located) {
    const state = rawState || (city ? likelyState(city) : '');
    if (!city && !state) {
      unknown += 1;
      continue;
    }
    if (city) {
      const row = bump(cities, city.toLowerCase(), city, s);
      if (state) row.stateVotes[state] = (row.stateVotes[state] || 0) + 1;
    }
    if (state) bump(states, state.toLowerCase(), state, s);
  }

  const finish = (map, withState) =>
    [...map.values()]
      .map(({ stateVotes, ...row }) => {
        const top = Object.entries(stateVotes).sort((a, b) => b[1] - a[1])[0]?.[0];
        return withState && top ? { ...row, label: `${row.label}, ${top}` } : row;
      })
      .sort((a, b) => b.orders - a.orders || b.units - a.units);
  return { cities: finish(cities, true), states: finish(states, false), unknown };
}

/**
 * Orders, units and deliveries per day of the week (Monday first, India time), so the
 * team can see which days are busiest and staff / stock for them.
 */
function weekdayBreakdown(shipments, stockOuts = []) {
  const rows = WEEKDAYS.map((day) => ({ day, orders: 0, shipments: 0, units: 0, deliveries: 0, dispatch: 0 }));
  const indexOf = (date) => WEEKDAYS.indexOf(weekdayInIndia.format(new Date(date)));
  for (const s of shipments) {
    const booked = indexOf(bookedAt(s));
    if (booked >= 0) {
      rows[booked].orders += 1;
      rows[booked].units += Number(s.productDetails?.quantity) || 0;
    }
    const left = dispatchedAt(s);
    if (left) {
      const d = indexOf(left);
      if (d >= 0) rows[d].shipments += 1;
    }
    const delivered = [...s.checkpoints].reverse().find((cp) => cp.status === 'delivered');
    if (delivered) {
      const d = indexOf(delivered.checkpointTime);
      if (d >= 0) rows[d].deliveries += 1;
    }
  }
  // Dispatch: units that left the stock shelf (Zoho invoices, stock-outs, shipments booked
  // against a stock line), by the day they went out.
  for (const m of stockOuts) {
    const d = indexOf(m.createdAt);
    if (d >= 0) rows[d].dispatch += Math.abs(m.change);
  }
  return rows;
}

/** Stock leaving the shelf in the range - not one-off corrections or first links to Zoho. */
function stockOutsBetween(from, to) {
  const query = {
    $or: [{ reason: { $in: ['dispatch', 'shipment'] } }, { reason: 'zoho', change: { $lt: 0 } }],
    note: { $not: /^(Corrected|Linked)/ },
  };
  if (from || to) {
    query.createdAt = {};
    if (from) query.createdAt.$gte = new Date(from);
    if (to) query.createdAt.$lte = endOfDay(to);
  }
  return StockMovement.find(query).select('change createdAt').lean();
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Not courier partners (own van, bus parcels, hand delivery) - never recommended or ranked. */
const NOT_A_COURIER = /\b(self|other|hand|own|bus|travels)\b/i;
const MIN_FOR_ADVICE = 5;

const transitHours = (s) => {
  const deliveredCp = [...s.checkpoints].reverse().find((cp) => cp.status === 'delivered');
  if (!deliveredCp || !s.checkpoints.length) return null;
  const h = (new Date(deliveredCp.checkpointTime) - new Date(s.checkpoints[0].checkpointTime)) / HOUR_MS;
  return h >= 0 ? h : null;
};
const laneOf = (s) =>
  String(s.deliveryAddress?.city || s.carrierRoute?.destinationCity || s.deliveryAddress?.state || s.carrierRoute?.destinationState || '')
    .trim()
    .toLowerCase();

/**
 * Speed that's fair across routes: a same-day local van and a 5-day interstate courier
 * can't be compared on raw averages. Each trip is compared with the typical time to the
 * same destination (city, else state) on lanes at least two couriers serve: 1 = typical,
 * 2 = twice as fast. Per courier, the median of its trips; null with fewer than 3.
 */
function laneSpeedIndex(shipments) {
  const lanes = new Map();
  for (const s of shipments) {
    const h = transitHours(s);
    const lane = laneOf(s);
    if (h == null || !lane) continue;
    if (!lanes.has(lane)) lanes.set(lane, []);
    lanes.get(lane).push({ code: s.carrierCode, h: Math.max(h, 6) }); // same-day counts as 6 h
  }
  const perCourier = new Map();
  for (const trips of lanes.values()) {
    if (new Set(trips.map((t) => t.code)).size < 2) continue;
    const typical = median(trips.map((t) => t.h));
    for (const t of trips) {
      if (!perCourier.has(t.code)) perCourier.set(t.code, []);
      perCourier.get(t.code).push(typical / t.h);
    }
  }
  return new Map([...perCourier].map(([code, xs]) => [code, xs.length >= 3 ? { index: median(xs), trips: xs.length } : null]));
}

/**
 * Which courier to use: each courier with enough shipments is scored on reliability
 * (share of shipments that ever hit an exception), route-fair speed (laneSpeedIndex) and
 * cost (median freight per shipment), each ranked against the others. Missing speed or
 * freight data counts as middling, and says so. Also the best courier per destination
 * state, where at least two have carried there.
 */
function courierAdvice(rows, shipments) {
  const eligible = rows.filter((r) => r.total >= MIN_FOR_ADVICE && !NOT_A_COURIER.test(r.carrierName));
  if (eligible.length === 0) return null;
  const speedIndex = laneSpeedIndex(shipments.filter((s) => !NOT_A_COURIER.test(s.carrierName || '')));
  for (const r of eligible) {
    const si = speedIndex.get(r.carrierCode);
    r.speedIndex = si ? Math.round(si.index * 100) / 100 : null;
    r.comparableTrips = si ? si.trips : 0;
  }
  // Absolute scales, not best-vs-worst stretching - a 3% problem rate beside a 0% one
  // is still good, and shouldn't score like the worst courier.
  const clamp = (x) => Math.max(0, Math.min(1, x));
  const cheapestFreight = Math.min(...eligible.filter((r) => r.freightCount >= 3).map((r) => r.medianFreight));
  const scored = eligible
    .map((r) => {
      // Typical speed for its routes = 0.5; twice as fast = 1; half as fast = 0.25.
      const speed = r.speedIndex == null ? 0.5 : clamp(0.5 * r.speedIndex);
      // No problems = 1; one shipment in five hitting an exception = 0.
      const reliability = clamp(1 - r.troubleRate / 0.2);
      // The cheapest = 1; twice its typical freight = 0.5.
      const cost = r.freightCount >= 3 && Number.isFinite(cheapestFreight) ? clamp(cheapestFreight / r.medianFreight) : 0.5;
      return {
        carrierCode: r.carrierCode,
        carrierName: r.carrierName,
        shipments: r.total,
        score: Math.round((0.4 * reliability + 0.35 * speed + 0.25 * cost) * 100),
        speed: Math.round(speed * 100),
        reliability: Math.round(reliability * 100),
        cost: Math.round(cost * 100),
        costKnown: r.freightCount >= 3,
        speedKnown: r.speedIndex != null,
        speedIndex: r.speedIndex,
        comparableTrips: r.comparableTrips,
        medianFreight: r.medianFreight,
        // 2 = speed and cost both measured, 1 = one of them, 0 = neither.
        evidence: (r.speedIndex != null ? 1 : 0) + (r.freightCount >= 3 ? 1 : 0),
      };
    })
    // Measured beats guessed: a courier with no data can't outrank one with real numbers.
    .sort((a, b) => b.evidence - a.evidence || b.score - a.score);
  const pick = (list, key, lowerIsBetter) => {
    const known = list.filter((r) => r[key] != null);
    if (known.length < 2) return null;
    const best = known.reduce((a, b) => ((lowerIsBetter ? b[key] < a[key] : b[key] > a[key]) ? b : a));
    return { carrierCode: best.carrierCode, carrierName: best.carrierName, value: best[key] };
  };
  const withCost = eligible.filter((r) => r.freightCount >= 3);

  // Per destination state: who has carried there, how fast, how often in trouble.
  const lanes = new Map();
  for (const s of shipments) {
    if (NOT_A_COURIER.test(s.carrierName || '')) continue;
    const state = s.deliveryAddress?.state || s.carrierRoute?.destinationState;
    if (!state) continue;
    const key = state.trim().toLowerCase();
    const lane = lanes.get(key) || { state: state.trim(), couriers: new Map() };
    const c = lane.couriers.get(s.carrierCode) || { carrierCode: s.carrierCode, carrierName: s.carrierName || s.carrierCode, n: 0, hours: [], troubled: 0, freights: [] };
    c.n += 1;
    if (s.checkpoints.some((cp) => cp.status === 'exception')) c.troubled += 1;
    if (s.freightAmount > 0) c.freights.push(s.freightAmount);
    const h = transitHours(s);
    if (h != null) c.hours.push(h);
    lane.couriers.set(s.carrierCode, c);
    lanes.set(key, lane);
  }
  const byState = [...lanes.values()]
    .map((lane) => {
      const options = [...lane.couriers.values()]
        .filter((c) => c.n >= 2)
        .map((c) => ({
          carrierCode: c.carrierCode,
          carrierName: c.carrierName,
          shipments: c.n,
          averageTransitHours: c.hours.length ? c.hours.reduce((x, y) => x + y, 0) / c.hours.length : null,
          troubleRate: c.troubled / c.n,
          medianFreight: c.freights.length ? Math.round(median(c.freights)) : null,
        }));
      if (options.length < 2) return null;
      // Fewest problems first, then fastest.
      options.sort((a, b) => a.troubleRate - b.troubleRate || (a.averageTransitHours ?? 1e9) - (b.averageTransitHours ?? 1e9));
      return { state: lane.state, recommended: options[0], options, shipments: options.reduce((n, o) => n + o.shipments, 0) };
    })
    .filter(Boolean)
    .sort((a, b) => b.shipments - a.shipments)
    .slice(0, 12);

  return {
    // Only a courier with at least one measured strength is recommended.
    recommended: scored[0].evidence > 0 ? scored[0] : null,
    ranking: scored,
    fastest: pick(eligible, 'speedIndex', false),
    mostReliable: pick(eligible, 'troubleRate', true),
    cheapest: pick(withCost, 'medianFreight', true),
    cheapestPerKg: pick(eligible.filter((r) => r.medianFreightPerKg != null), 'medianFreightPerKg', true),
    freightCoverage: { withFreight: rows.reduce((n, r) => n + r.freightCount, 0), shipments: rows.reduce((n, r) => n + r.total, 0) },
    byState,
  };
}

function endOfDay(date) {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}

/**
 * Computes summary metrics over a user's shipments in a date range. Volume here is
 * small (a few shipments/week per the product brief), so this reduces the fetched
 * documents in plain JS rather than a Mongo aggregation pipeline - simpler to read
 * and plenty fast at this scale.
 */
async function getAnalyticsSummary({ userId, from, to }) {
  // Deliveries to clients only - purchases coming in are on their own board.
  const query = { createdBy: userId, direction: { $ne: 'inbound' } };
  if (from || to) {
    query.createdAt = {};
    if (from) query.createdAt.$gte = new Date(from);
    if (to) query.createdAt.$lte = endOfDay(to);
  }

  const shipments = await Shipment.find(query);

  // Average transit time: Pending -> Delivered, using the oldest checkpoint (or
  // shippingDate/createdAt if checkpoints haven't landed yet) as the "Pending" anchor.
  const transitHours = [];
  for (const s of shipments) {
    if (s.status !== 'delivered') continue;
    const delivered = [...s.checkpoints].reverse().find((cp) => cp.status === 'delivered');
    if (!delivered) continue;
    const start = s.checkpoints.length ? s.checkpoints[0].checkpointTime : s.shippingDate || s.createdAt;
    const hours = (new Date(delivered.checkpointTime) - new Date(start)) / HOUR_MS;
    if (hours >= 0) transitHours.push(hours);
  }
  const averageTransitHours = transitHours.length
    ? transitHours.reduce((sum, h) => sum + h, 0) / transitHours.length
    : null;
  // An average on its own hides the spread - the fastest/slowest pair is what tells
  // you whether 3.7 days is the norm or the midpoint of 1 day and 7.
  const fastestTransitHours = transitHours.length ? Math.min(...transitHours) : null;
  const slowestTransitHours = transitHours.length ? Math.max(...transitHours) : null;

  // On-time delivery %: of delivered shipments with an estimatedDelivery set, the
  // share where the delivered checkpoint landed on or before that date.
  let onTimeCount = 0;
  let onTimeEligible = 0;
  for (const s of shipments) {
    if (s.status !== 'delivered' || !s.estimatedDelivery) continue;
    const delivered = [...s.checkpoints].reverse().find((cp) => cp.status === 'delivered');
    if (!delivered) continue;
    onTimeEligible += 1;
    if (new Date(delivered.checkpointTime) <= endOfDay(s.estimatedDelivery)) onTimeCount += 1;
  }
  const onTimeDeliveryRate = onTimeEligible ? onTimeCount / onTimeEligible : null;

  // Per-courier comparison - the point of tracking more than one courier is being able
  // to see which one is faster, more punctual and less trouble on the same lanes.
  const byCarrier = new Map();
  for (const s of shipments) {
    const key = s.carrierCode;
    if (!byCarrier.has(key)) {
      byCarrier.set(key, {
        carrierCode: key,
        carrierName: s.carrierName || key,
        total: 0,
        exceptions: 0,
        delivered: 0,
        transitHoursSum: 0,
        onTimeEligible: 0,
        onTimeCount: 0,
        // Freight (from Zoho invoices / the master sheet) and any trouble in the history.
        freights: [],
        perKg: [],
        troubled: 0,
      });
    }
    const b = byCarrier.get(key);
    b.total += 1;
    if (s.status === 'exception') b.exceptions += 1;
    if (s.checkpoints.some((cp) => cp.status === 'exception')) b.troubled += 1;
    if (s.freightAmount > 0) {
      b.freights.push(s.freightAmount);
      if (s.weightKg > 0) b.perKg.push(s.freightAmount / s.weightKg);
    }
    const deliveredCp = [...s.checkpoints].reverse().find((cp) => cp.status === 'delivered');
    if (s.status === 'delivered' && deliveredCp) {
      const start = s.checkpoints.length ? s.checkpoints[0].checkpointTime : s.shippingDate || s.createdAt;
      const hours = (new Date(deliveredCp.checkpointTime) - new Date(start)) / HOUR_MS;
      if (hours >= 0) {
        b.delivered += 1;
        b.transitHoursSum += hours;
      }
      if (s.estimatedDelivery) {
        b.onTimeEligible += 1;
        if (new Date(deliveredCp.checkpointTime) <= endOfDay(s.estimatedDelivery)) b.onTimeCount += 1;
      }
    }
  }
  const exceptionRateByCarrier = [...byCarrier.values()]
    .map(({ transitHoursSum, freights, perKg, ...b }) => ({
      ...b,
      rate: b.total ? b.exceptions / b.total : 0,
      averageTransitHours: b.delivered ? transitHoursSum / b.delivered : null,
      onTimeRate: b.onTimeEligible ? b.onTimeCount / b.onTimeEligible : null,
      troubleRate: b.total ? b.troubled / b.total : 0,
      freightCount: freights.length,
      freightTotal: Math.round(freights.reduce((x, y) => x + y, 0)),
      // Median, so one big consignment doesn't make a courier look expensive.
      medianFreight: freights.length ? Math.round(median(freights)) : null,
      medianFreightPerKg: perKg.length ? Math.round(median(perKg) * 10) / 10 : null,
    }))
    .sort((a, b) => b.total - a.total);
  const exceptionCount = shipments.filter((s) => s.status === 'exception').length;

  // Where the book of business is sitting right now, and how much of it has already
  // blown its promised date - the two numbers an ops lead checks before anything else.
  const statusBreakdown = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  let lateCount = 0;
  const now = new Date();
  for (const s of shipments) {
    if (statusBreakdown[s.status] !== undefined) statusBreakdown[s.status] += 1;
    if (s.status !== 'delivered' && s.estimatedDelivery && endOfDay(s.estimatedDelivery) < now) {
      lateCount += 1;
    }
  }

  // Customer satisfaction over the same set of shipments. Scoped by shipment id
  // rather than date, so a rating left last week for a shipment inside the range
  // still counts toward that range.
  const feedbacks = await Feedback.find({ shipmentId: { $in: shipments.map((s) => s._id) } });
  const ratingBreakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const f of feedbacks) ratingBreakdown[f.rating] += 1;
  const averageRating = feedbacks.length
    ? feedbacks.reduce((sum, f) => sum + f.rating, 0) / feedbacks.length
    : null;
  const deliveredTotal = shipments.filter((s) => s.status === 'delivered').length;

  return {
    totalShipments: shipments.length,
    totalDelivered: transitHours.length,
    averageTransitHours,
    fastestTransitHours,
    slowestTransitHours,
    onTimeDeliveryRate,
    onTimeEligible,
    onTimeCount,
    statusBreakdown,
    lateCount,
    averageRating,
    feedbackCount: feedbacks.length,
    feedbackEligible: deliveredTotal,
    ratingBreakdown,
    exceptionRateByCarrier,
    courierAdvice: courierAdvice(exceptionRateByCarrier, shipments),
    exceptionCount,
    exceptionRate: shipments.length ? exceptionCount / shipments.length : 0,
    weekdayBreakdown: weekdayBreakdown(shipments, await stockOutsBetween(from, to)),
    locationBreakdown: locationBreakdown(shipments),
    dateRange: { from: from || null, to: to || null },
  };
}

module.exports = { getAnalyticsSummary, courierAdvice };
