import Link from "next/link";
import { requireAdmin } from "@/lib/adminAuth";
import { listProducts } from "@/lib/db";
import { isoDay } from "@/lib/orders";
import { HANDLING_DAYS } from "@/lib/site";
import { Flash, MailerNav, button, input } from "../../mailer/ui";
import { importEbayCsv } from "../actions";
import { AddressFields } from "../AddressFields";
import { AddForm } from "./AddForm";

const ERRORS: Record<string, string> = {
  nofile: "Choose a CSV file first.",
  notebay: "That doesn’t look like eBay’s orders report: it needs “Order Number” and “Sold For” columns.",
};

export default async function AddOrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  await requireAdmin();
  const sp = await searchParams;
  const products = await listProducts();

  const itemRow = (n: number) => (
    <div key={n} className="grid grid-cols-[1fr_60px_90px] gap-2">
      <select name={`sku${n}`} defaultValue="" aria-label={`Item ${n} canvas`} className={input}>
        <option value="">{n === 1 ? "Pick a canvas" : "Another canvas (optional)"}</option>
        {products.map((p) => <option key={p.sku} value={p.sku}>{p.size} {p.variant.replace(/-/g, " ")}</option>)}
      </select>
      <input name={`qty${n}`} type="number" min={1} defaultValue={1} aria-label={`Item ${n} quantity`} className={input} />
      <input name={`price${n}`} inputMode="decimal" placeholder="$ each" aria-label={`Item ${n} price each`} className={input} />
    </div>
  );

  return (
    <>
      <MailerNav active="orders" />
      <Link href="/admin/orders" className="text-sm text-stone-500 hover:underline">← All orders</Link>
      {sp.err && ERRORS[sp.err] && <Flash tone="err">{ERRORS[sp.err]}</Flash>}
      {sp.added !== undefined && (
        <Flash tone="ok">
          Imported {sp.added} new order{sp.added === "1" ? "" : "s"}
          {sp.existing !== "0" && `; ${sp.existing} already recorded, left as they were`}.
        </Flash>
      )}
      {sp.problems && <Flash tone="err">Couldn’t read these, so add them by hand: {sp.problems}</Flash>}

      <div className="grid md:grid-cols-2 gap-10 mt-4">
        <section>
          <h1 className="font-semibold mb-3">Add one eBay order</h1>
          <AddForm>
            <div className="grid grid-cols-2 gap-3">
              <label className="col-span-2 text-xs text-stone-500">
                eBay order number
                <input name="external_id" required placeholder="12-34567-89012" autoComplete="off" className={input} />
              </label>
              <label className="text-xs text-stone-500">
                Ordered on
                <input name="ordered_on" type="date" required defaultValue={isoDay(new Date())} className={input} />
              </label>
              <label className="text-xs text-stone-500">
                Ship by (blank = {HANDLING_DAYS.max} business days)
                <input name="ship_by" type="date" className={input} />
              </label>
            </div>
            <div className="space-y-2">
              <p className="text-xs text-stone-500">Canvas, quantity, price each (before sales tax)</p>
              {[1, 2, 3].map(itemRow)}
            </div>
            <AddressFields />
            <label className="block text-xs text-stone-500">
              eBay fees $ (can be added later)
              <input name="fee" inputMode="decimal" className={input} />
            </label>
            <label className="block text-xs text-stone-500">
              Notes (private)
              <textarea name="notes" rows={2} className={input} />
            </label>
          </AddForm>
        </section>

        <section>
          <h2 className="font-semibold mb-3">Or import from eBay</h2>
          <ol className="text-sm text-stone-600 list-decimal pl-5 space-y-1 mb-4">
            <li>In eBay Seller Hub, open Orders and download the orders report as a CSV.</li>
            <li>Upload it here. Orders that already have a tracking number come in as Shipped.</li>
            <li>Importing again is safe: an order already recorded is skipped, so your changes stay.</li>
          </ol>
          <form action={importEbayCsv} className="space-y-3">
            <input type="file" name="file" accept=".csv,text/csv" aria-label="eBay orders CSV" className="text-sm" />
            <button className={button}>Import</button>
          </form>
        </section>
      </div>
    </>
  );
}
