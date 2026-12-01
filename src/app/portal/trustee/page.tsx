import Link from "next/link";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { requirePortalUser } from "@/lib/auth";
import { trusteeSummary } from "@/lib/portal-data";
import { isComplianceOverdue } from "@/lib/portal-access";
import { Badge, Card, Money, propertyKindLabel } from "@/components/ui";
import { EmptyState } from "@/components/portal-ui";

export const dynamic = "force-dynamic";

export default async function TrusteeHome() {
  const viewer = await requirePortalUser();
  if (viewer.trusteePropertyIds.length === 0) redirect("/portal");
  const now = new Date();
  // Only properties this login is a current trustee of.
  const properties = await db.property.findMany({
    where: { id: { in: viewer.trusteePropertyIds } },
    include: { trustees: { where: { endDate: null, party: { userId: viewer.user.id } }, select: { role: true } } },
    orderBy: { name: "asc" },
  });
  const summaries = await Promise.all(properties.map(async (p) => ({ p, s: await trusteeSummary(p.id, now) })));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Trustee portal</h1>
        <p className="mt-1 text-sm text-neutral-600">A live view of the schemes you serve as trustee: money in the bank, who owes, what needs your approval and what is due.</p>
      </div>
      {summaries.length === 0 && <EmptyState>You are not a trustee of any scheme at the moment.</EmptyState>}
      {summaries.map(({ p, s }) => {
        const overdue = s.compliance.filter((c) => isComplianceOverdue(c, now)).length;
        const role = p.trustees[0]?.role;
        return (
          <Link key={p.id} href={`/portal/trustee/${p.id}`} className="block">
            <Card className="transition hover:border-brand-500">
              <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="text-lg font-semibold">{p.name}</div>
                  <div className="text-sm text-neutral-500">
                    {propertyKindLabel[p.kind]}
                    {p.schemeNumber ? ` · ${p.schemeNumber}` : ""}
                  </div>
                </div>
                {role && <Badge tone="blue">{role === "CHAIRPERSON" ? "Chairperson" : "Trustee"}</Badge>}
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Mini label="Bank" value={<Money cents={s.bankCents} />} />
                <Mini label="Reserve fund" value={<Money cents={s.reserveCents} />} />
                <Mini label="Owners owe" value={<Money cents={s.ageTotals.owing} />} tone={s.ageTotals.unitsInArrears > 0 ? "warn" : undefined} />
                <Mini label="Invoices to approve" value={s.pendingInvoices.length} tone={s.pendingInvoices.length ? "warn" : undefined} />
              </div>
              {(overdue > 0 || s.ageTotals.unitsInArrears > 0) && (
                <div className="mt-3 flex flex-wrap gap-2 text-xs">
                  {s.ageTotals.unitsInArrears > 0 && <Badge tone="amber">{s.ageTotals.unitsInArrears} units in arrears</Badge>}
                  {overdue > 0 && <Badge tone="red">{overdue} compliance items overdue</Badge>}
                </div>
              )}
            </Card>
          </Link>
        );
      })}
    </div>
  );
}

function Mini({ label, value, tone }: { label: string; value: React.ReactNode; tone?: "warn" }) {
  return (
    <div className="rounded-lg bg-neutral-50 p-3">
      <div className="text-[11px] font-medium uppercase tracking-wide text-neutral-500">{label}</div>
      <div className={`mt-0.5 text-base font-semibold tabular ${tone === "warn" ? "text-amber-700" : ""}`}>{value}</div>
    </div>
  );
}
