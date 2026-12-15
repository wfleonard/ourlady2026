import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/adminAuth";
import { formatPrice } from "@/lib/db";
import { CARRIERS } from "@/lib/outreach";
import {
  FULFILLERS, SOURCES, STATUSES, canEmail, carrierName, defaultCarrier, fmtDay, getOrder, isoDay,
  profit, trackingUrl,
} from "@/lib/orders";
import { Flash, MailerNav, button, buttonGhost, fmtDate, input } from "../../mailer/ui";
import { changeStatus, deleteTracking, emailTracking, removeOrder, saveOrder, saveTracking } from "../actions";
import { AddressFields } from "../AddressFields";

const ERRORS: Record<string, string> = {
  money: "Costs should be amounts like 42.50. Nothing was saved.",
  tracking: "Enter a tracking number and pick the carrier.",
};

const dollars = (cents: number | null) => (cents === null ? "" : (cents / 100).toFixed(2));

export default async function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await requireAdmin();
  const id = Number((await params).id);
  const sp = await searchParams;
  const order = Number.isInteger(id) ? await getOrder(id) : null;
  if (!order) notFound();
  const net = profit(order);
  const emailable = canEmail(order);

  return (
    <>
      <MailerNav active="orders" />
      <Link href="/admin/orders" className="text-sm text-stone-500 hover:underline">← All orders</Link>

      <div className="mt-2 mb-6">
        <h1 className="text-2xl font-semibold">
          {SOURCES[order.source]} order {order.external_id ?? `#${order.id}`}
          {order.test && <span className="ml-2 text-sm text-stone-500">test mode</span>}
        </h1>
        <p className="text-sm text-stone-600">
          {[order.customer_name, order.customer_email, fmtDay(isoDay(order.created_at))].filter(Boolean).join(" · ")}
        </p>
        <p className="text-sm">
          {STATUSES[order.status]}
          {order.delivered_at && ` ${fmtDate(order.delivered_at)}`}
          {(order.status === "new" || order.status === "printing") && (
            <span className={order.late ? "text-red-700 font-semibold" : "text-stone-500"}>
              {" · "}ship by {fmtDay(order.ship_by)}{order.late && " (late)"}
            </span>
          )}
          {order.payment_status !== "paid" && <span className="text-red-700"> · payment {order.payment_status}</span>}
        </p>
      </div>

      {sp.added && <Flash tone="ok">Order added.</Flash>}
      {sp.saved && <Flash tone="ok">Saved.</Flash>}
      {sp.shipped && (
        <Flash tone="ok">
          Tracking saved.{order.source === "ebay" && " Remember to enter it on eBay too, so the buyer is notified."}
        </Flash>
      )}
      {sp.err && ERRORS[sp.err] && <Flash tone="err">{ERRORS[sp.err]}</Flash>}

      <div className="grid lg:grid-cols-[1fr_380px] gap-8">
        <section className="space-y-8">
          <div>
            <h2 className="font-semibold mb-2">Items</h2>
            <ul className="text-sm space-y-1">
              {order.items.map((i, n) => (
                <li key={n}>
                  {i.quantity} × {i.name} @ {formatPrice(i.unit_price_cents)}
                  {i.sku && <span className="text-stone-500"> · {i.sku}</span>}
                </li>
              ))}
            </ul>
            {order.tax_cents > 0 && <p className="text-sm mt-2">Sales tax {formatPrice(order.tax_cents)}</p>}
            <p className="text-sm font-medium mt-2">Total {formatPrice(order.amount_total_cents)}</p>
            {order.stripe_payment_intent && (
              <a
                href={`https://dashboard.stripe.com/${order.test ? "test/" : ""}payments/${order.stripe_payment_intent}`}
                target="_blank" rel="noreferrer" className="text-sm underline"
              >
                View in Stripe
              </a>
            )}
          </div>

          <div>
            <h2 className="font-semibold mb-2">Tracking</h2>
            <ul className="space-y-2 mb-4">
              {order.shipments.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center gap-3 text-sm border-b border-stone-100 pb-2">
                  <a href={trackingUrl(s)} target="_blank" rel="noreferrer" className="underline">
                    {carrierName(s.carrier)} {s.tracking}
                  </a>
                  <span className="text-stone-500">shipped {fmtDay(s.shipped_on)}</span>
                  {s.emailed_at && <span className="text-green-800">✓ emailed {fmtDate(s.emailed_at)}</span>}
                  {emailable && (
                    <form action={emailTracking}>
                      <input type="hidden" name="id" value={order.id} />
                      <input type="hidden" name="shipmentId" value={s.id} />
                      <button className="underline">{s.emailed_at ? "Email again" : "Write email"}</button>
                    </form>
                  )}
                  <form action={deleteTracking}>
                    <input type="hidden" name="id" value={order.id} />
                    <input type="hidden" name="shipmentId" value={s.id} />
                    <button className="text-red-700 underline" aria-label={`Remove tracking ${s.tracking}`}>Remove</button>
                  </form>
                </li>
              ))}
            </ul>
            <form action={saveTracking} key={order.shipments.length} className="border border-stone-200 rounded p-4 grid sm:grid-cols-3 gap-3">
              <input type="hidden" name="id" value={order.id} />
              <label className="text-xs text-stone-500">
                Carrier
                <select name="carrier" defaultValue={defaultCarrier(order)} className={input}>
                  {Object.entries(CARRIERS).map(([k, c]) => <option key={k} value={k}>{c.name}</option>)}
                </select>
              </label>
              <label className="text-xs text-stone-500">
                Tracking number
                <input name="tracking" required autoComplete="off" className={input} />
              </label>
              <label className="text-xs text-stone-500">
                Shipped on
                <input name="shipped_on" type="date" defaultValue={isoDay(new Date())} className={input} />
              </label>
              <div className="sm:col-span-3 flex flex-wrap gap-2">
                {emailable && <button name="then" value="email" className={button}>Save and write email</button>}
                <button className={emailable ? buttonGhost : button}>
                  {order.shipments.length ? "Add another package" : emailable ? "Save only" : "Save tracking"}
                </button>
              </div>
            </form>
          </div>

          <div>
            <h2 className="font-semibold mb-2">Status</h2>
            <form action={changeStatus} key={order.status} className="flex gap-2">
              <input type="hidden" name="id" value={order.id} />
              <select name="status" defaultValue={order.status} aria-label="Status" className={`${input} max-w-48`}>
                {Object.entries(STATUSES).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
              </select>
              <button className={buttonGhost}>Update status</button>
            </form>
          </div>

          {order.source === "ebay" && (
            <details>
              <summary className="text-xs text-stone-400 cursor-pointer">Delete order</summary>
              <form action={removeOrder} className="mt-2">
                <input type="hidden" name="id" value={order.id} />
                <p className="text-xs text-stone-500 mb-2">
                  For one entered by mistake. Its tracking and costs go too. If the buyer canceled, set the status instead.
                </p>
                <button className="text-sm text-red-700 border border-red-300 rounded px-3 py-1.5">Delete permanently</button>
              </form>
            </details>
          )}
        </section>

        <aside>
          <form action={saveOrder} key={JSON.stringify(order)} className="space-y-3">
            <input type="hidden" name="id" value={order.id} />
            <h2 className="font-semibold">Ship to</h2>
            <AddressFields address={order} />

            <h2 className="font-semibold pt-3">Fulfillment</h2>
            <div className="grid grid-cols-2 gap-3">
              <label className="text-xs text-stone-500">
                Shipped by
                <select name="fulfiller" defaultValue={order.fulfiller} className={input}>
                  {Object.entries(FULFILLERS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                </select>
              </label>
              <label className="text-xs text-stone-500">
                Ship-by date
                <input name="ship_by" type="date" defaultValue={order.ship_by} className={input} />
              </label>
            </div>

            <h2 className="font-semibold pt-3">Costs</h2>
            <div className="grid grid-cols-3 gap-3">
              {([
                ["print_cost", "Printing", order.print_cost_cents],
                ["shipping_cost", "Shipping", order.shipping_cost_cents],
                ["fee", order.source === "ebay" ? "eBay fees" : "Stripe fees", order.fee_cents],
              ] as const).map(([name, label, value]) => (
                <label key={name} className="text-xs text-stone-500">
                  {label} $
                  <input name={name} inputMode="decimal" defaultValue={dollars(value)} className={input} />
                </label>
              ))}
            </div>
            <p className="text-sm">
              {net === null
                ? <span className="text-stone-500">Enter all three to see profit (0 if there’s none).</span>
                : <>Profit <strong>{formatPrice(net)}</strong></>}
            </p>

            <label className="block text-xs text-stone-500">
              Notes (private)
              <textarea name="notes" rows={3} defaultValue={order.notes ?? ""} className={input} />
            </label>
            <button className={button}>Save details</button>
          </form>
        </aside>
      </div>
    </>
  );
}
