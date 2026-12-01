import Link from "next/link";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { trialBalance } from "@/lib/ledger";
import { parseToCents } from "@/lib/money";
import { Button, Card, Field, inputClass, Money, Stat, StatusBadge, Table, Td } from "@/components/ui";

async function addUnit(formData: FormData) {
  "use server";
  const propertyId = String(formData.get("propertyId"));
  const { viewer, property } = await staffProperty(propertyId);
  const label = String(formData.get("label")).trim();
  const count = await db.unit.count({ where: { propertyId } });
  const unit = await db.unit.create({
    data: {
      propertyId,
      label,
      sectionNumber: formData.get("section") ? Number(formData.get("section")) : null,
      participationQuota: Number(formData.get("pq") || 0),
      sizeSqm: formData.get("size") ? Number(formData.get("size")) : null,
      bedrooms: formData.get("bedrooms") ? Number(formData.get("bedrooms")) : null,
      marketRentCents: formData.get("rent") ? parseToCents(String(formData.get("rent"))) : null,
      paymentReference: `${property.code}${String(count + 1).padStart(3, "0")}`,
      status: "VACANT",
    },
  });
  const ownerName = String(formData.get("ownerName") || "").trim();
  if (ownerName) {
    const party = await db.party.create({
      data: {
        orgId: property.orgId,
        name: ownerName,
        email: String(formData.get("ownerEmail") || "") || null,
        phone: String(formData.get("ownerPhone") || "") || null,
      },
    });
    await db.ownership.create({ data: { unitId: unit.id, partyId: party.id, startDate: new Date() } });
    await db.unit.update({ where: { id: unit.id }, data: { status: "OCCUPIED" } });
  }
  await audit(property.orgId, viewer.user.id, "unit.create", "Unit", unit.id, { label });
  revalidatePath(`/app/properties/${propertyId}`);
}

export default async function PropertyOverview({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { property } = await staffProperty(id);
  const scheme = property.kind === "SECTIONAL_TITLE" || property.kind === "HOA";
  const [units, tb, trustees, openWork, compliance] = await Promise.all([
    db.unit.findMany({
      where: { propertyId: id },
      orderBy: [{ sectionNumber: "asc" }, { label: "asc" }],
      include: {
        ownerships: { where: { endDate: null }, include: { party: true } },
        leases: { where: { status: { in: ["ACTIVE", "NOTICE"] } }, include: { tenant: true } },
      },
    }),
    trialBalance(id),
    db.trustee.findMany({ where: { propertyId: id, endDate: null }, include: { party: true } }),
    db.workOrder.count({ where: { propertyId: id, status: { notIn: ["DONE", "CANCELLED"] } } }),
    db.complianceItem.findMany({ where: { propertyId: id, status: { in: ["OVERDUE", "UPCOMING"] } }, orderBy: { dueDate: "asc" }, take: 3 }),
  ]);
  const unitBalances = await db.journalLine.groupBy({
    by: ["unitId"],
    _sum: { amountCents: true },
    where: { account: { propertyId: id, subtype: "DEBTORS" }, unitId: { not: null } },
  });
  const balByUnit = new Map(unitBalances.map((b) => [b.unitId!, b._sum.amountCents ?? 0]));
  const sum = (subtype: string) => tb.filter((a) => a.subtype === subtype).reduce((s, a) => s + a.balanceCents, 0);
  const pqTotal = units.reduce((s, u) => s + u.participationQuota, 0);
  const arrears = [...balByUnit.values()].filter((b) => b > 0).reduce((s, b) => s + b, 0);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Bank balance" value={<Money cents={sum("BANK")} />} />
        {scheme ? (
          <Stat label="Reserve fund investment" value={<Money cents={sum("RESERVE_BANK")} />} />
        ) : (
          <Stat label="Deposits held in trust" value={<Money cents={-sum("DEPOSITS_HELD")} />} />
        )}
        <Stat label="Arrears owed" value={<Money cents={arrears} />} tone={arrears > 0 ? "warn" : "good"} hint={`${[...balByUnit.values()].filter((b) => b > 0).length} units in arrears`} />
        <Stat label="Open maintenance" value={openWork} />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Units" className="lg:col-span-2">
          {scheme && units.length > 0 && Math.abs(pqTotal - 100) > 0.01 && (
            <p className="mb-3 text-sm text-amber-700">Participation quotas add up to {pqTotal.toFixed(4)}%, not 100%. Levies are split pro rata.</p>
          )}
          <Table head={["Unit", scheme ? "Owner" : "Tenant", scheme ? "PQ %" : "Rent", "Reference", "Balance", "Status"]} empty="No units yet.">
            {units.map((u) => {
              const who = scheme ? u.ownerships[0]?.party : u.leases[0]?.tenant;
              const bal = balByUnit.get(u.id) ?? 0;
              return (
                <tr key={u.id}>
                  <Td>
                    <Link href={`/app/properties/${id}/debtors/${u.id}`} className="font-medium text-brand-700 hover:underline">
                      {u.label}
                    </Link>
                  </Td>
                  <Td>{who?.name ?? <span className="text-neutral-400">None</span>}</Td>
                  <Td className="tabular">{scheme ? u.participationQuota.toFixed(4) : u.leases[0] ? <Money cents={u.leases[0].rentCents} /> : ""}</Td>
                  <Td className="font-mono text-xs">{u.paymentReference}</Td>
                  <Td right>
                    <Money cents={bal} className={bal > 0 ? "text-amber-700" : ""} />
                  </Td>
                  <Td>
                    <StatusBadge status={u.status} />
                  </Td>
                </tr>
              );
            })}
          </Table>
        </Card>

        <div className="space-y-6">
          {scheme && (
            <Card title="Trustees">
              <ul className="space-y-2 text-sm">
                {trustees.map((t) => (
                  <li key={t.id} className="flex justify-between">
                    <span>{t.party.name}</span>
                    <span className="text-neutral-500">{t.role.toLowerCase()}</span>
                  </li>
                ))}
                {trustees.length === 0 && <li className="text-neutral-500">No trustees recorded. The Rules require at least two.</li>}
              </ul>
            </Card>
          )}
          {compliance.length > 0 && (
            <Card title="Next compliance items">
              <ul className="space-y-2 text-sm">
                {compliance.map((c) => (
                  <li key={c.id} className="flex items-start justify-between gap-2">
                    <span>{c.title}</span>
                    <StatusBadge status={c.status} />
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Card title="Add unit">
            <form action={addUnit} className="space-y-3">
              <input type="hidden" name="propertyId" value={id} />
              <Field label="Label">
                <input name="label" required placeholder="Unit 12" className={inputClass} />
              </Field>
              {scheme ? (
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Section no.">
                    <input name="section" type="number" className={inputClass} />
                  </Field>
                  <Field label="PQ %">
                    <input name="pq" type="number" step="0.0001" required className={inputClass} />
                  </Field>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Bedrooms">
                    <input name="bedrooms" type="number" className={inputClass} />
                  </Field>
                  <Field label="Market rent N$">
                    <input name="rent" className={inputClass} />
                  </Field>
                </div>
              )}
              <Field label="Size m²">
                <input name="size" type="number" step="0.1" className={inputClass} />
              </Field>
              {scheme && (
                <>
                  <Field label="Owner name">
                    <input name="ownerName" className={inputClass} />
                  </Field>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Owner email">
                      <input name="ownerEmail" type="email" className={inputClass} />
                    </Field>
                    <Field label="Owner phone">
                      <input name="ownerPhone" className={inputClass} />
                    </Field>
                  </div>
                </>
              )}
              <Button type="submit">Add unit</Button>
            </form>
          </Card>
        </div>
      </div>
    </div>
  );
}
