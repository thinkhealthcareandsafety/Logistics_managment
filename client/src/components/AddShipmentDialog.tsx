import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import clsx from 'clsx';
import { useCreateShipment } from '../hooks/useShipments';
import { CreditCostNote } from './TrackingCredits';
import { FormField, Modal } from './Modal';
import { AddressFields, EMPTY_ADDRESS } from './AddressFields';
import { CourierPicker } from './CourierPicker';
import { useCarriers } from '../hooks/useCarriers';
import { LabelScanner } from './LabelScanner';
import type { DeliveryAddress, LabelDraft, LabelField } from '../types/shipment';
import { Spinner } from './ui/Loading';
import { Link } from 'react-router-dom';
import { shipmentsApi, type ExistingAwb } from '../api/shipments';
import { SegmentedControl } from './SegmentedControl';

type Direction = 'outbound' | 'inbound';

const toNumberOrNull = (v: string) => (v.trim() === '' ? null : Number(v));

type FormState = {
  trackingNumber: string;
  productName: string;
  sku: string;
  quantity: string;
  category: string;
  weightKg: string;
  freight: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingDate: string;
  estimatedDelivery: string;
};

/** The form values a scanned label provides - only the ones it actually found. */
function draftToForm(d: LabelDraft): Partial<FormState> {
  const out: Partial<FormState> = {
    trackingNumber: d.trackingNumber,
    productName: d.productDetails.name,
    sku: d.productDetails.sku,
    quantity: d.productDetails.quantity ? String(d.productDetails.quantity) : '',
    weightKg: d.weightKg != null ? String(d.weightKg) : '',
    freight: d.freightAmount != null ? String(d.freightAmount) : '',
    customerName: d.customerInfo.name,
    customerEmail: d.customerInfo.email,
    customerPhone: d.customerInfo.phone,
    shippingDate: d.shippingDate,
    estimatedDelivery: d.estimatedDelivery,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v)) as Partial<FormState>;
}

function countFilled(d: LabelDraft) {
  const a = d.deliveryAddress;
  return Object.keys(draftToForm(d)).length + (d.carrierCode ? 1 : 0) + [a.line, a.city, a.state, a.pincode].filter(Boolean).length;
}

const FORM_TO_LABEL: Partial<Record<keyof FormState, LabelField>> = {
  trackingNumber: 'trackingNumber',
  productName: 'productName',
  quantity: 'quantity',
  weightKg: 'weightKg',
  freight: 'freightAmount',
  customerName: 'customerName',
  customerEmail: 'customerEmail',
  customerPhone: 'customerPhone',
  shippingDate: 'shippingDate',
  estimatedDelivery: 'estimatedDelivery',
};

const DEFAULT_COURIER = 'shreemaruticourier';
/** How long a confidently-read label waits before adding itself. */
const AUTO_ADD_SECONDS = 3;
const LAST_COURIER_KEY = 'th.lastCourier';

/** Most bookings repeat the courier of the last one - start there. */
function readLastCourier(): string {
  try {
    return localStorage.getItem(LAST_COURIER_KEY) || DEFAULT_COURIER;
  } catch {
    return DEFAULT_COURIER;
  }
}

export function AddShipmentDialog({
  onClose,
  initialLabel,
  initialDirection = 'outbound',
}: {
  onClose: () => void;
  initialLabel?: File | null;
  /** inbound: something we bought or imported, coming to us from a supplier. */
  initialDirection?: Direction;
}) {
  const createShipment = useCreateShipment();
  const [direction, setDirection] = useState<Direction>(initialDirection);
  const inbound = direction === 'inbound';

  const [form, setForm] = useState<FormState>({
    trackingNumber: '',
    productName: '',
    sku: '',
    quantity: '1',
    category: '',
    weightKg: '',
    freight: '',
    customerName: '',
    customerEmail: '',
    customerPhone: '',
    shippingDate: '',
    estimatedDelivery: '',
  });
  const [address, setAddress] = useState<DeliveryAddress>(EMPTY_ADDRESS);
  const [carrierCode, setCarrierCode] = useState(readLastCourier);
  // GST e-way bill, filled from the label when printed on it.
  const [ewb, setEwb] = useState({ number: '', generatedAt: '', validUntil: '' });
  // Seconds until a confidently-read label adds itself; null = not counting down.
  const [autoAddIn, setAutoAddIn] = useState<number | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  // The courier name a scanned label printed, when it matched nothing in the catalogue.
  const [printedCourier, setPrintedCourier] = useState('');
  // The few extra details some couriers need besides the AWB (TrackingMore's required fields).
  const [extras, setExtras] = useState({ postalCode: '', trackingKey: '', accountNumber: '' });
  const { byCode } = useCarriers();
  const needs = byCode.get(carrierCode)?.requiredFields ?? [];
  const needsPostcode = needs.includes('tracking_postal_code');
  const needsKey = needs.includes('tracking_key');
  const needsAccount = needs.includes('tracking_account_number');
  // The shipment that already has this AWB - adding is disabled while there is one.
  const [existing, setExisting] = useState<ExistingAwb | null>(null);
  const [checkingAwb, setCheckingAwb] = useState(false);
  useEffect(() => {
    const awb = form.trackingNumber.replace(/\s+/g, '');
    setExisting(null);
    if (awb.length < 4) return;
    setCheckingAwb(true);
    let live = true;
    const t = setTimeout(() => {
      shipmentsApi
        .checkAwb(awb)
        .then((e) => {
          if (!live) return;
          setExisting(e);
          if (e) setAutoAddIn(null); // never auto-add a shipment that's already here
        })
        .catch(() => {})
        .finally(() => live && setCheckingAwb(false));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
      setCheckingAwb(false);
    };
  }, [form.trackingNumber]);
  // Fields the label reader filled but wasn't sure of; cleared as each one is edited.
  const [unsure, setUnsure] = useState<Set<LabelField>>(new Set());

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    // Someone is editing - they're reviewing, so don't add it out from under them.
    setAutoAddIn(null);
    setForm((prev) => ({ ...prev, [key]: value }));
    const field = FORM_TO_LABEL[key];
    if (field && unsure.has(field)) setUnsure((prev) => new Set([...prev].filter((f) => f !== field)));
  }

  function applyDraft(d: LabelDraft) {
    setForm((prev) => ({ ...prev, ...draftToForm(d) }));
    if (d.carrierCode) setCarrierCode(d.carrierCode);
    setPrintedCourier(d.carrierCode ? '' : d.printedCourierName);
    const a = d.deliveryAddress;
    if (a.line || a.city || a.state || a.pincode) {
      setAddress((prev) => ({
        line: a.line || prev.line,
        city: a.city || prev.city,
        state: a.state || prev.state,
        pincode: a.pincode || prev.pincode,
      }));
    }
    setUnsure(new Set(d.uncertainFields));
    if (d.ewayBill?.number) setEwb({ number: d.ewayBill.number, generatedAt: d.ewayBill.generatedAt, validUntil: d.ewayBill.validUntil });
    // Everything needed is on the label and nothing important was a guess: add it by
    // itself after a short countdown (cancel to review first).
    const confident =
      d.trackingNumber && d.carrierCode && !d.existingShipmentId &&
      !d.uncertainFields.includes('trackingNumber') && !d.uncertainFields.includes('courier');
    setAutoAddIn(confident ? AUTO_ADD_SECONDS : null);
  }

  // The auto-add countdown: ticks once a second, submits at zero.
  useEffect(() => {
    if (autoAddIn === null) return;
    if (autoAddIn <= 0) {
      setAutoAddIn(null);
      formRef.current?.requestSubmit();
      return;
    }
    const t = setTimeout(() => setAutoAddIn((n) => (n === null ? null : n - 1)), 1000);
    return () => clearTimeout(t);
  }, [autoAddIn]);

  /** Amber outline on a field the reader flagged. */
  const flag = (field: LabelField) => unsure.has(field) && 'ring-2 ring-amber-400 ring-offset-0 border-amber-400';

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!form.trackingNumber || existing || checkingAwb) return;

    // On failure the hook already shows the reason; keep the dialog open with what was typed.
    const ok = await createShipment.mutateAsync({
      trackingNumber: form.trackingNumber.trim(),
      carrierCode,
      direction,
      productDetails: {
        name: form.productName,
        sku: form.sku,
        quantity: Number(form.quantity) || 1,
        category: form.category,
      },
      customerInfo: {
        name: form.customerName,
        email: form.customerEmail,
        phone: form.customerPhone,
      },
      weightKg: toNumberOrNull(form.weightKg),
      freightAmount: toNumberOrNull(form.freight),
      deliveryAddress: address,
      ...(ewb.number.trim()
        ? { ewayBill: { number: ewb.number.replace(/\s+/g, ''), generatedAt: ewb.generatedAt || null, validUntil: ewb.validUntil || null } }
        : {}),
      ...(needsPostcode || needsKey || needsAccount
        ? {
            trackingExtras: {
              postalCode: needsPostcode ? extras.postalCode.trim() || address.pincode : '',
              trackingKey: needsKey ? extras.trackingKey.trim() : '',
              accountNumber: needsAccount ? extras.accountNumber.trim() : '',
            },
          }
        : {}),
      shippingDate: form.shippingDate || undefined,
      estimatedDelivery: form.estimatedDelivery || undefined,
    }).then(
      () => true,
      () => false
    );
    if (!ok) return;
    try {
      localStorage.setItem(LAST_COURIER_KEY, carrierCode);
    } catch {
      // Storage blocked - the default courier is used next time instead.
    }
    onClose();
  }

  return (
    <Modal
      size="lg"
      title={inbound ? 'Add incoming shipment' : 'Add shipment'}
      description={
        inbound
          ? 'Something we bought or imported, on its way to us. Only the supplier’s AWB and courier are needed.'
          : 'Only the AWB and courier are needed. The courier fills in the route and scans once tracking starts.'
      }
      onClose={onClose}
      footer={
        <>
          <span className="mr-auto min-w-0">
            <CreditCostNote />
          </span>
          <button type="button" onClick={onClose} className="btn-secondary h-9 px-3 py-0 text-[13px]">
            Cancel
          </button>
          <button
            type="submit"
            form="add-shipment-form"
            disabled={createShipment.isPending || Boolean(existing) || checkingAwb}
            aria-busy={createShipment.isPending}
            title={existing ? 'This AWB is already added' : undefined}
            className="btn-primary h-9 px-4 py-0 text-[13px]"
          >
            {createShipment.isPending && <Spinner />}
            {createShipment.isPending ? 'Adding…' : inbound ? 'Add incoming' : 'Add shipment'}
          </button>
        </>
      }
    >
      <form ref={formRef} id="add-shipment-form" onSubmit={handleSubmit} className="space-y-6">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<Direction>
            label="Which way is this shipment going?"
            value={direction}
            onChange={(d) => {
              setAutoAddIn(null);
              setDirection(d);
            }}
            segments={[
              { value: 'outbound', label: 'Sending to a client' },
              { value: 'inbound', label: 'Coming to us (purchase / import)' },
            ]}
          />
        </div>

        <LabelScanner initialFile={initialLabel} onDraft={applyDraft} countFilled={countFilled} />

        {existing && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-red-50 px-4 py-3 ring-1 ring-inset ring-red-200">
            <p className="text-[13px] font-medium text-red-900">
              AWB <span className="font-mono">{existing.trackingNumber}</span> is already added
              {existing.customer ? ` for ${existing.customer}` : ''} with {existing.carrierName}
              {existing.isArchived ? ' (archived)' : ''}. The same shipment can't be added twice.
            </p>
            <Link to={`/shipments/${existing.id}`} onClick={onClose} className="btn-secondary h-8 px-3 py-0 text-[13px]">
              Open it
            </Link>
          </div>
        )}

        {autoAddIn !== null && !existing && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-emerald-50 px-4 py-3 ring-1 ring-inset ring-emerald-200">
            <p className="text-[13px] font-medium text-emerald-900">
              All details read from the label - adding this shipment in {autoAddIn}s…
            </p>
            <div className="flex gap-2">
              <button type="button" onClick={() => setAutoAddIn(null)} className="btn-secondary h-8 px-3 py-0 text-[13px]">
                Let me check first
              </button>
              <button type="button" onClick={() => setAutoAddIn(0)} className="btn-primary h-8 px-3 py-0 text-[13px]">
                Add now
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <FormField label="Tracking number (AWB)" htmlFor="ship-awb">
            <input
              id="ship-awb"
              required
              value={form.trackingNumber}
              onChange={(e) => update('trackingNumber', e.target.value)}
              className={clsx('input font-mono', flag('trackingNumber'))}
              placeholder="e.g. 26043200316922"
            />
          </FormField>
          <FormField label="Courier" htmlFor="ship-courier">
            <div className={clsx('rounded-lg', flag('courier'))}>
              <CourierPicker
                id="ship-courier"
                value={carrierCode}
                onChange={(code) => {
                  setCarrierCode(code);
                  setPrintedCourier('');
                  setUnsure((prev) => new Set([...prev].filter((f) => f !== 'courier')));
                }}
                trackingNumber={form.trackingNumber}
                searchHint={printedCourier || undefined}
              />
            </div>
          </FormField>
        </div>

        {/* Only for the ~5% of couriers that need more than the AWB to track. */}
        {(needsPostcode || needsKey || needsAccount) && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-4">
            <p className="text-[13px] font-semibold text-amber-900">
              {byCode.get(carrierCode)?.name ?? 'This courier'} needs a little more to track this shipment
            </p>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {needsPostcode && (
                <FormField label="Destination postcode" htmlFor="ship-extra-postcode" hint="Any country's format. Defaults to the delivery pincode below.">
                  <input
                    id="ship-extra-postcode"
                    value={extras.postalCode}
                    onChange={(e) => setExtras((x) => ({ ...x, postalCode: e.target.value }))}
                    placeholder={address.pincode || 'e.g. SW1A 1AA'}
                    className="input"
                  />
                </FormField>
              )}
              {needsKey && (
                <FormField label="Tracking key" htmlFor="ship-extra-key" hint="From the courier's booking receipt.">
                  <input
                    id="ship-extra-key"
                    required
                    value={extras.trackingKey}
                    onChange={(e) => setExtras((x) => ({ ...x, trackingKey: e.target.value }))}
                    className="input"
                  />
                </FormField>
              )}
              {needsAccount && (
                <FormField label="Account number" htmlFor="ship-extra-account" hint="Your account number with this courier.">
                  <input
                    id="ship-extra-account"
                    required
                    value={extras.accountNumber}
                    onChange={(e) => setExtras((x) => ({ ...x, accountNumber: e.target.value }))}
                    className="input"
                  />
                </FormField>
              )}
            </div>
          </div>
        )}

        <Section title="Product and charges">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField label="Product name" htmlFor="ship-product" optional>
              <input id="ship-product" value={form.productName} onChange={(e) => update('productName', e.target.value)} className={clsx('input', flag('productName'))} />
            </FormField>
            <FormField label="Product code" htmlFor="ship-sku" optional hint={inbound ? 'Your stock code for it, if you keep one' : 'Links to a stock line to deduct it automatically'}>
              <input
                id="ship-sku"
                value={form.sku}
                onChange={(e) => update('sku', e.target.value)}
                className="input"
                placeholder="e.g. PAD-HS1"
              />
            </FormField>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <FormField label="Quantity" htmlFor="ship-qty">
              <input id="ship-qty" type="number" min={1} value={form.quantity} onChange={(e) => update('quantity', e.target.value)} className={clsx('input', flag('quantity'))} />
            </FormField>
            <FormField label="Category" htmlFor="ship-category" optional>
              <input id="ship-category" value={form.category} onChange={(e) => update('category', e.target.value)} className="input" placeholder="PPE…" />
            </FormField>
            <FormField label="Weight" htmlFor="ship-weight" optional>
              <Affixed suffix="kg">
                <input
                  id="ship-weight"
                  type="number"
                  min={0}
                  step="0.01"
                  inputMode="decimal"
                  value={form.weightKg}
                  onChange={(e) => update('weightKg', e.target.value)}
                  className={clsx('input pr-9', flag('weightKg'))}
                />
              </Affixed>
            </FormField>
            <FormField label="Freight" htmlFor="ship-freight" optional>
              <Affixed prefix="₹">
                <input
                  id="ship-freight"
                  type="number"
                  min={0}
                  step="0.01"
                  inputMode="decimal"
                  value={form.freight}
                  onChange={(e) => update('freight', e.target.value)}
                  className={clsx('input pl-7', flag('freightAmount'))}
                />
              </Affixed>
            </FormField>
          </div>
        </Section>

        <Section title={inbound ? 'Supplier' : 'Customer'} hint={inbound ? 'Who it’s coming from. They won’t be sent any messages.' : undefined}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FormField label="Name" htmlFor="ship-cust-name" optional>
              <input id="ship-cust-name" value={form.customerName} onChange={(e) => update('customerName', e.target.value)} className={clsx('input', flag('customerName'))} />
            </FormField>
            <FormField label="Email" htmlFor="ship-cust-email" optional>
              <input
                id="ship-cust-email"
                type="email"
                value={form.customerEmail}
                onChange={(e) => update('customerEmail', e.target.value)}
                className={clsx('input', flag('customerEmail'))}
              />
            </FormField>
            <FormField label="Phone" htmlFor="ship-cust-phone" optional>
              <input id="ship-cust-phone" type="tel" value={form.customerPhone} onChange={(e) => update('customerPhone', e.target.value)} className={clsx('input', flag('customerPhone'))} />
            </FormField>
          </div>
        </Section>

        <Section
          title={inbound ? 'Coming to' : 'Delivery address'}
          hint={
            unsure.has('address') || unsure.has('pincode')
              ? unsure.has('address') && unsure.has('pincode')
                ? 'The address and pincode were hard to read on the label - check them.'
                : `The ${unsure.has('pincode') ? 'pincode' : 'address'} was hard to read on the label - check it.`
              : inbound
                ? 'Which office or warehouse it’s coming to. Leave empty for the courier’s destination city.'
                : 'If you leave this empty, the courier’s destination city is shown instead.'
          }
          warn={unsure.has('address') || unsure.has('pincode')}
        >
          <AddressFields
            value={address}
            onChange={(next) => {
              // The pincode lookup also calls this (city/state only) - that isn't the person checking.
              const touched = new Set<LabelField>();
              if (next.line !== address.line) touched.add('address');
              if (next.pincode !== address.pincode) touched.add('pincode');
              setAddress(next);
              if (touched.size) setUnsure((prev) => new Set([...prev].filter((f) => !touched.has(f))));
            }}
            idPrefix="ship-addr"
          />
        </Section>

        <Section title="E-way bill" hint="Filled from the label when an e-way bill is printed on it.">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <FormField label="E-way bill no." htmlFor="ship-ewb" optional>
              <input
                id="ship-ewb"
                inputMode="numeric"
                maxLength={14}
                value={ewb.number}
                onChange={(e) => {
                  setAutoAddIn(null);
                  setEwb((x) => ({ ...x, number: e.target.value }));
                }}
                placeholder="12 digits"
                className="input font-mono"
              />
            </FormField>
            <FormField label="Generated on" htmlFor="ship-ewb-date" optional>
              <input id="ship-ewb-date" type="date" value={ewb.generatedAt} onChange={(e) => setEwb((x) => ({ ...x, generatedAt: e.target.value }))} className="input" />
            </FormField>
            <FormField label="Valid until" htmlFor="ship-ewb-valid" optional>
              <input id="ship-ewb-valid" type="date" value={ewb.validUntil} onChange={(e) => setEwb((x) => ({ ...x, validUntil: e.target.value }))} className="input" />
            </FormField>
          </div>
        </Section>

        <Section title="Dates">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField label="Shipping date" htmlFor="ship-date" optional hint="Filled from the courier’s pickup scan if empty">
              <input id="ship-date" type="date" value={form.shippingDate} onChange={(e) => update('shippingDate', e.target.value)} className={clsx('input', flag('shippingDate'))} />
            </FormField>
            <FormField label="Promised delivery" htmlFor="ship-eta" optional>
              <input id="ship-eta" type="date" value={form.estimatedDelivery} onChange={(e) => update('estimatedDelivery', e.target.value)} className={clsx('input', flag('estimatedDelivery'))} />
            </FormField>
          </div>
        </Section>
      </form>
    </Modal>
  );
}

function Section({ title, hint, warn, children }: { title: string; hint?: string; warn?: boolean; children: ReactNode }) {
  return (
    <fieldset className="space-y-3 border-t border-slate-100 pt-5">
      <legend className="sr-only">{title}</legend>
      <div>
        <p className="text-[13px] font-semibold text-slate-900">{title}</p>
        {hint && <p className={clsx('mt-0.5 text-[12px]', warn ? 'font-medium text-amber-700' : 'text-slate-500')}>{hint}</p>}
      </div>
      {children}
    </fieldset>
  );
}

/** Puts a unit inside the input: "₹ [   ]" or "[   ] kg". */
export function Affixed({ prefix, suffix, children }: { prefix?: string; suffix?: string; children: ReactNode }) {
  return (
    <div className="relative">
      {prefix && (
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[13px] text-slate-400">{prefix}</span>
      )}
      {children}
      {suffix && (
        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-slate-400">{suffix}</span>
      )}
    </div>
  );
}
