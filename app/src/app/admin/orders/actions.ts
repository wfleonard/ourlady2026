"use server";

import { redirect } from "next/navigation";
import { requireAdmin } from "@/lib/adminAuth";
import { listProducts } from "@/lib/db";
import { EBAY_ORDER_NUMBER, parseCents, parseDay, parseEbayCsv } from "@/lib/ebayCsv";
import { CARRIERS } from "@/lib/outreach";
import {
  FULFILLERS, STATUSES, VIEWS, addEbayOrder, addShipment, canEmail, deleteEbayOrder, getOrder, isoDay,
  refillAddresses, removeShipment, setStatus, shippingEmailUrl, updateOrder,
  type Address, type Fulfiller, type OrderItem, type Status,
} from "@/lib/orders";

const str = (fd: FormData, key: string) => String(fd.get(key) ?? "").trim();
const orNull = (fd: FormData, key: string) => str(fd, key) || null;

const addressFrom = (fd: FormData): Address => ({
  shipping_name: orNull(fd, "shipping_name"),
  shipping_line1: orNull(fd, "shipping_line1"),
  shipping_line2: orNull(fd, "shipping_line2"),
  shipping_city: orNull(fd, "shipping_city"),
  shipping_state: orNull(fd, "shipping_state"),
  shipping_postal_code: orNull(fd, "shipping_postal_code"),
  shipping_country: orNull(fd, "shipping_country"),
});

function statusFrom(fd: FormData): Status | null {
  const s = str(fd, "status");
  return Object.hasOwn(STATUSES, s) ? (s as Status) : null;
}

/** Sets one status on every ticked order in the list. */
export async function bulkStatus(fd: FormData) {
  await requireAdmin();
  const view = Object.hasOwn(VIEWS, str(fd, "view")) ? str(fd, "view") : "open";
  const ids = fd.getAll("id").map(Number).filter(Number.isInteger);
  const status = statusFrom(fd);
  if (!ids.length || !status) redirect(`/admin/orders?view=${view}&err=nopick`);
  await setStatus(ids, status);
  redirect(`/admin/orders?view=${view}&moved=${ids.length}&to=${status}`);
}

export async function changeStatus(fd: FormData) {
  await requireAdmin();
  const id = Number(str(fd, "id"));
  const status = statusFrom(fd);
  if (status) await setStatus([id], status);
  redirect(`/admin/orders/${id}?saved=1`);
}

export async function saveOrder(fd: FormData) {
  await requireAdmin();
  const id = Number(str(fd, "id"));
  const costs = {
    print_cost_cents: parseCents(str(fd, "print_cost")),
    shipping_cost_cents: parseCents(str(fd, "shipping_cost")),
    fee_cents: parseCents(str(fd, "fee")),
  };
  if (Object.values(costs).some(Number.isNaN)) redirect(`/admin/orders/${id}?err=money`);
  const fulfiller = str(fd, "fulfiller");
  if (!Object.hasOwn(FULFILLERS, fulfiller)) redirect(`/admin/orders/${id}`);
  await updateOrder(id, {
    ...addressFrom(fd),
    ...costs,
    fulfiller: fulfiller as Fulfiller,
    ship_by: parseDay(str(fd, "ship_by")),
    notes: orNull(fd, "notes"),
  });
  redirect(`/admin/orders/${id}?saved=1`);
}

/** Saves a package's tracking number. "Save and write email" goes on to the filled-in shipping email. */
export async function saveTracking(fd: FormData) {
  await requireAdmin();
  const id = Number(str(fd, "id"));
  const carrier = str(fd, "carrier");
  // Often copied with spaces, which would break the tracking link.
  const tracking = str(fd, "tracking").replace(/\s+/g, "");
  if (!tracking || !Object.hasOwn(CARRIERS, carrier)) redirect(`/admin/orders/${id}?err=tracking`);
  const shipmentId = await addShipment(id, carrier, tracking, parseDay(str(fd, "shipped_on")) ?? isoDay(new Date()));
  if (str(fd, "then") === "email") {
    const order = await getOrder(id);
    const url = order && (await shippingEmailUrl(order, shipmentId));
    if (url) redirect(url);
  }
  redirect(`/admin/orders/${id}?shipped=1`);
}

export async function emailTracking(fd: FormData) {
  await requireAdmin();
  const id = Number(str(fd, "id"));
  const order = await getOrder(id);
  const url = order && canEmail(order) ? await shippingEmailUrl(order, Number(str(fd, "shipmentId"))) : null;
  redirect(url ?? `/admin/orders/${id}`);
}

export async function deleteTracking(fd: FormData) {
  await requireAdmin();
  const id = Number(str(fd, "id"));
  await removeShipment(id, Number(str(fd, "shipmentId")));
  redirect(`/admin/orders/${id}?saved=1`);
}

export async function removeOrder(fd: FormData) {
  await requireAdmin();
  await deleteEbayOrder(Number(str(fd, "id")));
  redirect("/admin/orders?deleted=1");
}

export async function refillAddressesAction() {
  await requireAdmin();
  const { filled, failed } = await refillAddresses();
  redirect(`/admin/orders?filled=${filled}&failed=${failed.join(",")}`);
}

export type AddState = { error: string } | null;

/** Returns the error rather than redirecting, so a typo doesn't wipe the form. */
export async function addEbayOrderAction(_: AddState, fd: FormData): Promise<AddState> {
  await requireAdmin();
  const external_id = str(fd, "external_id");
  if (!EBAY_ORDER_NUMBER.test(external_id)) {
    return { error: "The eBay order number should look like 12-34567-89012." };
  }
  const ordered_on = parseDay(str(fd, "ordered_on"));
  if (!ordered_on) return { error: "Enter the order date." };

  const products = new Map((await listProducts()).map((p) => [p.sku, p]));
  const items: OrderItem[] = [];
  for (const n of [1, 2, 3]) {
    const product = products.get(str(fd, `sku${n}`));
    if (!product) continue;
    const quantity = Number(str(fd, `qty${n}`) || 1);
    const price = parseCents(str(fd, `price${n}`));
    if (!Number.isInteger(quantity) || quantity < 1) return { error: `Item ${n}: quantity must be a whole number.` };
    if (price === null || Number.isNaN(price)) return { error: `Item ${n}: enter the price it sold for, like 114.00.` };
    items.push({ sku: product.sku, name: product.name, quantity, unit_price_cents: price });
  }
  if (!items.length) return { error: "Pick at least one canvas." };
  const fee_cents = parseCents(str(fd, "fee"));
  if (Number.isNaN(fee_cents)) return { error: "The eBay fee should be an amount, like 15.20." };

  const address = addressFrom(fd);
  const id = await addEbayOrder({
    ...address,
    external_id,
    ordered_on,
    ship_by: parseDay(str(fd, "ship_by")),
    customer_name: address.shipping_name,
    amount_total_cents: items.reduce((sum, i) => sum + i.quantity * i.unit_price_cents, 0),
    fee_cents,
    notes: orNull(fd, "notes"),
    items,
    shipped_on: null,
    tracking: [],
  });
  if (!id) return { error: `eBay order ${external_id} is already recorded.` };
  redirect(`/admin/orders/${id}?added=1`);
}

/** Imports eBay's orders report. Orders already recorded are left exactly as they are. */
export async function importEbayCsv(fd: FormData) {
  await requireAdmin();
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) redirect("/admin/orders/add?err=nofile");
  const parsed = parseEbayCsv(await file.text(), new Set((await listProducts()).map((p) => p.sku)));
  if (!parsed) redirect("/admin/orders/add?err=notebay");
  let added = 0;
  for (const o of parsed.orders) if (await addEbayOrder(o)) added++;
  const q = new URLSearchParams({ added: String(added), existing: String(parsed.orders.length - added) });
  if (parsed.problems.length) q.set("problems", parsed.problems.slice(0, 20).join(", "));
  redirect(`/admin/orders/add?${q}`);
}
