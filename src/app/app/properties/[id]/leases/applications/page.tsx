import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import { Badge, Button, Card, Field, fmtDate, inputClass, Money, Notice, StatusBadge } from "@/components/ui";
import { errorMessage, Flash, flashUrl, optStr, str } from "@/components/operations-ui";

async function createApplication(formData: FormData) {
  "use server";
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const path = `/app/properties/${propertyId}/leases/applications`;
  let error: string | null = null;
  try {
    const unit = await db.unit.findFirst({ where: { id: str(formData, "unitId"), propertyId } });
    if (!unit) throw new Error("Choose a unit");
    const name = str(formData, "name");
    if (!name) throw new Error("Enter the applicant's name");
    const consent = formData.get("consent") === "on";
    const income = optStr(formData, "income");
    const party = await db.party.create({
      data: { orgId: property.orgId, name, email: optStr(formData, "email"), phone: optStr(formData, "phone"), whatsapp: optStr(formData, "phone"), idNumber: optStr(formData, "idNumber") },
    });
    const app = await db.rentalApplication.create({
      data: { unitId: unit.id, partyId: party.id, monthlyIncomeCents: income ? parseToCents(income) : null, employer: optStr(formData, "employer"), consentGiven: consent, status: "RECEIVED" },
    });
    await audit(property.orgId, viewer.user.id, "application.create", "RentalApplication", app.id, { unit: unit.label, consent });
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(path);
  redirect(error ? flashUrl(path, "error", error) : flashUrl(path, "ok", "Application captured"));
}

async function updateApplication(formData: FormData) {
  "use server";
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const path = `/app/properties/${propertyId}/leases/applications`;
  const app = await db.rentalApplication.findFirst({ where: { id: str(formData, "applicationId"), unit: { propertyId } } });
  if (!app) redirect(flashUrl(path, "error", "Application not found"));
  const action = str(formData, "action");
  if (action === "consent") {
    await db.rentalApplication.update({ where: { id: app.id }, data: { consentGiven: true } });
    await audit(property.orgId, viewer.user.id, "application.consent", "RentalApplication", app.id);
    revalidatePath(path);
    redirect(flashUrl(path, "ok", "Consent recorded. You can now screen this applicant."));
  }
  if (action === "screen") {
    if (!app.consentGiven) redirect(flashUrl(path, "error", "Record the applicant's written consent before any credit or reference checks."));
    await db.rentalApplication.update({ where: { id: app.id }, data: { screeningNotes: optStr(formData, "notes"), status: app.status === "RECEIVED" ? "SCREENING" : app.status } });
    await audit(property.orgId, viewer.user.id, "application.screen", "RentalApplication", app.id);
    revalidatePath(path);
    redirect(flashUrl(path, "ok", "Screening notes saved"));
  }
  if (action === "decline") {
    await db.rentalApplication.update({ where: { id: app.id }, data: { status: "DECLINED", screeningNotes: [app.screeningNotes, optStr(formData, "reason") ? `Declined: ${str(formData, "reason")}` : "Declined"].filter(Boolean).join("\n") } });
    await audit(property.orgId, viewer.user.id, "application.decline", "RentalApplication", app.id);
    revalidatePath(path);
    redirect(flashUrl(path, "ok", "Application declined. Let the applicant know."));
  }
  if (action === "approve") {
    if (!app.consentGiven) redirect(flashUrl(path, "error", "Record consent and screen the applicant before approving."));
    const live = await db.lease.findFirst({ where: { unitId: app.unitId, status: { in: ["ACTIVE", "NOTICE"] } } });
    if (live) redirect(flashUrl(path, "error", "That unit still has a live lease. End it first, or approve once it is vacant."));
    await audit(property.orgId, viewer.user.id, "application.approve.start", "RentalApplication", app.id);
    redirect(`/app/properties/${propertyId}/leases?unit=${app.unitId}&tenant=${app.partyId}&application=${app.id}#new-lease`);
  }
  redirect(path);
}

export default async function ApplicationsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const { property } = await staffProperty(id);
  if (property.kind !== "RENTAL_RESIDENTIAL" && property.kind !== "RENTAL_COMMERCIAL") {
    return <Notice>Rental applications apply to rental properties.</Notice>;
  }
  const [apps, units] = await Promise.all([
    db.rentalApplication.findMany({ where: { unit: { propertyId: id } }, include: { unit: true, party: true }, orderBy: { createdAt: "desc" } }),
    db.unit.findMany({ where: { propertyId: id }, orderBy: { label: "asc" } }),
  ]);
  const open = apps.filter((a) => a.status === "RECEIVED" || a.status === "SCREENING");
  const closed = apps.filter((a) => !open.includes(a));
  const hidden = (aid: string) => (
    <>
      <input type="hidden" name="propertyId" value={id} />
      <input type="hidden" name="applicationId" value={aid} />
    </>
  );

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <Link href={`/app/properties/${id}/leases`} className="text-sm text-neutral-500 hover:underline">
        ← Leases
      </Link>
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <h2 className="text-lg font-semibold">Open applications ({open.length})</h2>
          {open.length === 0 && <p className="text-sm text-neutral-500">No open applications.</p>}
          {open.map((a) => {
            const rent = a.unit.marketRentCents;
            const ratio = rent && a.monthlyIncomeCents ? rent / a.monthlyIncomeCents : null;
            return (
              <Card key={a.id}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <Link href={`/app/parties/${a.partyId}`} className="font-medium text-brand-700 hover:underline">
                      {a.party.name}
                    </Link>
                    <div className="text-sm text-neutral-600">
                      {a.unit.label} · applied {fmtDate(a.createdAt)}
                      {a.employer ? ` · ${a.employer}` : ""}
                    </div>
                    <div className="text-xs text-neutral-500">{[a.party.email, a.party.phone, a.party.idNumber].filter(Boolean).join(" · ")}</div>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <StatusBadge status={a.status} />
                    {a.consentGiven ? <Badge tone="green">consent given</Badge> : <Badge tone="red">no consent</Badge>}
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap gap-4 text-sm">
                  <span>
                    Income: {a.monthlyIncomeCents ? <Money cents={a.monthlyIncomeCents} /> : <span className="text-neutral-400">not given</span>}
                  </span>
                  {rent ? (
                    <span>
                      Asking rent: <Money cents={rent} />
                    </span>
                  ) : null}
                  {ratio !== null && <span className={ratio > 0.33 ? "text-amber-700" : "text-emerald-700"}>Rent is {(ratio * 100).toFixed(0)}% of income{ratio > 0.33 ? " (above the usual one-third guide)" : ""}</span>}
                </div>
                {!a.consentGiven ? (
                  <form action={updateApplication} className="mt-4 flex flex-wrap items-center gap-2">
                    {hidden(a.id)}
                    <p className="text-sm text-neutral-600">Get the applicant&apos;s signed consent before credit, employer or reference checks.</p>
                    <Button type="submit" name="action" value="consent" variant="secondary">
                      Record consent received
                    </Button>
                  </form>
                ) : (
                  <form action={updateApplication} className="mt-4 space-y-2">
                    {hidden(a.id)}
                    <Field label="Screening notes" hint="Credit check, employer confirmation, previous landlord reference. Keep only what is needed (data protection: confirm with lawyer).">
                      <textarea name="notes" rows={3} defaultValue={a.screeningNotes ?? ""} className={inputClass} />
                    </Field>
                    <Button type="submit" name="action" value="screen" variant="secondary">
                      Save notes
                    </Button>
                  </form>
                )}
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-neutral-100 pt-3">
                  <form action={updateApplication}>
                    {hidden(a.id)}
                    <Button type="submit" name="action" value="approve" disabled={!a.consentGiven}>
                      Approve and create lease
                    </Button>
                  </form>
                  <form action={updateApplication} className="flex gap-2">
                    {hidden(a.id)}
                    <input name="reason" placeholder="Reason (internal)" className={`${inputClass} w-44`} />
                    <Button type="submit" name="action" value="decline" variant="danger">
                      Decline
                    </Button>
                  </form>
                </div>
              </Card>
            );
          })}
          {closed.length > 0 && (
            <Card title="Decided">
              <ul className="divide-y divide-neutral-100 text-sm">
                {closed.map((a) => (
                  <li key={a.id} className="flex items-center justify-between py-2">
                    <span>
                      {a.party.name} · {a.unit.label} · {fmtDate(a.createdAt)}
                    </span>
                    <StatusBadge status={a.status} />
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>

        <Card title="New application">
          <form action={createApplication} className="space-y-3">
            <input type="hidden" name="propertyId" value={id} />
            <Field label="Unit">
              <select name="unitId" required defaultValue={units.find((u) => u.status !== "OCCUPIED")?.id ?? ""} className={inputClass}>
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label} ({u.status.toLowerCase()})
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Applicant name">
              <input name="name" required className={inputClass} />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Email">
                <input name="email" type="email" className={inputClass} />
              </Field>
              <Field label="Mobile">
                <input name="phone" className={inputClass} />
              </Field>
            </div>
            <Field label="ID number">
              <input name="idNumber" className={inputClass} />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Monthly income N$">
                <input name="income" inputMode="decimal" className={inputClass} />
              </Field>
              <Field label="Employer">
                <input name="employer" className={inputClass} />
              </Field>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="consent" className="mt-1" />
              <span>The applicant has signed consent for credit and reference checks.</span>
            </label>
            <Button type="submit">Capture application</Button>
          </form>
        </Card>
      </div>
    </div>
  );
}
