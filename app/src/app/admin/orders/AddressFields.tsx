import type { Address } from "@/lib/orders";
import { input } from "../mailer/ui";

/** The ship-to inputs shared by the order page and the add form. */
export function AddressFields({ address }: { address?: Address }) {
  const field = (name: keyof Address, label: string, className = "", fallback = "") => (
    <label className={`text-xs text-stone-500 ${className}`}>
      {label}
      <input name={name} defaultValue={address ? address[name] ?? "" : fallback} autoComplete="off" className={input} />
    </label>
  );
  return (
    <div className="grid grid-cols-6 gap-3">
      {field("shipping_name", "Name", "col-span-6")}
      {field("shipping_line1", "Address", "col-span-6")}
      {field("shipping_line2", "Apt, suite, etc.", "col-span-6")}
      {field("shipping_city", "Town", "col-span-6 sm:col-span-3")}
      {field("shipping_state", "State", "col-span-2 sm:col-span-1")}
      {field("shipping_postal_code", "ZIP", "col-span-4 sm:col-span-2")}
      {field("shipping_country", "Country", "col-span-6", "US")}
    </div>
  );
}
