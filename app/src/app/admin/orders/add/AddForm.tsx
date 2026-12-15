"use client";

import { useActionState } from "react";
import { addEbayOrderAction, type AddState } from "../actions";

/**
 * Submits without clearing the inputs: React resets a form after its action
 * runs, which would throw away everything typed when there's one mistake.
 */
export function AddForm({ children }: { children: React.ReactNode }) {
  const [state, action, pending] = useActionState<AddState, FormData>(addEbayOrderAction, null);
  return (
    <form
      action={action}
      onReset={(e) => e.preventDefault()}
      className="space-y-5"
    >
      {children}
      {state && <p role="alert" className="text-sm text-red-700">{state.error}</p>}
      <button disabled={pending} className="bg-stone-900 !text-white rounded px-4 py-2 text-sm hover:bg-stone-700 disabled:opacity-40">
        {pending ? "Adding…" : "Add order"}
      </button>
    </form>
  );
}
