import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { useShipments } from '../hooks/useShipments';
import { deliveredOn } from '../utils/logistics';
import type { Shipment } from '../types/shipment';
import { Pagination } from '../components/ui/Pagination';
import { Skeleton, Spinner } from '../components/ui/Loading';
import { relationLabel } from '../components/receipt/ReceiptForm';
import {
  STAGE_BUTTON,
  nextReceiptStage,
  receiptSettingsQuery,
  sendReceiptEmail,
  suggestedReceiptStage,
  useEmailReceiptLink,
  useSendSuggestedReceipts,
  type ReceiptStage,
} from '../components/receipt/DeliveryReceiptCard';

type Tab = 'suggested' | 'pending' | 'confirmed' | 'missing' | 'noemail';
const TABS: { value: Tab; label: string }[] = [
  { value: 'suggested', label: 'Suggested to send today' },
  { value: 'pending', label: 'Not confirmed' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'missing', label: 'Invoice / challan missing' },
  { value: 'noemail', label: 'No client email' },
];
const PAGE = 50;

/** "YYYY-MM" in India time. */
const istMonth = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).format(d).slice(0, 7);
const monthLabel = (key: string) =>
  new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${key}-01T00:00:00Z`));
const shortDate = (d: Date | string) => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(d));

const confirmed = (s: Shipment) => Boolean(s.receipt?.confirmedAt);
/** Confirmed, but the receiver left the invoice or the challan unticked. */
const papersMissing = (s: Shipment) => confirmed(s) && (s.receipt?.invoiceReceived === false || s.receipt?.challanReceived === false);
const hasEmail = (s: Shipment) => Boolean(s.customerInfo?.email?.trim());
/** Due an email today by the schedule and has an address to send it to. */
const suggested = (s: Shipment) => hasEmail(s) && suggestedReceiptStage(s) !== null;
const DUE_LABEL: Record<ReceiptStage, string> = { first: 'Link not sent yet', reminder: 'Reminder due (2 days, no reply)', final: 'Final reminder due (day 5) · CC sales' };

/**
 * How many clients have confirmed their delivery on the receipt link (name, photo,
 * signature, and ticks for parcel / invoice / delivery challan) and how many haven't -
 * by delivery month, with the ones still waiting a click away from a reminder email.
 */
export function DeliveryConfirmations() {
  const { data: active, isLoading: l1 } = useShipments({ archived: false });
  const { data: archived, isLoading: l2 } = useShipments({ archived: true });
  const { data: settings } = useQuery(receiptSettingsQuery);
  const emailLink = useEmailReceiptLink();
  const sendAll = useSendSuggestedReceipts();

  // Deliveries to clients - purchases coming in to us don't get a receipt link.
  const delivered = useMemo(
    () =>
      [...(active || []), ...(archived || [])]
        .filter((s) => s.status === 'delivered' && s.direction !== 'inbound')
        .sort((a, b) => (deliveredOn(b)?.getTime() ?? 0) - (deliveredOn(a)?.getTime() ?? 0)),
    [active, archived]
  );

  const months = useMemo(() => {
    const m = new Map<string, number>();
    const now = Date.now();
    for (const s of delivered) {
      const on = deliveredOn(s);
      if (on && on.getTime() <= now) m.set(istMonth(on), (m.get(istMonth(on)) || 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [delivered]);
  const [month, setMonth] = useState('');
  const chosen = month || months[0]?.[0] || 'all';
  const inMonth = useMemo(
    () => (chosen === 'all' ? delivered : delivered.filter((s) => { const on = deliveredOn(s); return on && istMonth(on) === chosen; })),
    [delivered, chosen]
  );

  const counts = useMemo(() => {
    const done = inMonth.filter(confirmed).length;
    return {
      total: inMonth.length,
      confirmed: done,
      pending: inMonth.length - done,
      missing: inMonth.filter(papersMissing).length,
      noemail: inMonth.filter((s) => !confirmed(s) && !hasEmail(s)).length,
      suggested: inMonth.filter(suggested).length,
      emailed: inMonth.filter((s) => !confirmed(s) && s.receiptEmailSentAt).length,
    };
  }, [inMonth]);
  // The bulk button sends across all months, like the server does.
  const allSuggested = useMemo(() => delivered.filter(suggested).length, [delivered]);
  const pct = counts.total ? Math.round((counts.confirmed / counts.total) * 100) : 0;

  const [tab, setTab] = useState<Tab>('suggested');
  const [search, setSearch] = useState('');
  const list = useMemo(() => {
    let out =
      tab === 'suggested' ? inMonth.filter(suggested)
      : tab === 'pending' ? inMonth.filter((s) => !confirmed(s))
      : tab === 'confirmed' ? inMonth.filter(confirmed)
      : tab === 'missing' ? inMonth.filter(papersMissing)
      : inMonth.filter((s) => !confirmed(s) && !hasEmail(s));
    const q = search.trim().toLowerCase();
    if (q) out = out.filter((s) => [s.trackingNumber, s.customerInfo?.name, s.customerInfo?.email, s.carrierName].some((v) => String(v || '').toLowerCase().includes(q)));
    return out;
  }, [inMonth, tab, search]);

  const [paged, setPaged] = useState({ key: '', page: 1 });
  const resetKey = `${chosen}|${tab}|${search}`;
  const page = paged.key === resetKey ? Math.min(paged.page, Math.max(1, Math.ceil(list.length / PAGE))) : 1;
  const loading = l1 || l2;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-slate-950">Delivery confirmation</h1>
          <p className="mt-1 text-[13px] text-slate-500">
            Clients who confirmed receipt - name, photo, signature, and whether the invoice and delivery challan came with the parcel.
          </p>
        </div>
        {months.length > 0 && (
          <label className="relative">
            <span className="sr-only">Delivered in month</span>
            <select
              value={chosen}
              onChange={(e) => setMonth(e.target.value)}
              className="h-9 cursor-pointer appearance-none rounded-lg border border-slate-200 bg-white pl-3 pr-8 text-[13px] font-medium text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.04)] outline-none hover:border-slate-300 focus:border-brand-500"
            >
              {months.map(([key, n]) => (
                <option key={key} value={key}>
                  Delivered in {monthLabel(key)} ({n})
                </option>
              ))}
              <option value="all">All months ({delivered.length})</option>
            </select>
            <svg className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
              <path d="m7 10 5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </label>
        )}
      </header>

      {settings && !settings.emailConfigured && (
        <div role="alert" className="rounded-xl bg-amber-50 px-4 py-3 text-[13px] text-amber-900 ring-1 ring-inset ring-amber-200">
          <p className="font-semibold">Email isn’t set up on the server yet</p>
          <p className="mt-0.5 text-amber-800">
            The receipt link goes to clients by email when a shipment is delivered, but no email can go out until the server’s SMTP settings are added
            (SMTP_HOST, SMTP_USER, SMTP_PASS, SMTP_FROM).
          </p>
        </div>
      )}

      {settings?.autoSend === false && (
        <div className="flex flex-col gap-3 rounded-xl bg-brand-50 px-4 py-3 ring-1 ring-inset ring-brand-200 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 text-[13px]">
            <p className="font-semibold text-slate-900">
              {loading ? 'Checking who to email…' : allSuggested ? `${allSuggested} client${allSuggested > 1 ? 's' : ''} to email today` : 'No emails due today'}
            </p>
            <p className="mt-0.5 text-slate-600">
              Automatic emails are off for now, so nothing goes out by itself. Suggested: the link on delivery, a reminder after 2 days, a final reminder on
              day 5 (sales in CC) - then a phone call.
            </p>
          </div>
          <button
            type="button"
            className="btn-primary inline-flex h-8 shrink-0 items-center gap-1.5 px-3 py-0 text-[13px]"
            disabled={!allSuggested || sendAll.isPending || settings.emailConfigured === false}
            onClick={() => {
              if (window.confirm(`Send today’s suggested emails to ${allSuggested} client${allSuggested > 1 ? 's' : ''}?`)) sendAll.mutate();
            }}
          >
            {sendAll.isPending && <Spinner className="h-3.5 w-3.5" />}
            {sendAll.isPending ? 'Sending…' : `Send all suggested (${allSuggested})`}
          </button>
        </div>
      )}

      <section aria-label="Summary" className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04)] lg:grid-cols-4">
        <Tile loading={loading} label="Delivered" value={counts.total} detail={chosen === 'all' ? 'All months' : monthLabel(chosen)} />
        <Tile loading={loading} label="Confirmed by the client" value={counts.confirmed} detail={`${pct}% of deliveries`} tone="good" onClick={() => setTab('confirmed')} selected={tab === 'confirmed'} />
        <Tile
          loading={loading}
          label="Not confirmed yet"
          value={counts.pending}
          detail={`${counts.emailed} emailed the link · ${counts.noemail} with no email`}
          tone={counts.pending ? 'warn' : undefined}
          onClick={() => setTab('pending')}
          selected={tab === 'pending'}
        />
        <Tile
          loading={loading}
          label="Invoice / challan missing"
          value={counts.missing}
          detail={counts.missing ? 'Confirmed, but a paper didn’t come' : 'Every confirmed parcel had its papers'}
          tone={counts.missing ? 'danger' : undefined}
          onClick={() => setTab('missing')}
          selected={tab === 'missing'}
        />
      </section>

      {!loading && counts.total > 0 && (
        <div className="space-y-1.5">
          <div className="flex h-2.5 overflow-hidden rounded-full bg-slate-200" role="img" aria-label={`${pct}% confirmed`}>
            <div className="bg-emerald-500" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-[12px] text-slate-500">
            {counts.confirmed} of {counts.total} confirmed ({pct}%)
          </p>
        </div>
      )}

      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
          <div role="tablist" aria-label="Which deliveries" className="inline-flex max-w-full gap-0.5 overflow-x-auto rounded-lg bg-slate-100 p-0.5">
            {TABS.map((t) => (
              <button
                key={t.value}
                type="button"
                role="tab"
                aria-selected={tab === t.value}
                onClick={() => setTab(t.value)}
                className={clsx(
                  'inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] font-medium transition',
                  tab === t.value ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'
                )}
              >
                {t.label}
                <span className="tabular-nums text-slate-400">{loading ? '' : counts[t.value]}</span>
              </button>
            ))}
          </div>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search client, AWB, email…"
            aria-label="Search deliveries"
            className="h-8 w-full rounded-lg border border-slate-200 bg-white px-3 text-[13px] outline-none placeholder:text-slate-400 hover:border-slate-300 focus:border-brand-500 lg:w-72"
          />
        </div>

        {loading ? (
          <div className="space-y-3 p-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : list.length === 0 ? (
          <p className="px-4 py-12 text-center text-[13px] text-slate-400">
            {tab === 'suggested' ? 'Nobody is due an email today.' : tab === 'pending' && counts.total ? 'Every delivery here is confirmed.' : 'Nothing here.'}
          </p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {list.slice((page - 1) * PAGE, page * PAGE).map((s) => (
              <Row
                key={s._id}
                s={s}
                canEmail={settings?.emailConfigured !== false}
                sending={emailLink.isPending && emailLink.variables?.id === s._id}
                onEmail={() => sendReceiptEmail(s, emailLink.mutate)}
              />
            ))}
          </ul>
        )}
        {list.length > PAGE && (
          <div className="border-t border-slate-100 px-4 py-2">
            <Pagination page={page} pageSize={PAGE} total={list.length} onPage={(p) => setPaged({ key: resetKey, page: p })} label="Delivery pages" />
          </div>
        )}
      </section>
    </div>
  );
}

function Row({ s, canEmail, sending, onEmail }: { s: Shipment; canEmail: boolean; sending: boolean; onEmail: () => void }) {
  const on = deliveredOn(s);
  const r = s.receipt;
  const done = confirmed(s);
  const next = nextReceiptStage(s);
  const due = hasEmail(s) ? suggestedReceiptStage(s) : null;
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
      <Link to={`/shipments/${s._id}`} className="min-w-0 flex-1 rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-600">
        <p className="truncate text-[13px] font-medium text-slate-900 hover:text-brand-800">{s.customerInfo?.name || s.productDetails?.name || s.trackingNumber}</p>
        <p className="mt-0.5 truncate text-[12px] tabular-nums text-slate-500">
          {s.trackingNumber}
          {s.carrierName ? ` · ${s.carrierName}` : ''}
          {on ? ` · delivered ${shortDate(on)}` : ''}
        </p>
      </Link>

      {done && r ? (
        <div className="min-w-0 text-[12px] sm:w-[22rem]">
          <p className="truncate font-medium text-emerald-700">
            ✓ {r.receivedBy} ({relationLabel(r.relation)}){r.confirmedAt ? ` · ${shortDate(r.confirmedAt)}` : ''}
          </p>
          <p className="mt-0.5 flex flex-wrap gap-1">
            <Paper label="Invoice" value={r.invoiceReceived} />
            <Paper label="Challan" value={r.challanReceived} />
            {r.condition && r.condition !== 'good' && (
              <span className="rounded bg-red-50 px-1.5 py-px font-medium text-red-700 ring-1 ring-inset ring-red-200">{r.condition === 'damaged' ? 'Box damaged' : 'Items missing'}</span>
            )}
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 items-center justify-between gap-3 text-[12px] sm:w-[22rem]">
          <span className={clsx('truncate', !hasEmail(s) ? 'font-medium text-amber-700' : due ? 'font-medium text-brand-800' : 'text-slate-500')}>
            {!hasEmail(s)
              ? 'No client email'
              : due
                ? `Suggested: ${DUE_LABEL[due]}`
                : !next
                  ? 'All 3 emails sent · call the client'
                  : s.receiptReminderSentAt
                    ? `Reminder sent ${shortDate(s.receiptReminderSentAt)} · waiting`
                    : s.receiptEmailSentAt
                      ? `Emailed ${shortDate(s.receiptEmailSentAt)} · waiting`
                      : `Not emailed yet · ${s.customerInfo.email}`}
          </span>
          <button
            type="button"
            onClick={onEmail}
            disabled={!canEmail || sending}
            title={canEmail ? 'Email the client now' : 'Email isn’t set up on the server yet'}
            className={clsx(
              'inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 font-medium transition disabled:cursor-not-allowed disabled:opacity-50',
              due ? 'border-brand-600 bg-brand-600 text-white hover:bg-brand-700' : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50'
            )}
          >
            {sending && <Spinner className="h-3 w-3" />}
            {next ? STAGE_BUTTON[next] : 'Send link again'}
          </button>
        </div>
      )}
    </li>
  );
}

/** One paper's tick from the receipt - unknown on receipts from before the ticks existed. */
function Paper({ label, value }: { label: string; value?: boolean | null }) {
  if (value == null) return <span className="rounded bg-slate-50 px-1.5 py-px text-slate-400 ring-1 ring-inset ring-slate-200">{label}: not asked</span>;
  return value ? (
    <span className="rounded bg-emerald-50 px-1.5 py-px text-emerald-700 ring-1 ring-inset ring-emerald-200">✓ {label}</span>
  ) : (
    <span className="rounded bg-amber-50 px-1.5 py-px font-medium text-amber-800 ring-1 ring-inset ring-amber-200">✗ {label} not received</span>
  );
}

function Tile({
  label,
  value,
  detail,
  loading,
  tone,
  onClick,
  selected,
}: {
  label: string;
  value: number;
  detail: string;
  loading: boolean;
  tone?: 'good' | 'warn' | 'danger';
  onClick?: () => void;
  selected?: boolean;
}) {
  const body = (
    <>
      <p className="text-[12px] font-medium text-slate-500">{label}</p>
      {loading ? (
        <Skeleton className="mt-2 h-7 w-14" />
      ) : (
        <p
          className={clsx(
            'mt-1 text-[26px] font-semibold tabular-nums tracking-[-0.02em]',
            tone === 'good' ? 'text-emerald-700' : tone === 'warn' ? 'text-amber-700' : tone === 'danger' ? 'text-red-700' : 'text-slate-950'
          )}
        >
          {value}
        </p>
      )}
      <p className="mt-0.5 truncate text-[12px] text-slate-500">{loading ? ' ' : detail}</p>
    </>
  );
  return onClick ? (
    <button type="button" onClick={onClick} aria-pressed={selected} className={clsx('px-4 py-3 text-left transition hover:bg-slate-50', selected ? 'bg-brand-50' : 'bg-white')}>
      {body}
    </button>
  ) : (
    <div className="bg-white px-4 py-3">{body}</div>
  );
}
