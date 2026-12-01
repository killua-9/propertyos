import Link from "next/link";
import { trusteeProperty, trusteeSummary } from "@/lib/portal-data";
import { daysUntil, isComplianceOverdue } from "@/lib/portal-access";
import { Card, Money, Stat, StatusBadge, fmtDate } from "@/components/ui";
import { EmptyState } from "@/components/portal-ui";

export const dynamic = "force-dynamic";

export default async function TrusteePropertyPage({ params }: { params: Promise<{ propertyId: string }> }) {
  const { propertyId } = await params;
  const { property } = await trusteeProperty(propertyId); // verifies the viewer is a trustee of this property
  const now = new Date();
  const s = await trusteeSummary(property.id, now);
  const base = `/portal/trustee/${property.id}`;
  const t = s.ageTotals;
  const pendingTotal = s.pendingInvoices.reduce((a, i) => a + i.amountCents, 0);
  const compliance = s.compliance.map((c) => ({ ...c, overdue: isComplianceOverdue(c, now), days: daysUntil(c.dueDate, now) }));
  const relevantCompliance = compliance.filter((c) => c.overdue || c.days <= 90);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Bank balance" value={<Money cents={s.bankCents} />} hint="Current account, per the ledger" />
        <Stat label="Reserve fund" value={<Money cents={s.reserveCents} />} hint="Reserve investment account" />
        <Stat label="Owners owe" value={<Money cents={t.owing} />} hint={`${t.unitsInArrears} units in arrears`} tone={t.unitsInArrears ? "warn" : "good"} />
        <Stat
          label="To approve"
          value={s.pendingInvoices.length}
          hint={s.pendingInvoices.length ? <Money cents={pendingTotal} /> : "Nothing waiting"}
          tone={s.pendingInvoices.length ? "warn" : undefined}
        />
      </div>

      {s.pendingInvoices.length > 0 && (
        <Link href={`${base}/invoices`} className="block rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 hover:bg-amber-100">
          {s.pendingInvoices.length} supplier {s.pendingInvoices.length === 1 ? "invoice is" : "invoices are"} waiting for trustee approval. Review now
        </Link>
      )}

      <Card title="Debtors age analysis" actions={<Link href={`${base}/levy-roll`} className="text-sm text-brand-700 hover:underline">Full levy roll</Link>}>
        <div className="grid grid-cols-3 gap-2 text-center sm:grid-cols-6">
          {[
            ["Current", t.current],
            ["30 days", t.d30],
            ["60 days", t.d60],
            ["90 days", t.d90],
            ["120+ days", t.d120plus],
            ["Total owing", t.owing],
          ].map(([label, v]) => (
            <div key={label as string} className="rounded-lg bg-neutral-50 p-2">
              <div className="text-[11px] uppercase tracking-wide text-neutral-500">{label}</div>
              <div className="text-sm font-semibold">
                <Money cents={v as number} />
              </div>
            </div>
          ))}
        </div>
        {s.unmatched > 0 && (
          <p className="mt-3 text-xs text-neutral-500">
            {s.unmatched} bank {s.unmatched === 1 ? "line is" : "lines are"} still being allocated by the managing agent, so some recent payments may not show yet.
          </p>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Compliance">
          {relevantCompliance.length === 0 ? (
            <EmptyState>Nothing due in the next 90 days.</EmptyState>
          ) : (
            <ul className="divide-y divide-neutral-100">
              {relevantCompliance.map((c) => (
                <li key={c.id} className="flex items-start justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{c.title}</div>
                    <div className="text-xs text-neutral-500">
                      Due {fmtDate(c.dueDate)}
                      {c.legalRef ? ` · ${c.legalRef}` : ""}
                    </div>
                  </div>
                  <StatusBadge status={c.overdue ? "OVERDUE" : c.status} />
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-neutral-500">Legal references are a guide under the Sectional Titles Act 2 of 2009 and Rules; confirm with a lawyer where it matters.</p>
        </Card>

        <Card title="Open work orders">
          {s.workOrders.length === 0 ? (
            <EmptyState>No open work orders.</EmptyState>
          ) : (
            <ul className="divide-y divide-neutral-100">
              {s.workOrders.map((w) => (
                <li key={w.id} className="py-2">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium">{w.title}</span>
                    <StatusBadge status={w.priority} />
                  </div>
                  <div className="text-xs text-neutral-500">
                    {w.unit?.label ?? "Common property"} · {w.status.replace(/_/g, " ").toLowerCase()}
                    {w.contractor ? ` · ${w.contractor.name}` : ""}
                    {w.estimateCents ? (
                      <>
                        {" "}
                        · estimate <Money cents={w.estimateCents} />
                      </>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Transfers in progress">
          {s.transfers.length === 0 ? (
            <EmptyState>No units are being transferred.</EmptyState>
          ) : (
            <ul className="divide-y divide-neutral-100">
              {s.transfers.map((o) => (
                <li key={o.id} className="py-2 text-sm">
                  <div className="font-medium">
                    {o.unit.label} · {o.party.name}
                  </div>
                  <div className="text-xs text-neutral-500">{o.transferStatus}</div>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-neutral-500">A levy clearance certificate is needed before transfer; arrears must be settled first.</p>
        </Card>

        <Card title="Warnings and penalties">
          {s.penalties.length === 0 ? (
            <EmptyState>No warnings or fines issued.</EmptyState>
          ) : (
            <ul className="divide-y divide-neutral-100">
              {s.penalties.map((p) => (
                <li key={p.id} className="py-2">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium">
                      {p.unit.label}: {p.rule}
                    </span>
                    <StatusBadge status={p.status} />
                  </div>
                  <div className="text-xs text-neutral-500">
                    {fmtDate(p.issuedAt)}
                    {p.amountCents > 0 ? (
                      <>
                        {" "}
                        · fine <Money cents={p.amountCents} />
                      </>
                    ) : (
                      " · warning only"
                    )}
                    {p.description ? ` · ${p.description}` : ""}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}
