import Link from "next/link";
import { requireAdmin } from "@/lib/adminAuth";
import { formatPrice } from "@/lib/db";
import {
  SOURCES, STATUSES, VIEWS, carrierName, countByStatus, countMissingAddresses, fmtDay, isoDay,
  listOrders, njTaxByQuarter, salesSummary, trackingUrl, type Status, type View,
} from "@/lib/orders";
import { Flash, MailerNav, button, buttonGhost, input } from "../mailer/ui";
import { bulkStatus, refillAddressesAction } from "./actions";

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await requireAdmin();
  const sp = await searchParams;
  const q = (sp.q ?? "").trim();
  const source = sp.source && Object.hasOwn(SOURCES, sp.source) ? sp.source : "";
  // A search looks everywhere unless a tab was picked too.
  const view = (sp.view && Object.hasOwn(VIEWS, sp.view) ? sp.view : q ? "all" : "open") as View;
  const [orders, counts, missing, sales, njTax] = await Promise.all([
    listOrders(view, q, source), countByStatus(), countMissingAddresses(), salesSummary(), njTaxByQuarter(),
  ]);
  const count = (v: View) => VIEWS[v].statuses.reduce((n, s) => n + (counts[s as Status] ?? 0), 0);

  return (
    <>
      <MailerNav active="orders" />
      {sp.err === "nopick" && <Flash tone="err">Tick at least one order and pick a status.</Flash>}
      {sp.moved && sp.to && Object.hasOwn(STATUSES, sp.to) && (
        <Flash tone="ok">{sp.moved} order{sp.moved === "1" ? "" : "s"} marked {STATUSES[sp.to as Status]}.</Flash>
      )}
      {sp.deleted && <Flash tone="ok">Order deleted.</Flash>}
      {sp.filled !== undefined && (
        <Flash tone={sp.failed ? "err" : "ok"}>
          Filled in {sp.filled} address{sp.filled === "1" ? "" : "es"} from Stripe.
          {sp.failed && ` Stripe gave none for #${sp.failed.replaceAll(",", ", #")}; open the order to type it in.`}
        </Flash>
      )}
      {missing > 0 && (
        <form action={refillAddressesAction} className="mb-4 flex flex-wrap items-center gap-3 border border-amber-300 bg-amber-50 rounded p-3 text-sm text-amber-900">
          {missing} store order{missing === 1 ? " has" : "s have"} no shipping address.
          <button className={buttonGhost}>Get {missing === 1 ? "it" : "them"} from Stripe</button>
        </form>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex flex-wrap gap-1 text-sm">
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <Link
              key={v}
              href={`/admin/orders?${new URLSearchParams({ view: v, ...(source && { source }), ...(q && { q }) })}`}
              className={`rounded-full px-3 py-1.5 border ${
                v === view ? "bg-stone-900 !text-white border-stone-900" : "border-stone-300 hover:bg-stone-100"
              }`}
            >
              {VIEWS[v].label}{v !== "all" && ` (${count(v)})`}
            </Link>
          ))}
        </div>
        <Link href="/admin/orders/add" className={button}>+ Add eBay orders</Link>
      </div>

      <form className="flex flex-wrap gap-2 mb-4">
        <input name="q" defaultValue={q} placeholder="Search name, order number, tracking number…" className={`${input} flex-1 min-w-48`} />
        <select name="source" defaultValue={source} className="border border-stone-300 rounded px-2 text-sm">
          <option value="">PM and eBay</option>
          {Object.entries(SOURCES).map(([k, label]) => <option key={k} value={k}>{label} only</option>)}
        </select>
        <button className="border border-stone-300 rounded px-3 text-sm hover:bg-stone-100">Search</button>
      </form>

      {orders.length === 0 ? (
        <p className="text-sm text-stone-500 py-8">
          {q ? "No orders match." : view === "open" ? "Nothing waiting to ship." : "No orders here."}
        </p>
      ) : (
        <form action={bulkStatus} key={orders.map((o) => o.id + o.status).join()}>
          <input type="hidden" name="view" value={view} />
          <div className="overflow-x-auto border border-stone-200 rounded">
            <table className="w-full text-sm">
              <thead className="bg-stone-50 text-left text-xs uppercase text-stone-500">
                <tr>
                  <th className="px-3 py-2"><span className="sr-only">Select</span></th>
                  <th className="px-3 py-2">Order</th>
                  <th className="px-3 py-2">Buyer</th>
                  <th className="px-3 py-2">Items</th>
                  <th className="px-3 py-2">Total</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Ship by / tracking</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => (
                  <tr key={o.id} className={`border-t border-stone-100 align-top ${o.late ? "bg-red-50" : "hover:bg-amber-50/50"}`}>
                    <td className="px-3 py-2">
                      <input type="checkbox" name="id" value={o.id} aria-label={`Select order ${o.id}`} />
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <Link href={`/admin/orders/${o.id}`} className="font-medium underline">
                        {o.external_id ?? `#${o.id}`}
                      </Link>
                      <span className={`ml-2 text-xs rounded px-1.5 py-0.5 ${o.source === "ebay" ? "bg-blue-100 text-blue-900" : "bg-amber-100 text-amber-900"}`}>
                        {SOURCES[o.source]}
                      </span>
                      {o.test && <span className="ml-1 text-xs text-stone-500">test</span>}
                      <span className="block text-xs text-stone-500">{fmtDay(isoDay(o.created_at))}</span>
                    </td>
                    <td className="px-3 py-2">
                      {o.shipping_name ?? o.customer_name ?? o.customer_email}
                      <span className="block text-xs text-stone-500">
                        {[o.shipping_city, o.shipping_state].filter(Boolean).join(", ")}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      {o.items.map((i, n) => <span key={n} className="block">{i.quantity} × {i.sku ?? i.name}</span>)}
                    </td>
                    <td className="px-3 py-2">{formatPrice(o.amount_total_cents)}</td>
                    <td className="px-3 py-2 whitespace-nowrap">{STATUSES[o.status]}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {o.shipments.map((s) => (
                        <a key={s.id} href={trackingUrl(s)} target="_blank" rel="noreferrer" className="block underline">
                          {carrierName(s.carrier)} {s.tracking}
                        </a>
                      ))}
                      {(o.status === "new" || o.status === "printing") && (
                        <span className={o.late ? "text-red-700 font-semibold" : ""}>
                          {fmtDay(o.ship_by)}{o.late && " · late"}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center gap-2 mt-3 text-sm">
            Mark ticked orders
            <select name="status" defaultValue="" aria-label="New status" className="border border-stone-300 rounded px-2 py-1.5">
              <option value="" disabled>pick a status</option>
              {Object.entries(STATUSES).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
            <button className={buttonGhost}>Update</button>
          </div>
        </form>
      )}

      {sales.length > 0 && (
        <section className="mt-12 max-w-2xl">
          <h2 className="font-semibold mb-1">Sales and profit</h2>
          <p className="text-xs text-stone-500 mb-2">
            Before sales tax. Leaves out canceled and test orders. Profit counts only orders with all three costs entered.
          </p>
          <div className="overflow-x-auto border border-stone-200 rounded">
            <table className="w-full text-sm">
              <thead className="bg-stone-50 text-left text-xs uppercase text-stone-500">
                <tr>
                  {["Year", "Source", "Orders", "Sales", "Profit", "Costs entered"].map((h) => <th key={h} className="px-3 py-2">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {sales.map((s) => (
                  <tr key={`${s.year}${s.source}`} className="border-t border-stone-100">
                    <td className="px-3 py-2">{s.year}</td>
                    <td className="px-3 py-2">{SOURCES[s.source]}</td>
                    <td className="px-3 py-2">{s.orders}</td>
                    <td className="px-3 py-2">{formatPrice(s.sales)}</td>
                    <td className="px-3 py-2">{s.costed ? formatPrice(s.profit) : "—"}</td>
                    <td className="px-3 py-2">{s.costed} of {s.orders}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {njTax.length > 0 && (
        <section className="mt-8 max-w-2xl">
          <h2 className="font-semibold mb-1">New Jersey sales tax</h2>
          <p className="text-xs text-stone-500 mb-2">
            PM orders shipped to New Jersey, by order date. eBay pays the tax on its own orders. Canceled orders are
            left out; a partial refund isn’t, so check those in Stripe.
          </p>
          <div className="overflow-x-auto border border-stone-200 rounded">
            <table className="w-full text-sm">
              <thead className="bg-stone-50 text-left text-xs uppercase text-stone-500">
                <tr>{["Quarter", "Orders", "Sales", "Tax collected"].map((h) => <th key={h} className="px-3 py-2">{h}</th>)}</tr>
              </thead>
              <tbody>
                {njTax.map((t) => (
                  <tr key={t.quarter} className="border-t border-stone-100">
                    <td className="px-3 py-2">{t.quarter}</td>
                    <td className="px-3 py-2">{t.orders}</td>
                    <td className="px-3 py-2">{formatPrice(t.sales)}</td>
                    <td className="px-3 py-2">{formatPrice(t.tax)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
