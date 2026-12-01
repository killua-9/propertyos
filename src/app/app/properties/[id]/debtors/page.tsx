import Link from "next/link";
import { db } from "@/lib/db";
import { staffProperty } from "@/lib/auth";
import { debtorAgeAnalysis } from "@/lib/ledger";
import { escalatedRent } from "@/lib/billing";
import { Badge, Card, LinkButton, Money, Stat, StatusBadge, Table, Td, fmtDate } from "@/components/ui";
import { AGE_HEADS, AgeCells, FlashNotice, SubNav, sp, sumBuckets, type SearchParams } from "@/components/finance-ui";

export default async function DebtorsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const query = await searchParams;
  const { property } = await staffProperty(id);
  const scheme = property.kind === "SECTIONAL_TITLE" || property.kind === "HOA";
  const tab = sp(query, "tab") === "roll" ? "roll" : "age";
  const arrearsOnly = sp(query, "arrears") === "1";
  const now = new Date();

  const [ages, units, lastLevy] = await Promise.all([
    debtorAgeAnalysis(id, now),
    db.unit.findMany({
      where: { propertyId: id },
      include: {
        ownerships: { where: { endDate: null }, include: { party: true }, orderBy: { startDate: "desc" } },
        leases: { where: { status: { in: ["ACTIVE", "NOTICE"] } }, include: { tenant: true }, orderBy: { startDate: "desc" } },
      },
    }),
    scheme
      ? db.billingRun.findFirst({ where: { propertyId: id, kind: "LEVY" }, orderBy: { period: "desc" }, include: { entries: { include: { lines: true } } } })
      : Promise.resolve(null),
  ]);
  const unitById = new Map(units.map((u) => [u.id, u]));
  const levyByUnit = new Map<string, number>();
  for (const e of lastLevy?.entries ?? []) for (const l of e.lines) if (l.unitId && l.amountCents > 0) levyByUnit.set(l.unitId, (levyByUnit.get(l.unitId) ?? 0) + l.amountCents);

  // "In arrears" = something older than the current month is unpaid.
  const inArrears = (a: (typeof ages)[number]) => a.d30 + a.d60 + a.d90 + a.d120plus > 0;
  const rows = ages.filter((a) => (arrearsOnly ? inArrears(a) : true));
  const totals = sumBuckets(rows);
  const allTotals = sumBuckets(ages);
  const arrearsCount = ages.filter(inArrears).length;
  const over90 = allTotals.d90 + allTotals.d120plus;
  const base = `/app/properties/${id}/debtors`;
  const q = (t: string, arr: boolean) => `${base}?tab=${t}${arr ? "&arrears=1" : ""}`;
  const who = (unitId: string) => {
    const u = unitById.get(unitId);
    return scheme ? u?.ownerships[0]?.party : u?.leases[0]?.tenant;
  };

  return (
    <div className="space-y-6">
      <FlashNotice params={query} />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Total owed" value={<Money cents={allTotals.total} />} />
        <Stat label="In arrears" value={arrearsCount} hint={`of ${ages.length} ${scheme ? "units" : "units"}`} tone={arrearsCount ? "warn" : "good"} />
        <Stat label="Over 90 days" value={<Money cents={over90} />} tone={over90 > 0 ? "bad" : "good"} hint={scheme ? "Consider handing over (Rules r29, confirm with lawyer)" : undefined} />
        <Stat label={scheme ? "Monthly levy roll" : "Monthly rent roll"} value={<Money cents={scheme ? [...levyByUnit.values()].reduce((s, x) => s + x, 0) : units.reduce((s, u) => s + (u.leases[0] ? escalatedRent(u.leases[0].rentCents, u.leases[0].escalationBp, u.leases[0].startDate, now) : 0), 0)} />} hint={scheme && lastLevy ? `Levies billed for ${lastLevy.period}` : undefined} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <SubNav
          active={tab}
          items={[
            { key: "age", label: "Age analysis", href: q("age", arrearsOnly) },
            { key: "roll", label: scheme ? "Levy roll" : "Rent roll", href: q("roll", arrearsOnly) },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <Link href={q(tab, !arrearsOnly)} className="text-sm text-brand-700 hover:underline">
            {arrearsOnly ? "Show all units" : "Show arrears only"}
          </Link>
          <LinkButton href={`/app/messages?property=${id}&template=arrears`} variant="secondary">
            Send arrears reminders
          </LinkButton>
        </div>
      </div>

      {tab === "age" ? (
        <Card title={`Debtor age analysis at ${fmtDate(now)}`}>
          <Table head={["Unit", scheme ? "Owner" : "Tenant", ...AGE_HEADS]} empty={arrearsOnly ? "Nobody is in arrears." : "No units yet."}>
            {rows.length > 0 && [
              ...rows.map((a) => {
                const p = who(a.unit.id);
                return (
                  <tr key={a.unit.id}>
                    <Td>
                      <Link href={`${base}/${a.unit.id}`} className="font-medium text-brand-700 hover:underline">
                        {a.unit.label}
                      </Link>
                      <div className="font-mono text-xs text-neutral-500">{a.unit.paymentReference}</div>
                    </Td>
                    <Td>{p?.name ?? <span className="text-neutral-400">None</span>}</Td>
                    <AgeCells b={a} />
                  </tr>
                );
              }),
              <tr key="totals" className="border-t-2 border-neutral-300 bg-neutral-50">
                <Td className="font-semibold">Total</Td>
                <Td />
                <AgeCells b={totals} strong />
              </tr>,
            ]}
          </Table>
          <p className="mt-3 text-xs text-neutral-500">Payments are applied to the oldest charges first. A negative current amount is a credit (paid in advance).</p>
        </Card>
      ) : scheme ? (
        <Card title="Levy roll">
          <Table head={["Unit", "Section", "PQ %", "Owner", "Contact", "Monthly levy", "Balance", ""]} empty="No units.">
            {ages
              .filter((a) => (arrearsOnly ? inArrears(a) : true))
              .map((a) => {
                const u = unitById.get(a.unit.id)!;
                const own = u.ownerships[0];
                return (
                  <tr key={u.id}>
                    <Td>
                      <Link href={`${base}/${u.id}`} className="font-medium text-brand-700 hover:underline">
                        {u.label}
                      </Link>
                    </Td>
                    <Td>{u.sectionNumber ?? ""}</Td>
                    <Td className="tabular">{u.participationQuota.toFixed(4)}</Td>
                    <Td>
                      {own?.party.name ?? <span className="text-neutral-400">None</span>}
                      {own?.transferStatus && (
                        <div>
                          <Badge tone="blue">{own.transferStatus}</Badge>
                        </div>
                      )}
                    </Td>
                    <Td className="text-xs text-neutral-600">
                      {own?.party.email}
                      <div>{own?.party.phone}</div>
                    </Td>
                    <Td right>
                      <Money cents={levyByUnit.get(u.id) ?? 0} />
                    </Td>
                    <Td right>
                      <Money cents={a.total} className={a.total > 0 ? "text-amber-700" : ""} />
                    </Td>
                    <Td>{inArrears(a) && <Badge tone="red">arrears</Badge>}</Td>
                  </tr>
                );
              })}
          </Table>
          {lastLevy ? <p className="mt-2 text-xs text-neutral-500">Monthly levy as billed for {lastLevy.period}. Budget changes take effect from the next levy run.</p> : <p className="mt-2 text-xs text-neutral-500">No levies billed yet.</p>}
        </Card>
      ) : (
        <Card title="Rent roll">
          <Table head={["Unit", "Tenant", "Lease", "Status", "Rent now", "Deposit", "Balance"]} empty="No units.">
            {ages
              .filter((a) => (arrearsOnly ? inArrears(a) : true))
              .map((a) => {
                const u = unitById.get(a.unit.id)!;
                const lease = u.leases[0];
                return (
                  <tr key={u.id}>
                    <Td>
                      <Link href={`${base}/${u.id}`} className="font-medium text-brand-700 hover:underline">
                        {u.label}
                      </Link>
                    </Td>
                    <Td>{lease?.tenant.name ?? <span className="text-neutral-400">Vacant</span>}</Td>
                    <Td className="whitespace-nowrap text-xs">{lease ? `${fmtDate(lease.startDate)} to ${lease.endDate ? fmtDate(lease.endDate) : "open"}` : ""}</Td>
                    <Td>{lease ? <StatusBadge status={lease.status} /> : <StatusBadge status={u.status} />}</Td>
                    <Td right>{lease ? <Money cents={escalatedRent(lease.rentCents, lease.escalationBp, lease.startDate, now)} /> : ""}</Td>
                    <Td right>{lease ? <Money cents={lease.depositCents} /> : ""}</Td>
                    <Td right>
                      <Money cents={a.total} className={a.total > 0 ? "text-amber-700" : ""} />
                    </Td>
                  </tr>
                );
              })}
          </Table>
          <p className="mt-2 text-xs text-neutral-500">Rent now includes annual escalation from each lease anniversary.</p>
        </Card>
      )}
    </div>
  );
}
