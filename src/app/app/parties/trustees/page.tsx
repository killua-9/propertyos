import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, requireStaff, staffProperty } from "@/lib/auth";
import { TRUSTEE_ROLES, trusteeWarnings } from "@/lib/parties";
import { Badge, Button, Card, Field, fmtDate, inputClass, Notice, PageHeader, Table, Td } from "@/components/ui";
import { errorMessage, Flash, flashUrl, optStr, parseDateInput, str } from "@/components/operations-ui";

const base = "/app/parties/trustees";

async function addTrustee(formData: FormData) {
  "use server";
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const path = `${base}?property=${propertyId}`;
  let error: string | null = null;
  try {
    const party = await db.party.findFirst({ where: { id: str(formData, "partyId"), orgId: property.orgId } });
    if (!party) throw new Error("Choose a person");
    if (await db.trustee.findFirst({ where: { propertyId, partyId: party.id, endDate: null } })) throw new Error(`${party.name} is already a trustee`);
    const role = str(formData, "role");
    const t = await db.trustee.create({
      data: { propertyId, partyId: party.id, role: (TRUSTEE_ROLES as readonly string[]).includes(role) ? role : "TRUSTEE", startDate: parseDateInput(optStr(formData, "startDate"), new Date()) },
    });
    await audit(property.orgId, viewer.user.id, "trustee.add", "Trustee", t.id, { party: party.name, role });
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(base);
  redirect(error ? flashUrl(path, "error", error) : flashUrl(path, "ok", "Trustee added"));
}

async function changeTrustee(formData: FormData) {
  "use server";
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const path = `${base}?property=${propertyId}`;
  const t = await db.trustee.findFirst({ where: { id: str(formData, "trusteeId"), propertyId, endDate: null } });
  if (!t) redirect(flashUrl(path, "error", "Trustee not found"));
  if (str(formData, "action") === "remove") {
    await db.trustee.update({ where: { id: t.id }, data: { endDate: new Date() } });
    await audit(property.orgId, viewer.user.id, "trustee.remove", "Trustee", t.id);
    revalidatePath(base);
    redirect(flashUrl(path, "ok", "Trustee removed. Their history is kept."));
  }
  const role = str(formData, "role");
  if ((TRUSTEE_ROLES as readonly string[]).includes(role)) {
    await db.trustee.update({ where: { id: t.id }, data: { role } });
    await audit(property.orgId, viewer.user.id, "trustee.role", "Trustee", t.id, { role });
  }
  revalidatePath(base);
  redirect(flashUrl(path, "ok", "Role updated"));
}

export default async function TrusteesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const v = await requireStaff();
  const sp = await searchParams;
  const schemes = await db.property.findMany({ where: { orgId: v.staff.orgId, kind: { in: ["SECTIONAL_TITLE", "HOA"] } }, orderBy: { name: "asc" } });
  const property = schemes.find((p) => p.id === sp.property) ?? schemes[0];

  if (!property) {
    return (
      <div>
        <PageHeader title="Trustees" />
        <Notice>No sectional title schemes or HOAs yet. Trustees apply to those.</Notice>
      </div>
    );
  }

  const [trustees, past, owners, others] = await Promise.all([
    db.trustee.findMany({ where: { propertyId: property.id, endDate: null }, include: { party: true }, orderBy: { startDate: "asc" } }),
    db.trustee.findMany({ where: { propertyId: property.id, endDate: { not: null } }, include: { party: true }, orderBy: { endDate: "desc" }, take: 20 }),
    db.party.findMany({
      where: { orgId: v.staff.orgId, ownerships: { some: { endDate: null, unit: { propertyId: property.id } } } },
      orderBy: { name: "asc" },
      include: { ownerships: { where: { endDate: null, unit: { propertyId: property.id } }, include: { unit: { select: { label: true } } } } },
    }),
    db.party.findMany({ where: { orgId: v.staff.orgId, isSupplier: false, type: "PERSON", ownerships: { none: { endDate: null, unit: { propertyId: property.id } } } }, orderBy: { name: "asc" }, select: { id: true, name: true }, take: 300 }),
  ]);
  const ownerIds = new Set(owners.map((o) => o.id));
  const warnings = trusteeWarnings(trustees.map((t) => ({ isOwner: ownerIds.has(t.partyId) })));
  const currentIds = new Set(trustees.map((t) => t.partyId));

  return (
    <div>
      <PageHeader title="Trustees" subtitle="Who serves on each scheme's board of trustees." />
      <Flash sp={sp} />
      <form method="get" className="mb-6 flex max-w-md gap-2">
        <select name="property" defaultValue={property.id} className={inputClass} aria-label="Scheme">
          {schemes.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <Button type="submit" variant="secondary">
          Show
        </Button>
      </form>

      {warnings.length > 0 && (
        <div className="mb-6 space-y-2">
          {warnings.map((w) => (
            <Notice key={w} tone="amber">
              {w}
            </Notice>
          ))}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title={`Current trustees: ${property.name}`}>
            <Table head={["Name", "Owner?", "Since", "Role", ""]} empty="No trustees recorded.">
              {trustees.map((t) => (
                <tr key={t.id}>
                  <Td>
                    <Link href={`/app/parties/${t.partyId}`} className="font-medium text-brand-700 hover:underline">
                      {t.party.name}
                    </Link>
                    {!t.party.userId && <div className="text-xs text-amber-700">no portal login (needed to approve invoices)</div>}
                  </Td>
                  <Td>{ownerIds.has(t.partyId) ? <Badge tone="green">owner</Badge> : <Badge tone="amber">not an owner</Badge>}</Td>
                  <Td>{fmtDate(t.startDate)}</Td>
                  <Td>
                    <form action={changeTrustee} className="flex gap-1">
                      <input type="hidden" name="propertyId" value={property.id} />
                      <input type="hidden" name="trusteeId" value={t.id} />
                      <select name="role" defaultValue={t.role} className={`${inputClass} py-1 text-xs`}>
                        {TRUSTEE_ROLES.map((r) => (
                          <option key={r} value={r}>
                            {r.toLowerCase()}
                          </option>
                        ))}
                      </select>
                      <Button type="submit" name="action" value="role" variant="secondary" className="px-2 py-1 text-xs">
                        Set
                      </Button>
                    </form>
                  </Td>
                  <Td>
                    <form action={changeTrustee}>
                      <input type="hidden" name="propertyId" value={property.id} />
                      <input type="hidden" name="trusteeId" value={t.id} />
                      <Button type="submit" name="action" value="remove" variant="secondary" className="px-2 py-1 text-xs">
                        Remove
                      </Button>
                    </form>
                  </Td>
                </tr>
              ))}
            </Table>
          </Card>
          {past.length > 0 && (
            <Card title="Former trustees">
              <ul className="space-y-1 text-sm">
                {past.map((t) => (
                  <li key={t.id} className="flex justify-between">
                    <span>
                      {t.party.name} <span className="text-neutral-500">({t.role.toLowerCase()})</span>
                    </span>
                    <span className="text-neutral-500">
                      {fmtDate(t.startDate)} to {fmtDate(t.endDate)}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>

        <Card title="Add a trustee">
          <form action={addTrustee} className="space-y-3">
            <input type="hidden" name="propertyId" value={property.id} />
            <Field label="Person">
              <select name="partyId" required defaultValue="" className={inputClass}>
                <option value="" disabled>
                  Choose
                </option>
                <optgroup label="Owners in this scheme">
                  {owners
                    .filter((o) => !currentIds.has(o.id))
                    .map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name} ({o.ownerships.map((x) => x.unit.label).join(", ")})
                      </option>
                    ))}
                </optgroup>
                <optgroup label="Others (e.g. owner's spouse or nominee)">
                  {others
                    .filter((o) => !currentIds.has(o.id))
                    .map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                </optgroup>
              </select>
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Role">
                <select name="role" defaultValue="TRUSTEE" className={inputClass}>
                  {TRUSTEE_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r.toLowerCase()}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Elected on">
                <input name="startDate" type="date" className={inputClass} />
              </Field>
            </div>
            <Button type="submit">Add trustee</Button>
            <p className="text-xs text-neutral-500">
              Trustees are elected at the AGM. Our reading of the Rules (r19/r20 style): at least two trustees, with owners (or their spouses / nominees) in the majority. Confirm with lawyer.
            </p>
          </form>
        </Card>
      </div>
    </div>
  );
}
