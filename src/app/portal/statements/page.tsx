import Link from "next/link";
import { unitStatement } from "@/lib/ledger";
import { portalContext } from "@/lib/portal-data";
import { payeeName, selectStatementUnit } from "@/lib/portal-access";
import { Card, Money, Notice, cn, fmtDate, inputClass } from "@/components/ui";
import { EmptyState } from "@/components/portal-ui";
import { PrintButton } from "@/components/portal-client";

export const dynamic = "force-dynamic";

function parseDate(s: string | undefined, endOfDay = false) {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
  const d = new Date(`${s}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}+02:00`);
  return isNaN(d.getTime()) ? undefined : d;
}

export default async function StatementsPage({ searchParams }: { searchParams: Promise<{ unit?: string; from?: string; to?: string }> }) {
  const sp = await searchParams;
  const { viewer, units } = await portalContext();
  const unit = selectStatementUnit(units, sp.unit);

  if (units.length === 0) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">Statements</h1>
        <EmptyState>Your login is not linked to a unit yet, so there is no statement to show.</EmptyState>
      </div>
    );
  }
  if (!unit) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">Statements</h1>
        <Notice tone="amber">That statement is not available on your login. Please choose one of your units below.</Notice>
        <UnitPicker units={units} current={null} />
      </div>
    );
  }

  const from = parseDate(sp.from);
  const to = parseDate(sp.to, true);
  const stmt = await unitStatement(unit.unitId, from, to, undefined, viewer.partyIds);
  const qs = (extra: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    p.set("unit", unit.unitId);
    for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
    return `/portal/statements?${p.toString()}`;
  };
  const today = new Date();
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const threeMonthsAgo = ymd(new Date(today.getFullYear(), today.getMonth() - 3, 1));
  const yearAgo = ymd(new Date(today.getFullYear() - 1, today.getMonth(), 1));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3 print:hidden">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Statement</h1>
          <p className="mt-1 text-sm text-neutral-600">Every charge and payment on your account, with the running balance.</p>
        </div>
        <PrintButton />
      </div>

      {units.length > 1 && <UnitPicker units={units} current={unit.unitId} />}

      <form className="flex flex-wrap items-end gap-2 print:hidden" action="/portal/statements">
        <input type="hidden" name="unit" value={unit.unitId} />
        <label className="text-sm">
          <span className="mb-1 block text-neutral-600">From</span>
          <input type="date" name="from" defaultValue={sp.from} className={inputClass} />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-neutral-600">To</span>
          <input type="date" name="to" defaultValue={sp.to} className={inputClass} />
        </label>
        <button className="rounded-lg bg-brand-500 px-3 py-2 text-sm font-medium text-white hover:bg-brand-600">Show</button>
        <div className="flex gap-2 text-sm">
          <Link href={qs({ from: threeMonthsAgo })} className="rounded-lg px-2 py-2 text-brand-700 hover:bg-brand-50">Last 3 months</Link>
          <Link href={qs({ from: yearAgo })} className="rounded-lg px-2 py-2 text-brand-700 hover:bg-brand-50">Last 12 months</Link>
          <Link href={qs({})} className="rounded-lg px-2 py-2 text-brand-700 hover:bg-brand-50">All</Link>
        </div>
      </form>

      <Card className="print:border-0 print:shadow-none">
        <div className="mb-4 flex flex-wrap justify-between gap-4 border-b border-neutral-200 pb-4">
          <div>
            <div className="text-xs uppercase tracking-wide text-neutral-500">Statement for</div>
            <div className="font-semibold">{viewer.user.name}</div>
            <div className="text-sm text-neutral-600">
              {unit.unitLabel}, {unit.propertyName}
            </div>
            <div className="text-sm text-neutral-600">
              Reference <span className="font-mono font-semibold">{unit.paymentReference}</span>
            </div>
          </div>
          <div className="text-right">
            <div className="text-xs uppercase tracking-wide text-neutral-500">{stmt.closingCents >= 0 ? "Amount due" : "In credit"}</div>
            <div className={cn("text-2xl font-semibold", stmt.closingCents > 0 ? "text-red-700" : "text-emerald-700")}>
              <Money cents={Math.abs(stmt.closingCents)} />
            </div>
            <div className="text-xs text-neutral-500">
              {from ? `${fmtDate(from)} to ` : "Up to "}
              {fmtDate(to ?? today)}
            </div>
          </div>
        </div>

        {/* Phone: stacked list. Larger screens and print: table. */}
        <ul className="divide-y divide-neutral-100 text-sm sm:hidden print:hidden">
          {from && (
            <li className="flex justify-between py-2 text-neutral-600">
              <span>Opening balance</span>
              <Money cents={stmt.openingCents} />
            </li>
          )}
          {stmt.rows.map((r) => (
            <li key={r.id} className="py-2">
              <div className="flex justify-between gap-3">
                <span className="min-w-0 truncate">{r.description}</span>
                <Money cents={r.debitCents ? r.debitCents : -r.creditCents} className={r.creditCents ? "!text-emerald-700" : ""} />
              </div>
              <div className="flex justify-between text-xs text-neutral-500">
                <span>{fmtDate(r.date)}</span>
                <span>
                  Balance <Money cents={r.balanceCents} />
                </span>
              </div>
            </li>
          ))}
        </ul>

        <div className="hidden overflow-x-auto sm:block print:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-neutral-200 text-left text-xs uppercase tracking-wide text-neutral-500">
                <th className="px-2 py-2 font-medium">Date</th>
                <th className="px-2 py-2 font-medium">Description</th>
                <th className="px-2 py-2 text-right font-medium">Charges</th>
                <th className="px-2 py-2 text-right font-medium">Payments</th>
                <th className="px-2 py-2 text-right font-medium">Balance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {from && (
                <tr className="text-neutral-600">
                  <td className="px-2 py-1.5">{fmtDate(from)}</td>
                  <td className="px-2 py-1.5">Opening balance</td>
                  <td />
                  <td />
                  <td className="px-2 py-1.5 text-right">
                    <Money cents={stmt.openingCents} />
                  </td>
                </tr>
              )}
              {stmt.rows.map((r) => (
                <tr key={r.id}>
                  <td className="whitespace-nowrap px-2 py-1.5">{fmtDate(r.date)}</td>
                  <td className="px-2 py-1.5">
                    {r.description}
                    {r.reference && <span className="ml-1 text-xs text-neutral-400">{r.reference}</span>}
                  </td>
                  <td className="px-2 py-1.5 text-right">{r.debitCents ? <Money cents={r.debitCents} /> : ""}</td>
                  <td className="px-2 py-1.5 text-right">{r.creditCents ? <Money cents={r.creditCents} /> : ""}</td>
                  <td className="px-2 py-1.5 text-right font-medium">
                    <Money cents={r.balanceCents} />
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-neutral-300 font-semibold">
                <td className="px-2 py-2" colSpan={4}>
                  Closing balance
                </td>
                <td className="px-2 py-2 text-right">
                  <Money cents={stmt.closingCents} />
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        {stmt.rows.length === 0 && <p className="py-6 text-center text-sm text-neutral-500">No transactions in this period.</p>}

        <div className="mt-6 rounded-lg bg-neutral-50 p-3 text-xs text-neutral-600">
          Pay {payeeName(unit)}
          {unit.bankName && unit.bankAccount ? `, ${unit.bankName}, account ${unit.bankAccount}` : ""}, reference <span className="font-mono font-semibold">{unit.paymentReference}</span>.
          Interest may be charged on overdue amounts at the rate set by the trustees or your lease. Questions about this statement? Contact your managing agent.
        </div>
      </Card>
    </div>
  );
}

function UnitPicker({ units, current }: { units: { unitId: string; unitLabel: string; propertyName: string }[]; current: string | null }) {
  return (
    <div className="flex flex-wrap gap-2 print:hidden">
      {units.map((u) => (
        <Link
          key={u.unitId}
          href={`/portal/statements?unit=${u.unitId}`}
          className={cn(
            "rounded-full px-3 py-1.5 text-sm ring-1 ring-inset",
            u.unitId === current ? "bg-brand-500 text-white ring-brand-500" : "bg-white text-neutral-700 ring-neutral-300 hover:bg-neutral-50",
          )}
        >
          {u.unitLabel} · {u.propertyName}
        </Link>
      ))}
    </div>
  );
}
