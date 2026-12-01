// Shared server-side UI pieces for the finance module.
import Link from "next/link";
import { Money, Notice, Table, Td, cn } from "@/components/ui";
import type { AgeBuckets } from "@/lib/ledger";

export type SearchParams = Record<string, string | string[] | undefined>;

export function sp(params: SearchParams, key: string) {
  const v = params[key];
  return Array.isArray(v) ? v[0] : v;
}

/** Success / error banner from ?ok= and ?err= set by runAction. */
export function FlashNotice({ params }: { params: SearchParams }) {
  const ok = sp(params, "ok");
  const err = sp(params, "err");
  if (!ok && !err) return null;
  return (
    <div className="mb-4 print:hidden" role="status">
      {ok && <Notice tone="green">{ok}</Notice>}
      {err && <Notice tone="red">{err}</Notice>}
    </div>
  );
}

export function SubNav({ items, active }: { items: { key: string; label: string; href: string }[]; active: string }) {
  return (
    <div className="mb-4 flex flex-wrap gap-2 print:hidden">
      {items.map((i) => (
        <Link
          key={i.key}
          href={i.href}
          className={cn(
            "rounded-full px-3 py-1 text-sm font-medium ring-1 ring-inset",
            active === i.key ? "bg-brand-500 text-white ring-brand-500" : "bg-white text-neutral-700 ring-neutral-300 hover:bg-neutral-50",
          )}
        >
          {i.label}
        </Link>
      ))}
    </div>
  );
}

export const AGE_HEADS = ["Current", "30 days", "60 days", "90 days", "120+ days", "Total"];

export function AgeCells({ b, strong }: { b: AgeBuckets; strong?: boolean }) {
  const cls = strong ? "font-semibold" : "";
  return (
    <>
      <Td right className={cls}>
        <Money cents={b.current} />
      </Td>
      <Td right className={cls}>
        <Money cents={b.d30} />
      </Td>
      <Td right className={cls}>
        <Money cents={b.d60} className={b.d60 > 0 ? "text-amber-700" : ""} />
      </Td>
      <Td right className={cls}>
        <Money cents={b.d90} className={b.d90 > 0 ? "text-red-700" : ""} />
      </Td>
      <Td right className={cls}>
        <Money cents={b.d120plus} className={b.d120plus > 0 ? "text-red-700" : ""} />
      </Td>
      <Td right className={cn("font-semibold", cls)}>
        <Money cents={b.total} />
      </Td>
    </>
  );
}

export function sumBuckets(rows: AgeBuckets[]): AgeBuckets {
  return rows.reduce(
    (s, r) => ({ current: s.current + r.current, d30: s.d30 + r.d30, d60: s.d60 + r.d60, d90: s.d90 + r.d90, d120plus: s.d120plus + r.d120plus, total: s.total + r.total }),
    { current: 0, d30: 0, d60: 0, d90: 0, d120plus: 0, total: 0 },
  );
}

/** Two-column amount list used by statements. */
export function AmountRows({ rows, totalLabel, totalCents, empty }: { rows: { key: string; label: React.ReactNode; cents: number }[]; totalLabel: string; totalCents: number; empty?: string }) {
  return (
    <Table head={["", ""]} empty={empty ?? "Nothing in this period."}>
      {rows.length > 0 &&
        [
          ...rows.map((r) => (
            <tr key={r.key}>
              <Td>{r.label}</Td>
              <Td right>
                <Money cents={r.cents} />
              </Td>
            </tr>
          )),
          <tr key="__total" className="border-t-2 border-neutral-300">
            <Td className="font-semibold">{totalLabel}</Td>
            <Td right className="font-semibold">
              <Money cents={totalCents} />
            </Td>
          </tr>,
        ]}
    </Table>
  );
}

export const sourceLabel: Record<string, string> = {
  LEVY_RUN: "Levy",
  RENT_RUN: "Rent",
  PAYMENT: "Receipt",
  SUPPLIER_INVOICE: "Supplier invoice",
  SUPPLIER_PAYMENT: "Supplier payment",
  INTEREST: "Interest",
  PENALTY: "Fine",
  DEPOSIT: "Deposit",
  LANDLORD_PAYOUT: "Landlord payout",
  MANUAL: "Journal",
  REVERSAL: "Reversal",
  OPENING_BALANCE: "Opening balance",
};
