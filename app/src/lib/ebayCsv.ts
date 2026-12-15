import { parseCsv } from "@/lib/csv";
import { EBAY_LISTINGS } from "@/lib/site";
import type { NewEbayOrder, OrderItem } from "@/lib/orders";

// Reads the orders report from eBay Seller Hub (Orders → Download report).
// An order with several items has one row per item, sometimes under a summary
// row with no item, and the buyer columns may be filled on only one of them, so
// rows are grouped by order number and each value is the first non-blank one.

export const EBAY_ORDER_NUMBER = /^\d{2}-\d{5}-\d{5}$/;

/** "$1,234.50" → 123450. Null if blank; NaN if it isn't an amount. */
export function parseCents(s: string): number | null {
  const clean = s.replace(/[$,\s]|^US/g, "");
  if (!clean) return null;
  return /^\d+(\.\d{1,2})?$/.test(clean) ? Math.round(Number(clean) * 100) : NaN;
}

/** "Dec-10-26", "12/10/2026" or "2026-12-10" → "2026-12-10". Null if it's none of these. */
export function parseDay(s: string): string | null {
  const months = "janfebmaraprmayjunjulaugsepoctnovdec";
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return iso[0];
  let y: string, m: number, d: string;
  const named = s.match(/^([A-Za-z]{3})[a-z]*[-\s](\d{1,2}),?[-\s](\d{2,4})/);
  const slashed = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (named) {
    m = months.indexOf(named[1].toLowerCase()) / 3 + 1;
    [, , d, y] = named;
  } else if (slashed) {
    m = Number(slashed[1]);
    [, , d, y] = slashed;
  } else return null;
  if (!Number.isInteger(m) || m < 1 || m > 12 || Number(d) < 1 || Number(d) > 31) return null;
  return `${y.length === 2 ? `20${y}` : y}-${String(m).padStart(2, "0")}-${d.padStart(2, "0")}`;
}

/** Our SKU for an eBay item number, from the listing links in site.ts. */
const SKU_BY_ITEM = new Map(Object.entries(EBAY_LISTINGS).map(([sku, url]) => [url!.split("/").pop()!, sku]));

/** USPS numbers are 20+ digits starting with 9, or end in "US"; FedEx's are shorter. */
const carrierOf = (n: string) => (/^(9\d{19,}|[A-Z]{2}\d{9}US)$/i.test(n) ? "usps" : "fedex");

export type EbayParse = { orders: NewEbayOrder[]; problems: string[] };

/** `skus` are the SKUs in the catalog; an item that matches none is kept by its eBay title. */
export function parseEbayCsv(text: string, skus: Set<string>): EbayParse | null {
  const { headers, rows } = parseCsv(text);
  if (!headers.includes("ordernumber") || !headers.includes("soldfor")) return null;

  const groups = new Map<string, Record<string, string>[]>();
  for (const r of rows) {
    if (!EBAY_ORDER_NUMBER.test(r.ordernumber)) continue; // blank and "record(s) downloaded" rows
    groups.set(r.ordernumber, [...(groups.get(r.ordernumber) ?? []), r]);
  }

  const orders: NewEbayOrder[] = [];
  const problems: string[] = [];
  for (const [external_id, group] of groups) {
    const first = (...keys: string[]) => {
      for (const k of keys) for (const r of group) if (r[k]) return r[k];
      return null;
    };
    const ordered_on = parseDay(first("saledate", "paidondate") ?? "");
    const itemRows = group.filter((r) => r.itemnumber || r.itemtitle);

    // What we're paid: items plus shipping, leaving out the sales tax eBay keeps.
    const shipping = parseCents(first("shippingandhandling") ?? "") ?? 0;
    let total = shipping;
    const items: OrderItem[] = itemRows.map((r) => {
      const quantity = Number(r.quantity) || 1;
      const unit = parseCents(r.soldfor) ?? NaN;
      total += unit * quantity;
      const label = (r.customlabel ?? "").toLowerCase();
      const sku = SKU_BY_ITEM.get(r.itemnumber) ?? label;
      return {
        sku: skus.has(sku) ? sku : null,
        name: [r.itemtitle || "eBay item", r.variationdetails].filter(Boolean).join(" "),
        quantity,
        unit_price_cents: unit,
      };
    });
    if (!ordered_on || !items.length || !Number.isFinite(total)) {
      problems.push(external_id);
      continue;
    }

    const numbers = new Set(
      group.flatMap((r) => (r.trackingnumber ?? "").split(/[,;]/)).map((n) => n.replace(/\s+/g, "")).filter(Boolean)
    );
    const buyer = first("buyernote");
    orders.push({
      external_id,
      ordered_on,
      ship_by: parseDay(first("shipbydate") ?? ""),
      shipped_on: parseDay(first("shippedondate") ?? ""),
      customer_name: first("buyername", "shiptoname"),
      amount_total_cents: total,
      fee_cents: null,
      notes: [first("buyerusername") && `eBay user: ${first("buyerusername")}`, buyer && `Buyer note: ${buyer}`]
        .filter(Boolean).join("\n") || null,
      shipping_name: first("shiptoname", "buyername"),
      shipping_line1: first("shiptoaddress1", "buyeraddress1"),
      shipping_line2: first("shiptoaddress2", "buyeraddress2"),
      shipping_city: first("shiptocity", "buyercity"),
      shipping_state: first("shiptostate", "buyerstate"),
      shipping_postal_code: first("shiptozip", "buyerzip"),
      shipping_country: first("shiptocountry", "buyercountry"),
      items,
      tracking: [...numbers].map((number) => ({ carrier: carrierOf(number), number })),
    });
  }
  return { orders, problems };
}
