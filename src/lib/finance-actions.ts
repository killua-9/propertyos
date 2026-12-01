import "server-only";
import { revalidatePath } from "next/cache";
import { redirect, unstable_rethrow } from "next/navigation";
import { BillingError } from "./billing";
import { LedgerError } from "./ledger";
import { PayablesError } from "./payables";
import { FinanceError } from "./finance";
import { BankImportError } from "./bank-import";

/** Errors whose message is written for the user. Anything else gets a generic message. */
export function userMessage(e: unknown) {
  if (e instanceof BillingError || e instanceof LedgerError || e instanceof PayablesError || e instanceof FinanceError || e instanceof BankImportError) {
    return e.message;
  }
  console.error(e);
  return "Something went wrong. Nothing was posted. Please try again or contact support.";
}

function withParams(path: string, params: Record<string, string>) {
  const [base, query = ""] = path.split("?");
  const q = new URLSearchParams(query);
  q.delete("ok");
  q.delete("err");
  for (const [k, v] of Object.entries(params)) q.set(k, v);
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}

/**
 * Run a server-action body and redirect back to `path` with ?ok=<message> or ?err=<message>.
 * Redirects thrown inside (e.g. by staffProperty) are passed through untouched.
 */
export async function runAction(path: string, fn: () => Promise<string | { message: string; params?: Record<string, string> }>): Promise<never> {
  let target: string;
  try {
    const r = await fn();
    const message = typeof r === "string" ? r : r.message;
    const extra = typeof r === "string" ? {} : (r.params ?? {});
    target = withParams(path, { ...extra, ok: message });
  } catch (e) {
    unstable_rethrow(e);
    target = withParams(path, { err: userMessage(e) });
  }
  revalidatePath(path.split("?")[0], "layout");
  redirect(target);
}

export function formString(fd: FormData, key: string) {
  const v = fd.get(key);
  return typeof v === "string" ? v.trim() : "";
}
