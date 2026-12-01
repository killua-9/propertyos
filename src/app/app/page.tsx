import Link from "next/link";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { attentionItems, portfolioSnapshot } from "@/lib/portfolio-snapshot";
import { Badge, Card, Money, PageHeader, Stat, Table, Td, cn, fmtDate, propertyKindLabel } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function Dashboard() {
  const v = await requireStaff();
  const now = new Date();
  const [snap, recentAudit] = await Promise.all([
    portfolioSnapshot(v.staff.orgId, now),
    db.auditLog.findMany({ where: { orgId: v.staff.orgId }, include: { user: { select: { name: true } } }, orderBy: { createdAt: "desc" }, take: 15 }),
  ]);
  const units = snap.properties.flatMap((p) => p.units);
  const owing = units.reduce((s, u) => s + Math.max(0, u.balanceCents), 0);
  const overdue30 = units.reduce((s, u) => s + (u.balanceCents > 0 ? u.d30 + u.d60 + u.d90 + u.d120plus : 0), 0);
  const bank = snap.properties.reduce((s, p) => s + p.bankCents, 0);
  const reserve = snap.properties.reduce((s, p) => s + p.reserveCents, 0);
  const pendingTotal = snap.pendingInvoices.reduce((s, i) => s + i.amountCents, 0);
  const overdueCompliance = snap.compliance.filter((c) => c.overdue).length;
  const hotWorkOrders = snap.workOrders.filter((w) => w.priority === "URGENT" || w.priority === "HIGH").length;
  const attention = attentionItems(snap);
  const unmatchedBy = new Map(snap.unmatchedBankLines.map((u) => [u.propertyId, u.count]));
  const firstName = v.user.name.split(" ")[0];

  return (
    <div className="space-y-6">
      <PageHeader title={`Good day, ${firstName}`} subtitle={`${v.staff.orgName} · portfolio as at ${fmtDate(now)}`} />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Properties" value={snap.properties.length} hint={`${units.length} units`} />
        <Stat label="Debtors owing" value={<Money cents={owing} />} hint={<>Overdue 30+ days: <Money cents={overdue30} /></>} tone={overdue30 > 0 ? "warn" : "good"} />
        <Stat label="Bank balances" value={<Money cents={bank + reserve} />} hint={<>Current <Money cents={bank} /> · reserves <Money cents={reserve} /></>} />
        <Stat label="Invoices to approve" value={snap.pendingInvoices.length} hint={<Money cents={pendingTotal} />} tone={snap.pendingInvoices.length ? "warn" : undefined} />
        <Stat label="Overdue compliance" value={overdueCompliance} tone={overdueCompliance ? "bad" : "good"} hint="Statutory and good-practice items" />
        <Stat label="Urgent / high work orders" value={hotWorkOrders} tone={hotWorkOrders ? "warn" : "good"} hint={`${snap.workOrders.length} open in total`} />
        <Stat label="Unallocated bank lines" value={snap.unmatchedBankLines.reduce((s, u) => s + u.count, 0)} tone={snap.unmatchedBankLines.length ? "warn" : "good"} hint="Unmatched or suggested" />
        <Stat label="Leases expiring" value={snap.expiringLeases.length} hint="Within 60 days" />
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <Card title="Needs attention" className="lg:col-span-3">
          {attention.length === 0 ? (
            <p className="py-6 text-center text-sm text-neutral-500">All clear. Nothing needs your attention right now.</p>
          ) : (
            <ul className="divide-y divide-neutral-100">
              {attention.map((a) => (
                <li key={a.key}>
                  <Link href={a.href} className="flex items-start gap-3 py-3 hover:bg-neutral-50">
                    <span className={cn("mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full", a.tone === "red" ? "bg-red-500" : a.tone === "amber" ? "bg-amber-500" : "bg-sky-500")} />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">{a.title}</span>
                      <span className="block truncate text-xs text-neutral-500">{a.detail}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Recent activity" className="lg:col-span-2">
          {recentAudit.length === 0 ? (
            <p className="py-6 text-center text-sm text-neutral-500">No activity logged yet.</p>
          ) : (
            <ul className="space-y-2">
              {recentAudit.map((a) => (
                <li key={a.id} className="text-sm">
                  <span className="font-medium">{a.user?.name ?? "System"}</span> <span className="text-neutral-600">{a.action.replace(/[._]/g, " ")}</span>{" "}
                  <span className="text-neutral-400">{a.entity}</span>
                  <div className="text-xs text-neutral-400">{a.createdAt.toLocaleString("en-NA", { timeZone: "Africa/Windhoek", dateStyle: "medium", timeStyle: "short" })}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card title="Properties">
        <Table head={["Property", "Type", "Units", "Owing", "Bank", "Reserve", "To match"]} empty="No properties yet.">
          {snap.properties.map((p) => (
            <tr key={p.id} className="hover:bg-neutral-50">
              <Td>
                <Link href={`/app/properties/${p.id}`} className="font-medium text-brand-700 hover:underline">
                  {p.name}
                </Link>
                <div className="text-xs text-neutral-500">{p.code}</div>
              </Td>
              <Td>{propertyKindLabel[p.kind]}</Td>
              <Td>{p.units.length}</Td>
              <Td right><Money cents={p.units.reduce((s, u) => s + Math.max(0, u.balanceCents), 0)} /></Td>
              <Td right><Money cents={p.bankCents} /></Td>
              <Td right>{p.reserveCents ? <Money cents={p.reserveCents} /> : <span className="text-neutral-400">n/a</span>}</Td>
              <Td right>{unmatchedBy.get(p.id) ? <Badge tone="amber">{unmatchedBy.get(p.id)}</Badge> : <span className="text-neutral-400">0</span>}</Td>
            </tr>
          ))}
        </Table>
      </Card>
    </div>
  );
}
