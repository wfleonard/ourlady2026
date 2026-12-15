import type Stripe from "stripe";
import { pool } from "@/lib/db";
import { stripe } from "@/lib/stripe";
import { HANDLING_DAYS } from "@/lib/site";
import { addBuyer, setContactFields, CARRIERS } from "@/lib/outreach";

// Data for the order manager at /admin/orders. Store orders arrive through the
// Stripe webhook; eBay orders are typed in or imported from eBay's CSV
// (lib/ebayCsv.ts). Both live in `orders`, with one `shipments` row per package.

export const SOURCES = { pm: "PM", ebay: "eBay" } as const;
export const STATUSES = {
  new: "New",
  printing: "At printer",
  shipped: "Shipped",
  delivered: "Delivered",
  canceled: "Canceled",
} as const;
export const FULFILLERS = {
  self: "Us (Tinton Falls)",
  us: "US print partner",
  india: "India partner",
} as const;

export type Source = keyof typeof SOURCES;
export type Status = keyof typeof STATUSES;
export type Fulfiller = keyof typeof FULFILLERS;

export const VIEWS = {
  open: { label: "Needs shipping", statuses: ["new", "printing"] },
  shipped: { label: "In transit", statuses: ["shipped"] },
  delivered: { label: "Delivered", statuses: ["delivered"] },
  canceled: { label: "Canceled", statuses: ["canceled"] },
  all: { label: "All", statuses: Object.keys(STATUSES) },
} as const;
export type View = keyof typeof VIEWS;

export type OrderItem = { sku: string | null; name: string; quantity: number; unit_price_cents: number };
export type Shipment = {
  id: number;
  carrier: string;
  tracking: string;
  shipped_on: string; // YYYY-MM-DD
  /** When an email containing this tracking number went out, if one has. */
  emailed_at: Date | null;
};
export type Address = {
  shipping_name: string | null;
  shipping_line1: string | null;
  shipping_line2: string | null;
  shipping_city: string | null;
  shipping_state: string | null;
  shipping_postal_code: string | null;
  shipping_country: string | null;
};
export type Costs = {
  print_cost_cents: number | null;
  shipping_cost_cents: number | null;
  fee_cents: number | null;
};
export type Order = Address & Costs & {
  id: number;
  source: Source;
  external_id: string | null;
  stripe_payment_intent: string | null;
  customer_email: string | null;
  customer_name: string | null;
  /** What the buyer paid, sales tax included. */
  amount_total_cents: number;
  tax_cents: number;
  payment_status: string;
  status: Status;
  notes: string | null;
  created_at: Date;
  delivered_at: Date | null;
  /** Placed through Stripe test mode. */
  test: boolean;
  items: OrderItem[];
  shipments: Shipment[];
  // Filled in with defaults when the stored value is NULL:
  fulfiller: Fulfiller;
  ship_by: string;
  late: boolean;
};

// ─── Dates and defaults ──────────────────────────────────────

const ET = "America/New_York";
/** A moment as a YYYY-MM-DD calendar day in New Jersey. */
export const isoDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: ET });
export const fmtDay = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
  });

/** Weekdays only; holidays aren't taken into account. */
export function addBusinessDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  while (days > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() % 6 !== 0) days--;
  }
  return d.toISOString().slice(0, 10);
}

const isRolled = (sku: string | null) => !!sku?.endsWith("-rolled");

/** Rolled canvases go out from Tinton Falls; anything framed or stretched ships from the printer. */
const defaultFulfiller = (items: OrderItem[]): Fulfiller =>
  items.length > 0 && items.every((i) => isRolled(i.sku)) ? "self" : "us";

/** CARRIERS key: a 24x36 rolled sold on our own site goes USPS, everything else FedEx. */
export const defaultCarrier = (o: Pick<Order, "source" | "items">): string =>
  o.source === "pm" && o.items.length > 0 && o.items.every((i) => i.sku === "olg-24x36-rolled")
    ? "usps"
    : "fedex";

export const trackingUrl = (s: { carrier: string; tracking: string }) => CARRIERS[s.carrier]?.url(s.tracking);
export const carrierName = (key: string) => CARRIERS[key]?.name ?? key;

/** Leaves out sales tax, which is owed to the state. Null until all three costs are entered, so a half-filled order doesn't look profitable. */
export function profit(o: Costs & { amount_total_cents: number; tax_cents: number }): number | null {
  if (o.print_cost_cents === null || o.shipping_cost_cents === null || o.fee_cents === null) return null;
  return o.amount_total_cents - o.tax_cents - o.print_cost_cents - o.shipping_cost_cents - o.fee_cents;
}

// ─── Reading ─────────────────────────────────────────────────

const IS_TEST = `coalesce(o.stripe_session_id LIKE 'cs_test_%', FALSE)`;

const SELECT_ORDER = `
  SELECT o.id, o.source, o.external_id, o.stripe_payment_intent, o.customer_email, o.customer_name,
         o.amount_total_cents, o.tax_cents, o.payment_status, o.status, o.fulfiller, o.notes,
         o.shipping_name, o.shipping_line1, o.shipping_line2, o.shipping_city, o.shipping_state,
         o.shipping_postal_code, o.shipping_country,
         o.print_cost_cents, o.shipping_cost_cents, o.fee_cents,
         o.created_at, o.delivered_at, to_char(o.ship_by, 'YYYY-MM-DD') AS ship_by,
         ${IS_TEST} AS test,
         coalesce((SELECT jsonb_agg(jsonb_build_object('sku', i.sku, 'name', i.name,
                     'quantity', i.quantity, 'unit_price_cents', i.unit_price_cents) ORDER BY i.id)
                     FROM order_items i WHERE i.order_id = o.id), '[]') AS items
    FROM orders o`;

type OrderRow = Omit<Order, "fulfiller" | "ship_by" | "late" | "shipments"> & {
  fulfiller: Fulfiller | null;
  ship_by: string | null;
};

async function hydrate(rows: OrderRow[]): Promise<Order[]> {
  // Separate from SELECT_ORDER so emailed_at arrives as a Date rather than JSON text.
  const { rows: ships } = await pool.query<Shipment & { order_id: number }>(
    `SELECT s.id, s.order_id, s.carrier, s.tracking, to_char(s.shipped_on, 'YYYY-MM-DD') AS shipped_on,
            (SELECT max(m.sent_at) FROM mail_sends m
              WHERE m.status = 'sent' AND position(s.tracking in m.body) > 0) AS emailed_at
       FROM shipments s WHERE s.order_id = ANY($1) ORDER BY s.id`,
    [rows.map((r) => r.id)]
  );
  const today = isoDay(new Date());
  return rows.map((r) => {
    const ship_by = r.ship_by ?? addBusinessDays(isoDay(r.created_at), HANDLING_DAYS.max);
    return {
      ...r,
      shipments: ships.filter((s) => s.order_id === r.id),
      fulfiller: r.fulfiller ?? defaultFulfiller(r.items),
      ship_by,
      late: (r.status === "new" || r.status === "printing") && ship_by < today,
    };
  });
}

/** Test-mode orders only appear under "All". The open view is soonest ship-by first, the rest newest first. */
export async function listOrders(view: View, q: string, source: string): Promise<Order[]> {
  const { rows } = await pool.query<OrderRow>(
    `${SELECT_ORDER}
      WHERE o.status = ANY($1) AND ($2 OR NOT ${IS_TEST}) AND ($3 = '' OR o.source = $3)
        AND ($4 = '' OR concat_ws(' ', '#' || o.id, o.external_id, o.customer_name, o.customer_email,
                          o.shipping_name, o.shipping_city, o.notes) ILIKE '%' || $4 || '%'
             OR EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id
                           AND s.tracking ILIKE '%' || replace($4, ' ', '') || '%'))
      ORDER BY o.created_at DESC, o.id DESC LIMIT 500`,
    [VIEWS[view].statuses, view === "all", source, q]
  );
  const orders = await hydrate(rows);
  return view === "open" ? orders.sort((a, b) => a.ship_by.localeCompare(b.ship_by) || a.id - b.id) : orders;
}

export async function getOrder(id: number): Promise<Order | null> {
  const { rows } = await pool.query<OrderRow>(`${SELECT_ORDER} WHERE o.id = $1`, [id]);
  return (await hydrate(rows))[0] ?? null;
}

export async function countByStatus(): Promise<Partial<Record<Status, number>>> {
  const { rows } = await pool.query<{ status: Status; n: number }>(
    `SELECT status, count(*)::int AS n FROM orders o WHERE NOT ${IS_TEST} GROUP BY status`
  );
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

export type SalesRow = {
  year: number;
  source: Source;
  orders: number;
  /** Before sales tax. */
  sales: number;
  /** Orders with all three costs entered, and the profit on those alone. */
  costed: number;
  profit: number;
};

export async function salesSummary(): Promise<SalesRow[]> {
  const costed = `print_cost_cents IS NOT NULL AND shipping_cost_cents IS NOT NULL AND fee_cents IS NOT NULL`;
  const { rows } = await pool.query<SalesRow>(
    `SELECT extract(year FROM created_at)::int AS year, source, count(*)::int AS orders,
            sum(amount_total_cents - tax_cents)::int AS sales,
            count(*) FILTER (WHERE ${costed})::int AS costed,
            coalesce(sum(amount_total_cents - tax_cents - print_cost_cents - shipping_cost_cents - fee_cents)
                     FILTER (WHERE ${costed}), 0)::int AS profit
       FROM orders o WHERE status <> 'canceled' AND NOT ${IS_TEST}
      GROUP BY 1, 2 ORDER BY 1 DESC, 2 DESC`
  );
  return rows;
}

export type NjTaxRow = { quarter: string; orders: number; sales: number; tax: number };

/**
 * Store orders shipped to New Jersey by calendar quarter, for the quarterly sales
 * tax return. eBay is left out because it pays the tax on its own orders.
 */
export async function njTaxByQuarter(): Promise<NjTaxRow[]> {
  const { rows } = await pool.query<NjTaxRow>(
    `SELECT to_char(created_at AT TIME ZONE 'UTC' AT TIME ZONE '${ET}', 'YYYY "Q"Q') AS quarter,
            count(*)::int AS orders, sum(amount_total_cents - tax_cents)::int AS sales, sum(tax_cents)::int AS tax
       FROM orders o
      WHERE source = 'pm' AND status <> 'canceled' AND NOT ${IS_TEST}
        AND (upper(shipping_state) IN ('NJ', 'NEW JERSEY') OR tax_cents > 0)
      GROUP BY 1 ORDER BY 1 DESC`
  );
  return rows;
}

// ─── Writing ─────────────────────────────────────────────────

export type NewEbayOrder = Address & {
  external_id: string;
  customer_name: string | null;
  ordered_on: string; // YYYY-MM-DD
  ship_by: string | null;
  amount_total_cents: number;
  fee_cents: number | null;
  notes: string | null;
  items: OrderItem[];
  /** Set when an imported order had already gone out. */
  shipped_on: string | null;
  tracking: { carrier: string; number: string }[];
};

/** Returns the new order's id, or null if that eBay order number is already recorded. */
export async function addEbayOrder(o: NewEbayOrder): Promise<number | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO orders (source, external_id, customer_name, amount_total_cents, payment_status, status,
                           created_at, ship_by, fee_cents, notes,
                           shipping_name, shipping_line1, shipping_line2, shipping_city,
                           shipping_state, shipping_postal_code, shipping_country)
       VALUES ('ebay', $1, $2, $3, 'paid', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (source, external_id) DO NOTHING RETURNING id`,
      [
        o.external_id, o.customer_name, o.amount_total_cents,
        o.shipped_on || o.tracking.length ? "shipped" : "new",
        // eBay gives a day, not a time; mid-day UTC stays on that day in New Jersey.
        new Date(`${o.ordered_on}T16:00:00Z`), o.ship_by, o.fee_cents, o.notes,
        o.shipping_name, o.shipping_line1, o.shipping_line2, o.shipping_city,
        o.shipping_state, o.shipping_postal_code, o.shipping_country,
      ]
    );
    const id = rows[0]?.id ?? null;
    if (id) {
      for (const i of o.items) {
        await client.query(
          `INSERT INTO order_items (order_id, sku, name, quantity, unit_price_cents) VALUES ($1, $2, $3, $4, $5)`,
          [id, i.sku, i.name, i.quantity, i.unit_price_cents]
        );
      }
      for (const t of o.tracking) {
        await client.query(
          `INSERT INTO shipments (order_id, carrier, tracking, shipped_on) VALUES ($1, $2, $3, $4)
           ON CONFLICT DO NOTHING`,
          [id, t.carrier, t.number, o.shipped_on ?? o.ordered_on]
        );
      }
    }
    await client.query("COMMIT");
    return id;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function setStatus(ids: number[], status: Status): Promise<void> {
  await pool.query(
    `UPDATE orders SET status = $2::varchar,
            delivered_at = CASE WHEN $2::varchar = 'delivered' THEN coalesce(delivered_at, NOW()) END
      WHERE id = ANY($1)`,
    [ids, status]
  );
}

export async function updateOrder(
  id: number,
  o: Address & Costs & { fulfiller: Fulfiller; ship_by: string | null; notes: string | null }
): Promise<void> {
  await pool.query(
    `UPDATE orders SET fulfiller = $2, ship_by = $3, notes = $4,
            print_cost_cents = $5, shipping_cost_cents = $6, fee_cents = $7,
            shipping_name = $8, shipping_line1 = $9, shipping_line2 = $10, shipping_city = $11,
            shipping_state = $12, shipping_postal_code = $13, shipping_country = $14
      WHERE id = $1`,
    [
      id, o.fulfiller, o.ship_by, o.notes, o.print_cost_cents, o.shipping_cost_cents, o.fee_cents,
      o.shipping_name, o.shipping_line1, o.shipping_line2, o.shipping_city,
      o.shipping_state, o.shipping_postal_code, o.shipping_country,
    ]
  );
}

/** Only eBay orders can be deleted: they're hand-entered, while a store order is a Stripe record. */
export async function deleteEbayOrder(id: number): Promise<void> {
  await pool.query(`DELETE FROM orders WHERE id = $1 AND source = 'ebay'`, [id]);
}

/** Records a package and moves an order that hadn't shipped to Shipped. Returns the shipment's id. */
export async function addShipment(
  orderId: number, carrier: string, tracking: string, shippedOn: string
): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO shipments (order_id, carrier, tracking, shipped_on) VALUES ($1, $2, $3, $4)
     ON CONFLICT (order_id, tracking) DO UPDATE SET carrier = EXCLUDED.carrier, shipped_on = EXCLUDED.shipped_on
     RETURNING id`,
    [orderId, carrier, tracking, shippedOn]
  );
  await pool.query(`UPDATE orders SET status = 'shipped' WHERE id = $1 AND status IN ('new', 'printing')`, [orderId]);
  return rows[0].id;
}

/** Removing the last package (a mistyped number, say) puts a Shipped order back in Needs shipping. */
export async function removeShipment(orderId: number, shipmentId: number): Promise<void> {
  await pool.query(`DELETE FROM shipments WHERE id = $1 AND order_id = $2`, [shipmentId, orderId]);
  await pool.query(
    `UPDATE orders SET status = 'new' WHERE id = $1 AND status = 'shipped'
        AND NOT EXISTS (SELECT 1 FROM shipments WHERE order_id = $1)`,
    [orderId]
  );
}

/** eBay notifies its own buyers, and test orders stay off the mailer list. */
export const canEmail = (o: Order) => o.source === "pm" && !o.test && !!o.customer_email;

/**
 * Points the buyer's mailer contact at this package and returns the contact page
 * with the shipping email loaded. The contact holds one @carrier/@tracking at a
 * time, so they're set from the order each time rather than trusted to be current.
 */
export async function shippingEmailUrl(order: Order, shipmentId: number): Promise<string | null> {
  const shipment = order.shipments.find((s) => s.id === shipmentId);
  if (!shipment || !canEmail(order)) return null;
  const email = order.customer_email!.trim().toLowerCase();
  const find = () => pool.query<{ id: number }>(`SELECT id FROM mail_contacts WHERE email = $1`, [email]);
  let { rows } = await find();
  if (!rows.length) {
    await addBuyer({
      orderId: order.id,
      email,
      name: order.customer_name ?? order.shipping_name,
      city: order.shipping_city,
      state: order.shipping_state,
      items: order.items.map((i) => `${i.quantity} × ${i.name}`).join(", "),
      amountCents: order.amount_total_cents,
      orderedAt: order.created_at,
    });
    ({ rows } = await find());
  }
  await setContactFields(rows[0].id, { carrier: carrierName(shipment.carrier), tracking: shipment.tracking });
  const { rows: t } = await pool.query<{ id: number }>(`SELECT id FROM mail_templates WHERE slug = 'shipped-1' AND active`);
  return `/admin/mailer/contacts/${rows[0].id}${t[0] ? `?t=${t[0].id}` : ""}`;
}

// ─── Shipping addresses from Stripe ──────────────────────────

/**
 * Where a paid Checkout Session ships to. Stripe moved this from
 * `shipping_details` to `collected_information.shipping_details` in API version
 * 2025-03-31. The webhook read the old place through a type cast, so orders
 * were saved with no address until December 2026. Don't cast around the SDK's types here.
 */
export const shippingOf = (session: Stripe.Checkout.Session) =>
  session.collected_information?.shipping_details ?? null;

// Stripe only returns sessions from the same mode as the key.
const sessionPrefix = () => (process.env.STRIPE_SECRET_KEY?.includes("_live_") ? "cs_live_%" : "cs_test_%");
const MISSING_ADDRESS = `stripe_session_id LIKE $1 AND shipping_line1 IS NULL AND status <> 'canceled'`;

export async function countMissingAddresses(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM orders WHERE ${MISSING_ADDRESS}`, [sessionPrefix()]
  );
  return rows[0].n;
}

/** Re-reads each order with no address from Stripe, and fills in a blank town on the buyer's contact. */
export async function refillAddresses(): Promise<{ filled: number; failed: number[] }> {
  const { rows } = await pool.query<{ id: number; session: string; email: string | null }>(
    `SELECT id, stripe_session_id AS session, customer_email AS email FROM orders WHERE ${MISSING_ADDRESS} ORDER BY id`,
    [sessionPrefix()]
  );
  let filled = 0;
  const failed: number[] = [];
  for (const r of rows) {
    try {
      const ship = shippingOf(await stripe.checkout.sessions.retrieve(r.session));
      if (!ship?.address?.line1) throw new Error("Stripe has no shipping address for this session");
      const a = ship.address;
      await pool.query(
        `UPDATE orders SET shipping_name = $2, shipping_line1 = $3, shipping_line2 = $4, shipping_city = $5,
                shipping_state = $6, shipping_postal_code = $7, shipping_country = $8 WHERE id = $1`,
        [r.id, ship.name, a.line1, a.line2, a.city, a.state, a.postal_code, a.country]
      );
      if (r.email && a.city) {
        await pool.query(
          `UPDATE mail_contacts SET fields = fields || jsonb_strip_nulls(jsonb_build_object('city', $2::text, 'state', $3::text))
            WHERE email = $1 AND coalesce(fields->>'city', '') = '' AND coalesce(fields->>'state', '') = ''`,
          [r.email.trim().toLowerCase(), a.city, a.state]
        );
      }
      filled++;
    } catch (e) {
      failed.push(r.id);
      console.error(`Address refill failed for order ${r.id}:`, e);
    }
  }
  return { filled, failed };
}
