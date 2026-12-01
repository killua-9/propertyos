import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import { currentRent, depositCapCheck, expiryWarning, receiptDeposit, RENEWED_MARK } from "@/lib/leases";
import { Badge, Button, Card, Field, fmtDate, inputClass, LinkButton, Money, Notice, Stat, StatusBadge, Table, Td } from "@/components/ui";
import { dateInputValue, errorMessage, Flash, flashUrl, optStr, parseDateInput, str } from "@/components/operations-ui";

function isRental(kind: string) {
  return kind === "RENTAL_RESIDENTIAL" || kind === "RENTAL_COMMERCIAL";
}

async function createLease(formData: FormData) {
  "use server";
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const path = `/app/properties/${propertyId}/leases`;
  let leaseId: string | null = null;
  let error: string | null = null;
  let warn: string | null = null;
  try {
    const unit = await db.unit.findFirst({ where: { id: str(formData, "unitId"), propertyId } });
    if (!unit) throw new Error("Choose a unit");
    const live = await db.lease.findFirst({ where: { unitId: unit.id, status: { in: ["ACTIVE", "NOTICE"] } } });
    if (live) throw new Error(`${unit.label} already has a live lease. End it or use Renew on that lease.`);
    const startDate = parseDateInput(str(formData, "startDate"));
    const endRaw = optStr(formData, "endDate");
    const endDate = endRaw ? parseDateInput(endRaw) : null;
    if (endDate && endDate <= startDate) throw new Error("End date must be after the start date");
    const rentCents = parseToCents(str(formData, "rent"));
    if (rentCents <= 0) throw new Error("Enter the monthly rent");
    const depositCents = optStr(formData, "deposit") ? parseToCents(str(formData, "deposit")) : 0;
    if (depositCents < 0) throw new Error("Deposit cannot be negative");
    const escalationBp = Math.round(Number(str(formData, "escalation") || "8") * 100);
    if (!Number.isFinite(escalationBp) || escalationBp < 0 || escalationBp > 5000) throw new Error("Escalation must be between 0% and 50%");
    const dueDay = Math.min(28, Math.max(1, Number(str(formData, "dueDay") || "1")));

    let tenantPartyId = optStr(formData, "tenantPartyId");
    if (tenantPartyId) {
      if (!(await db.party.findFirst({ where: { id: tenantPartyId, orgId: property.orgId } }))) throw new Error("Unknown tenant");
    } else {
      const name = str(formData, "newName");
      if (!name) throw new Error("Choose an existing tenant or enter the new tenant's name");
      const p = await db.party.create({
        data: {
          orgId: property.orgId,
          name,
          type: str(formData, "newType") === "COMPANY" ? "COMPANY" : "PERSON",
          email: optStr(formData, "newEmail"),
          phone: optStr(formData, "newPhone"),
          whatsapp: optStr(formData, "newPhone"),
          idNumber: optStr(formData, "newIdNumber"),
        },
      });
      tenantPartyId = p.id;
      await audit(property.orgId, viewer.user.id, "party.create", "Party", p.id, { name, via: "lease" });
    }
    const applicationId = optStr(formData, "applicationId");
    const receiveNow = formData.get("receiveDeposit") === "on";

    const lease = await db.$transaction(async (tx) => {
      const l = await tx.lease.create({
        data: { unitId: unit.id, tenantPartyId: tenantPartyId!, startDate, endDate, rentCents, depositCents, escalationBp, dueDay, status: "ACTIVE", notes: optStr(formData, "notes") },
      });
      await tx.unit.update({ where: { id: unit.id }, data: { status: "OCCUPIED" } });
      if (applicationId) {
        await tx.rentalApplication.updateMany({ where: { id: applicationId, unitId: unit.id, partyId: tenantPartyId! }, data: { status: "APPROVED" } });
      }
      if (receiveNow && depositCents > 0) await receiptDeposit({ leaseId: l.id, amountCents: depositCents, date: new Date(), userId: viewer.user.id }, tx);
      return l;
    });
    leaseId = lease.id;
    await audit(property.orgId, viewer.user.id, "lease.create", "Lease", lease.id, { unit: unit.label, rentCents, depositCents, applicationId });
    const cap = depositCapCheck(rentCents, depositCents);
    if (cap.exceeds && property.kind === "RENTAL_RESIDENTIAL") {
      warn = `The deposit is above half a month's rent (N$${(cap.capCents / 100).toFixed(2)}). Our research suggests the Rents Ordinance 1977 may cap deposits at that level: confirm with lawyer.`;
    }
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(path);
  if (error) redirect(flashUrl(path, "error", error) + "#new-lease");
  const dest = `${path}/${leaseId}`;
  redirect(warn ? flashUrl(dest, "warn", warn) : flashUrl(dest, "ok", "Lease created"));
}

type SP = Promise<Record<string, string | undefined>>;

export default async function LeasesPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: SP }) {
  const { id } = await params;
  const sp = await searchParams;
  const { property } = await staffProperty(id);
  if (!isRental(property.kind)) {
    return <Notice>Leases apply to rental properties. Owners in schemes are managed under the units and debtors tabs.</Notice>;
  }
  const showAll = sp.all === "1";
  const now = new Date();
  const [leases, units, deposits, tenants, applications] = await Promise.all([
    db.lease.findMany({
      where: { unit: { propertyId: id }, ...(showAll ? {} : { status: { not: "ENDED" } }) },
      include: { unit: true, tenant: true },
      orderBy: [{ unit: { label: "asc" } }, { startDate: "desc" }],
    }),
    db.unit.findMany({ where: { propertyId: id }, orderBy: { label: "asc" }, include: { leases: { where: { status: { in: ["ACTIVE", "NOTICE"] } }, select: { id: true } } } }),
    db.journalLine.groupBy({ by: ["leaseId"], _sum: { amountCents: true }, where: { leaseId: { not: null }, account: { propertyId: id, subtype: "DEPOSITS_HELD" } } }),
    db.party.findMany({ where: { orgId: property.orgId, isSupplier: false }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    db.rentalApplication.findMany({ where: { unit: { propertyId: id }, status: { in: ["RECEIVED", "SCREENING"] } }, select: { id: true } }),
  ]);
  const heldBy = new Map(deposits.map((d) => [d.leaseId!, -(d._sum.amountCents ?? 0)]));
  const liveLeases = leases.filter((l) => l.status === "ACTIVE" || l.status === "NOTICE");
  const rentRoll = liveLeases.reduce((s, l) => s + currentRent(l, now), 0);
  const heldTotal = [...heldBy.values()].reduce((s, v) => s + v, 0);
  const expiring = liveLeases.filter((l) => {
    const w = expiryWarning(l.endDate, now).level;
    return w !== null;
  }).length;
  const vacant = units.filter((u) => u.leases.length === 0);
  const renewedIds = new Set(leases.filter((l) => l.notes?.includes(RENEWED_MARK)).map((l) => l.id));

  // prefill from an approved application or "create lease" link
  const preUnit = sp.unit && vacant.some((u) => u.id === sp.unit) ? sp.unit : "";
  const preTenant = sp.tenant && tenants.some((t) => t.id === sp.tenant) ? sp.tenant : "";
  const preUnitRow = units.find((u) => u.id === preUnit);

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Live leases" value={liveLeases.length} hint={`${vacant.length} vacant unit${vacant.length === 1 ? "" : "s"}`} />
        <Stat label="Monthly rent roll" value={<Money cents={rentRoll} />} hint="With escalations to date" />
        <Stat label="Deposits held in trust" value={<Money cents={heldTotal} />} />
        <Stat label="Expiring within 90 days" value={expiring} tone={expiring ? "warn" : undefined} />
      </div>

      <Card
        title={showAll ? "All leases" : "Current leases"}
        actions={
          <div className="flex gap-3 text-sm">
            <Link href={`/app/properties/${id}/leases/applications`} className="text-brand-700 hover:underline">
              Applications{applications.length ? ` (${applications.length} open)` : ""}
            </Link>
            <Link href={showAll ? "?" : "?all=1"} className="text-brand-700 hover:underline">
              {showAll ? "Hide ended" : "Show ended"}
            </Link>
          </div>
        }
      >
        <Table head={["Unit", "Tenant", "Term", "Rent now", "Deposit held", "Status", ""]} empty="No leases yet. Create one for a vacant unit below.">
          {leases.map((l) => {
            const rentNow = currentRent(l, now);
            const exp = expiryWarning(l.endDate, now);
            const held = heldBy.get(l.id) ?? 0;
            const cap = depositCapCheck(l.rentCents, l.depositCents);
            return (
              <tr key={l.id}>
                <Td>
                  <Link href={`/app/properties/${id}/leases/${l.id}`} className="font-medium text-brand-700 hover:underline">
                    {l.unit.label}
                  </Link>
                </Td>
                <Td>{l.tenant.name}</Td>
                <Td className="whitespace-nowrap text-xs">
                  {fmtDate(l.startDate)} to {l.endDate ? fmtDate(l.endDate) : "month to month"}
                </Td>
                <Td right>
                  <Money cents={rentNow} />
                  {rentNow !== l.rentCents && <div className="text-xs text-neutral-500">from {(l.rentCents / 100).toFixed(2)} (+{l.escalationBp / 100}% p.a.)</div>}
                </Td>
                <Td right>
                  <Money cents={held} />
                  {held < l.depositCents && l.status !== "ENDED" && <div className="text-xs text-amber-700">agreed {(l.depositCents / 100).toFixed(2)}</div>}
                  {cap.exceeds && property.kind === "RENTAL_RESIDENTIAL" && <div className="text-xs text-amber-700">above 50% cap?</div>}
                </Td>
                <Td>
                  <div className="flex flex-wrap gap-1">
                    <StatusBadge status={l.status} />
                    {!l.signedAt && l.status !== "ENDED" && <Badge tone="amber">unsigned</Badge>}
                    {renewedIds.has(l.id) && <Badge tone="blue">renewed</Badge>}
                  </div>
                </Td>
                <Td>
                  {l.status !== "ENDED" && !renewedIds.has(l.id) && exp.level && (
                    <Badge tone={exp.level === "90" ? "amber" : "red"}>{exp.level === "EXPIRED" ? `expired ${-exp.daysLeft!}d ago` : `ends in ${exp.daysLeft}d`}</Badge>
                  )}
                </Td>
              </tr>
            );
          })}
        </Table>
      </Card>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Vacant units">
          <ul className="space-y-2 text-sm">
            {vacant.map((u) => (
              <li key={u.id} className="flex items-center justify-between gap-2">
                <span>
                  {u.label}
                  {u.marketRentCents ? (
                    <span className="text-neutral-500">
                      {" "}
                      · <Money cents={u.marketRentCents} />
                    </span>
                  ) : null}
                </span>
                <Link href={`?unit=${u.id}#new-lease`} className="text-brand-700 hover:underline">
                  Create lease
                </Link>
              </li>
            ))}
            {vacant.length === 0 && <li className="text-neutral-500">All units are let.</li>}
          </ul>
        </Card>

        <Card title="New lease" className="lg:col-span-2">
          <form id="new-lease" action={createLease} className="space-y-4">
            <input type="hidden" name="propertyId" value={id} />
            {sp.application && <input type="hidden" name="applicationId" value={sp.application} />}
            {sp.application && <Notice tone="green">Creating a lease from an approved application. The application will be marked approved.</Notice>}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Unit">
                <select name="unitId" required defaultValue={preUnit} className={inputClass}>
                  <option value="" disabled>
                    Choose a vacant unit
                  </option>
                  {vacant.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Existing tenant" hint="Or fill in a new tenant below">
                <select name="tenantPartyId" defaultValue={preTenant} className={inputClass}>
                  <option value="">New tenant</option>
                  {tenants.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <fieldset className="grid gap-3 rounded-lg border border-dashed border-neutral-300 p-3 sm:grid-cols-2">
              <legend className="px-1 text-xs text-neutral-500">New tenant (skip if chosen above)</legend>
              <input name="newName" placeholder="Full name or company" className={inputClass} />
              <select name="newType" className={inputClass} defaultValue="PERSON">
                <option value="PERSON">Person</option>
                <option value="COMPANY">Company</option>
              </select>
              <input name="newEmail" type="email" placeholder="Email" className={inputClass} />
              <input name="newPhone" placeholder="Mobile, e.g. 081 123 4567" className={inputClass} />
              <input name="newIdNumber" placeholder="ID / registration number" className={inputClass} />
            </fieldset>
            <div className="grid gap-3 sm:grid-cols-4">
              <Field label="Start date">
                <input name="startDate" type="date" required defaultValue={dateInputValue(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)))} className={inputClass} />
              </Field>
              <Field label="End date" hint="Empty = month to month">
                <input name="endDate" type="date" className={inputClass} />
              </Field>
              <Field label="Rent N$ / month">
                <input name="rent" required inputMode="decimal" defaultValue={preUnitRow?.marketRentCents ? (preUnitRow.marketRentCents / 100).toFixed(2) : ""} className={inputClass} />
              </Field>
              <Field label="Deposit N$" hint="Residential: 50% of rent cap? Confirm with lawyer">
                <input name="deposit" inputMode="decimal" defaultValue={preUnitRow?.marketRentCents ? (preUnitRow.marketRentCents / 200).toFixed(2) : ""} className={inputClass} />
              </Field>
              <Field label="Escalation % p.a.">
                <input name="escalation" type="number" step="0.1" defaultValue="8" className={inputClass} />
              </Field>
              <Field label="Rent due day">
                <input name="dueDay" type="number" min={1} max={28} defaultValue="1" className={inputClass} />
              </Field>
              <label className="flex items-end gap-2 pb-2 text-sm sm:col-span-2">
                <input type="checkbox" name="receiveDeposit" /> Deposit received now (posts Dr bank, Cr deposits held in trust)
              </label>
            </div>
            <Field label="Notes">
              <textarea name="notes" rows={2} className={inputClass} />
            </Field>
            <div className="flex gap-2">
              <Button type="submit">Create lease</Button>
              <LinkButton href={`/app/properties/${id}/leases/applications`} variant="secondary">
                From an application
              </LinkButton>
            </div>
          </form>
        </Card>
      </div>
    </div>
  );
}
