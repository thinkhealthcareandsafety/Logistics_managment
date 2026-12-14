import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import clsx from 'clsx';
import type { Shipment, ShipmentStatus } from '../types/shipment';
import { deliveredOn, deliverTo } from '../utils/logistics';
import { relationLabel } from './receipt/ReceiptForm';
import { ShipmentsWhatsAppDialog } from './ShipmentsWhatsAppDialog';
import { WhatsAppIcon } from './stock/ShareStockDialog';
import { Pagination } from './ui/Pagination';

type Direction = 'outbound' | 'inbound';
type BoardCol = { key: string; statuses: ShipmentStatus[]; label: string; dot: string };

/**
 * Going out to clients: what's moving and what's delivered (not-yet-picked-up and held
 * shipments are in the summary above). Coming in from suppliers: there's no summary, so
 * the board shows everything - waiting for the supplier to dispatch, and held ones in transit.
 */
const COLUMNS: Record<Direction, BoardCol[]> = {
  outbound: [
    { key: 'in_transit', statuses: ['in_transit'], label: 'In transit', dot: 'bg-sky-500' },
    { key: 'out_for_delivery', statuses: ['out_for_delivery'], label: 'Out for delivery', dot: 'bg-amber-500' },
    { key: 'delivered', statuses: ['delivered'], label: 'Delivered', dot: 'bg-emerald-500' },
  ],
  inbound: [
    { key: 'pending', statuses: ['pending'], label: 'Awaiting dispatch', dot: 'bg-slate-400' },
    { key: 'in_transit', statuses: ['in_transit', 'exception'], label: 'On the way', dot: 'bg-sky-500' },
    { key: 'out_for_delivery', statuses: ['out_for_delivery'], label: 'Out for delivery', dot: 'bg-amber-500' },
    { key: 'delivered', statuses: ['delivered'], label: 'Received', dot: 'bg-emerald-500' },
  ],
};

/** How it reached the client - so a month's count says what it's made of. */
type Kind = 'courier' | 'self' | 'hand';
const HAND = ['porter', 'transport', 'bus', 'other', 'skyking-india'];
const kindOf = (s: Shipment): Kind => (s.carrierCode === 'self' ? 'self' : HAND.includes(s.carrierCode) ? 'hand' : 'courier');
const KIND_LABEL: Record<Direction, Record<Kind | 'all' | 'dupes', string>> = {
  outbound: { all: 'All', courier: 'By courier', self: 'Self pickup', hand: 'Porter / transport', dupes: 'Possible doubles' },
  inbound: { all: 'All', courier: 'By courier', self: 'We collected', hand: 'Porter / transport', dupes: 'Possible doubles' },
};
const istDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
const normName = (v?: string) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Records that look like the same delivery entered twice: the same AWB, or the same
 * client, courier and delivery day (e.g. one Zoho order split into two packages, or a
 * shipment typed in by hand and also imported). The first stays; the rest are flagged.
 */
function possibleDoubles(list: Shipment[]): Set<string> {
  const seen = new Map<string, string>();
  const out = new Set<string>();
  for (const s of [...list].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())) {
    const on = deliveredOn(s);
    const keys = [
      s.trackingNumber && `awb:${s.trackingNumber.trim().toUpperCase()}`,
      normName(s.customerInfo?.name) && on && `cust:${normName(s.customerInfo?.name)}|${s.carrierCode}|${istDay(on)}`,
    ].filter(Boolean) as string[];
    if (keys.some((k) => seen.has(k))) out.add(s._id);
    else keys.forEach((k) => seen.set(k, s._id));
  }
  return out;
}

/** Cards per page in a column - the delivered pile runs to hundreds. */
const PAGE = 25;

const titleCase = (v: string) => v.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
/** "YYYY-MM" in India time. */
const istMonth = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).format(d).slice(0, 7);
const monthLabel = (key: string) =>
  new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${key}-01T00:00:00Z`));
const shortDate = (d: Date) => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(d);

/**
 * Where the shipment is: the courier's latest scan while it travels; once delivered,
 * where it was delivered (the delivery scan's place, else the delivery address).
 */
function locationOf(s: Shipment): string {
  if (s.status === 'delivered') {
    const scan = [...(s.checkpoints || [])].reverse().find((c) => c.status === 'delivered' && c.location);
    return titleCase(scan?.location || '') || deliverTo(s).place;
  }
  return titleCase(s.currentLocation || '') || '';
}

/**
 * Columns by stage - in transit, out for delivery, delivered - each shipment with its
 * customer (or, coming in, its supplier) and where it is now. Delivered can be narrowed
 * to one month.
 */
export function ShipmentBoard({
  shipments,
  direction = 'outbound',
  action = null,
}: {
  shipments: Shipment[];
  direction?: Direction;
  /** A button for the header, e.g. "Add incoming". */
  action?: ReactNode;
}) {
  const columns = COLUMNS[direction];
  const kindLabel = KIND_LABEL[direction];
  const byStatus = useMemo(() => {
    const out: Record<string, Shipment[]> = Object.fromEntries(columns.map((c) => [c.key, []]));
    for (const s of shipments) {
      const col = columns.find((c) => c.statuses.includes(s.status));
      if (col) out[col.key].push(s);
    }
    const time = (s: Shipment) => new Date(s.lastCheckedAt || s.updatedAt || s.createdAt).getTime();
    for (const c of columns) {
      if (c.key === 'delivered') out[c.key].sort((a, b) => (deliveredOn(b)?.getTime() ?? 0) - (deliveredOn(a)?.getTime() ?? 0));
      else out[c.key].sort((a, b) => time(b) - time(a));
    }
    return out as Record<string, Shipment[]> & { delivered: Shipment[] };
  }, [shipments, columns]);

  // Months that have deliveries, newest first, with their counts.
  const months = useMemo(() => {
    const m = new Map<string, number>();
    // A delivery dated in the future is a typo, not a month to pick (it stays under "All months").
    const now = Date.now();
    for (const s of byStatus.delivered) {
      const on = deliveredOn(s);
      if (on && on.getTime() <= now) m.set(istMonth(on), (m.get(istMonth(on)) || 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [byStatus.delivered]);

  const [month, setMonth] = useState<string>(''); // '' = the latest month with deliveries
  const chosenMonth = month || months[0]?.[0] || 'all';
  const delivered = useMemo(
    () => (chosenMonth === 'all' ? byStatus.delivered : byStatus.delivered.filter((s) => { const on = deliveredOn(s); return on && istMonth(on) === chosenMonth; })),
    [byStatus.delivered, chosenMonth]
  );
  // What the month's number is made of, and which records look like double entries.
  const [kind, setKind] = useState<Kind | 'all' | 'dupes'>('all');
  const doubles = useMemo(() => possibleDoubles(delivered), [delivered]);
  const kindCounts = useMemo(() => {
    const c = { all: delivered.length, courier: 0, self: 0, hand: 0, dupes: doubles.size };
    for (const s of delivered) c[kindOf(s)] += 1;
    return c;
  }, [delivered, doubles]);
  const shownDelivered = useMemo(
    () => (kind === 'all' ? delivered : kind === 'dupes' ? delivered.filter((s) => doubles.has(s._id)) : delivered.filter((s) => kindOf(s) === kind)),
    [delivered, doubles, kind]
  );

  // The column (or delivered month) being shared on WhatsApp.
  const [share, setShare] = useState<{ shipments: Shipment[]; scope: string } | null>(null);

  return (
    <section className="rounded-xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      {share && <ShipmentsWhatsAppDialog fixed shipments={share.shipments} scope={share.scope} onClose={() => setShare(null)} />}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold text-slate-950">{direction === 'inbound' ? 'Incoming board' : 'Shipment board'}</h2>
          <p className="mt-0.5 text-[13px] text-slate-500">
            {direction === 'inbound'
              ? 'Things we’ve bought or imported, on their way to us - by stage.'
              : 'Where each shipment is right now, by stage.'}
          </p>
        </div>
        {action}
      </div>
      <div className={clsx('grid grid-cols-1 divide-y divide-slate-200 md:divide-x md:divide-y-0', columns.length === 4 ? 'md:grid-cols-4' : 'md:grid-cols-3')}>
        {columns.map((col) => {
          const isDelivered = col.key === 'delivered';
          const list = isDelivered ? shownDelivered : byStatus[col.key];
          return (
            <BoardColumn
              key={col.key}
              label={col.label}
              dot={col.dot}
              count={list.length}
              shipments={list}
              resetKey={isDelivered ? `${chosenMonth}|${kind}` : ''}
              doubles={isDelivered ? doubles : undefined}
              who={direction === 'inbound' ? 'supplier' : 'client'}
              breakdown={
                isDelivered && delivered.length > 0 ? (
                  <div className="flex flex-wrap gap-1 border-b border-slate-100 bg-slate-50/40 px-4 py-2" role="group" aria-label="What the delivered count is made of">
                    {(['all', 'courier', 'self', 'hand', 'dupes'] as const)
                      .filter((k) => k === 'all' || kindCounts[k] > 0)
                      .map((k) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setKind(k)}
                          aria-pressed={kind === k}
                          className={clsx(
                            'rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums transition',
                            kind === k
                              ? k === 'dupes' ? 'border-amber-300 bg-amber-100 text-amber-900' : 'border-brand-300 bg-brand-50 text-brand-900'
                              : k === 'dupes' ? 'border-amber-200 bg-white text-amber-800 hover:bg-amber-50' : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                          )}
                        >
                          {kindLabel[k]} {kindCounts[k]}
                        </button>
                      ))}
                  </div>
                ) : null
              }
              onShare={() =>
                setShare({
                  shipments: list,
                  scope: `${direction === 'inbound' ? 'Incoming · ' : ''}${
                    isDelivered ? `${col.label} · ${chosenMonth === 'all' ? 'all months' : monthLabel(chosenMonth)}${kind === 'all' ? '' : ` · ${kindLabel[kind]}`}` : col.label
                  }`,
                })
              }
              control={
                isDelivered && months.length > 0 ? (
                  <label className="relative">
                    <span className="sr-only">{col.label} in month</span>
                    <select
                      value={chosenMonth}
                      onChange={(e) => setMonth(e.target.value)}
                      className="h-7 max-w-[11rem] cursor-pointer appearance-none rounded-md border border-slate-200 bg-white pl-2 pr-6 text-[12px] font-medium text-slate-700 outline-none hover:border-slate-300 focus:border-brand-500"
                    >
                      {months.map(([key, n]) => (
                        <option key={key} value={key}>
                          {monthLabel(key)} ({n})
                        </option>
                      ))}
                      <option value="all">All months ({byStatus.delivered.length})</option>
                    </select>
                    <svg className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                      <path d="m7 10 5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </label>
                ) : null
              }
            />
          );
        })}
      </div>
    </section>
  );
}

function BoardColumn({
  label,
  dot,
  count,
  shipments,
  control,
  resetKey,
  onShare,
  breakdown = null,
  doubles,
  who = 'client',
}: {
  label: string;
  dot: string;
  count: number;
  shipments: Shipment[];
  control: ReactNode;
  resetKey: string;
  /** Opens this column's shipments as a WhatsApp message. */
  onShare: () => void;
  breakdown?: ReactNode;
  doubles?: Set<string>;
  /** Whose name the card leads with - the client, or for incoming goods the supplier. */
  who?: 'client' | 'supplier';
}) {
  const [paged, setPaged] = useState({ key: resetKey, page: 1 });
  const pageCount = Math.max(1, Math.ceil(shipments.length / PAGE));
  // Back to page 1 when the month changes; never past the last page.
  const page = paged.key === resetKey ? Math.min(paged.page, pageCount) : 1;
  const listRef = useRef<HTMLUListElement>(null);
  const goTo = (p: number) => {
    setPaged({ key: resetKey, page: p });
    listRef.current?.scrollTo({ top: 0 });
  };
  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex items-center justify-between gap-2 bg-slate-50/70 px-4 py-2.5">
        <h3 className="flex items-center gap-2 text-[13px] font-semibold text-slate-900">
          <span className={clsx('h-2 w-2 rounded-full', dot)} aria-hidden />
          {label}
          <span className="font-normal tabular-nums text-slate-500">{count}</span>
        </h3>
        <div className="flex items-center gap-1.5">
          {control}
          <button
            type="button"
            onClick={onShare}
            disabled={count === 0}
            title={`Send ${label.toLowerCase()} on WhatsApp`}
            aria-label={`Send ${label.toLowerCase()} shipments on WhatsApp`}
            className="flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-[12px] font-medium text-[#1f9d55] transition hover:border-[#1f9d55]/40 hover:bg-[#1f9d55]/5 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <WhatsAppIcon />
            <span className="hidden xl:inline">Share</span>
          </button>
        </div>
      </div>
      {breakdown}
      <ul ref={listRef} className="max-h-[420px] flex-1 divide-y divide-slate-100 overflow-y-auto">
        {shipments.length === 0 && <li className="px-4 py-8 text-center text-[13px] text-slate-400">Nothing here</li>}
        {shipments.slice((page - 1) * PAGE, page * PAGE).map((s) => {
          const where = locationOf(s);
          const on = s.status === 'delivered' ? deliveredOn(s) : null;
          return (
            <li key={s._id}>
              <Link to={`/shipments/${s._id}`} className="block px-4 py-2.5 transition hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-600">
                <p className="truncate text-[13px] font-medium text-slate-900">{s.customerInfo?.name || s.productDetails?.name || s.trackingNumber}</p>
                {/* Coming in, what was bought matters as much as who it's from. */}
                {who === 'supplier' && s.customerInfo?.name && s.productDetails?.name && (
                  <p className="truncate text-[12px] text-slate-600">
                    {s.productDetails.name}
                    {s.productDetails.quantity > 1 ? ` × ${s.productDetails.quantity}` : ''}
                  </p>
                )}
                <p className={clsx('mt-0.5 flex items-center gap-1 truncate text-[12px]', where ? 'text-slate-600' : 'text-slate-400')}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0" aria-hidden>
                    <path d="M12 21s-7-5.5-7-11a7 7 0 1 1 14 0c0 5.5-7 11-7 11Z" />
                    <circle cx="12" cy="10" r="2.5" />
                  </svg>
                  <span className="truncate">{where || 'Location not reported yet'}</span>
                </p>
                <p className="mt-0.5 truncate text-[11px] tabular-nums text-slate-400">
                  {s.trackingNumber}
                  {s.carrierName ? ` · ${s.carrierName}` : ''}
                  {on ? ` · ${shortDate(on)}` : ''}
                </p>
                {s.status === 'exception' && <p className="mt-0.5 truncate text-[11px] font-medium text-red-700">Held up - check with the courier</p>}
                {doubles?.has(s._id) && (
                  <p className="mt-0.5 truncate text-[11px] font-medium text-amber-700" title={`Same AWB, or same ${who}, courier and day as another delivered record - open it and delete the extra one if it's the same delivery`}>
                    Possible double entry
                  </p>
                )}
                {s.status === 'delivered' && s.receipt?.confirmedAt && (
                  <p className="mt-0.5 truncate text-[11px] font-medium text-emerald-700">
                    ✓ Received by {s.receipt.receivedBy} ({relationLabel(s.receipt.relation)})
                  </p>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
      {shipments.length > PAGE && (
        <div className="border-t border-slate-100 px-4 py-2">
          <Pagination compact page={page} pageSize={PAGE} total={shipments.length} onPage={goTo} label={`${label} pages`} />
        </div>
      )}
    </div>
  );
}

/** The board's shape while shipments load. */
export function BoardSkeleton() {
  return (
    <section className="rounded-xl border border-slate-200 bg-white" aria-busy="true" aria-label="Loading the shipment board">
      <div className="space-y-2 border-b border-slate-200 px-4 py-3">
        <div className="h-4 w-36 shimmer rounded bg-slate-200" />
        <div className="h-3 w-56 shimmer rounded bg-slate-100" />
      </div>
      <div className="grid grid-cols-1 divide-y divide-slate-200 md:grid-cols-3 md:divide-x md:divide-y-0">
        {[0, 1, 2].map((c) => (
          <div key={c} className="space-y-3 p-4">
            <div className="h-3.5 w-28 shimmer rounded bg-slate-200" />
            {[0, 1, 2].map((r) => (
              <div key={r} className="space-y-1.5">
                <div className="h-3.5 w-3/4 shimmer rounded bg-slate-100" />
                <div className="h-3 w-1/2 shimmer rounded bg-slate-100" />
              </div>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}
