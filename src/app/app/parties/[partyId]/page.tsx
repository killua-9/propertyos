import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, hashPassword, requireStaff } from "@/lib/auth";
import { parseVetting, rolesOf, ROLE_LABEL, tempPassword, VETTING_ITEMS, vettingScore } from "@/lib/parties";
import { Badge, Button, Card, Field, fmtDate, inputClass, LinkButton, Money, StatusBadge, Table, Td } from "@/components/ui";
import { errorMessage, Flash, flashUrl, optStr, str } from "@/components/operations-ui";
import { InviteForm, type InviteState } from "@/components/operations-client";

async function loadParty(partyId: string) {
  const v = await requireStaff();
  const party = await db.party.findFirst({ where: { id: partyId, orgId: v.staff.orgId } });
  if (!party) redirect("/app/parties");
  return { v, party, path: `/app/parties/${party.id}` };
}

async function saveContact(formData: FormData) {
  "use server";
  const { v, party, path } = await loadParty(str(formData, "partyId"));
  let error: string | null = null;
  try {
    const name = str(formData, "name");
    if (!name) throw new Error("Name is required");
    const email = optStr(formData, "email");
    if (email && !/.+@.+\..+/.test(email)) throw new Error("That email address does not look right");
    const isSupplier = formData.get("isSupplier") === "on";
    const data = {
      name,
      type: str(formData, "type") === "COMPANY" ? ("COMPANY" as const) : ("PERSON" as const),
      email,
      phone: optStr(formData, "phone"),
      whatsapp: optStr(formData, "whatsapp"),
      idNumber: optStr(formData, "idNumber"),
      vatNumber: optStr(formData, "vatNumber"),
      bankName: optStr(formData, "bankName"),
      bankAccount: optStr(formData, "bankAccount"),
      bankBranch: optStr(formData, "bankBranch"),
      preferredLanguage: optStr(formData, "preferredLanguage") ?? "en",
      isSupplier,
      supplierCategory: isSupplier ? (optStr(formData, "supplierCategory")?.toUpperCase() ?? null) : party.supplierCategory,
    };
    await db.party.update({ where: { id: party.id }, data });
    const bankChanged = data.bankAccount !== party.bankAccount || data.bankName !== party.bankName;
    // bank detail changes are a classic fraud vector: always audit with old and new values
    await audit(v.staff.orgId, v.user.id, bankChanged ? "party.bank.change" : "party.update", "Party", party.id, bankChanged ? { from: { bankName: party.bankName, bankAccount: party.bankAccount }, to: { bankName: data.bankName, bankAccount: data.bankAccount } } : undefined);
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(path);
  redirect(error ? flashUrl(path, "error", error) : flashUrl(path, "ok", "Saved"));
}

async function saveVetting(formData: FormData) {
  "use server";
  const { v, party, path } = await loadParty(str(formData, "partyId"));
  const rating = Number(str(formData, "rating"));
  const snapshot = {
    checks: Object.fromEntries(VETTING_ITEMS.map((i) => [i.key, formData.get(i.key) === "on"])),
    rating: rating >= 1 && rating <= 5 ? rating : null,
    notes: str(formData, "notes"),
    vettedAt: new Date().toISOString(),
    vettedBy: v.user.name,
  };
  await audit(v.staff.orgId, v.user.id, "supplier.vet", "Party", party.id, snapshot);
  revalidatePath(path);
  redirect(flashUrl(path, "ok", "Vetting saved"));
}

async function invite(_prev: InviteState, formData: FormData): Promise<InviteState> {
  "use server";
  const v = await requireStaff();
  const party = await db.party.findFirst({ where: { id: str(formData, "partyId"), orgId: v.staff.orgId } });
  if (!party) return { ok: false, error: "Person not found" };
  if (party.userId) return { ok: false, error: "This person already has a portal login" };
  const email = party.email?.trim().toLowerCase();
  if (!email || !/.+@.+\..+/.test(email)) return { ok: false, error: "Add an email address first. It becomes their login." };
  try {
    const existing = await db.user.findUnique({ where: { email }, include: { memberships: true } });
    if (existing) {
      if (existing.memberships.length) return { ok: false, error: "That email belongs to a staff login. Use a different email for the portal." };
      await db.party.update({ where: { id: party.id }, data: { userId: existing.id } });
      await audit(v.staff.orgId, v.user.id, "party.portal.link", "Party", party.id, { userId: existing.id });
      revalidatePath(`/app/parties/${party.id}`);
      return { ok: true, email, password: null, message: `Linked to the existing login ${email}. They can sign in with their current password.` };
    }
    const password = tempPassword();
    const user = await db.user.create({ data: { email, name: party.name, phone: party.phone, passwordHash: await hashPassword(password) } });
    await db.party.update({ where: { id: party.id }, data: { userId: user.id } });
    await audit(v.staff.orgId, v.user.id, "party.portal.invite", "Party", party.id, { userId: user.id, email });
    revalidatePath(`/app/parties/${party.id}`);
    return { ok: true, email, password, message: `Portal login created for ${party.name}.` };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

export default async function PartyPage({ params, searchParams }: { params: Promise<{ partyId: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { partyId } = await params;
  const sp = await searchParams;
  const v = await requireStaff();
  const party = await db.party.findFirst({
    where: { id: partyId, orgId: v.staff.orgId },
    include: {
      user: { select: { email: true, lastLoginAt: true } },
      ownerships: { include: { unit: { include: { property: { select: { id: true, name: true } } } } }, orderBy: { startDate: "desc" } },
      leases: { include: { unit: { include: { property: { select: { id: true, name: true } } } } }, orderBy: { startDate: "desc" } },
      trusteeships: { include: { property: { select: { id: true, name: true } } }, orderBy: { startDate: "desc" } },
      landlordOf: { select: { id: true, name: true } },
      applications: { include: { unit: { include: { property: { select: { id: true, name: true } } } } } },
      workOrdersAssigned: { include: { property: { select: { id: true, name: true } } }, orderBy: { createdAt: "desc" }, take: 20 },
      invoices: { orderBy: { invoiceDate: "desc" }, take: 20, include: { property: { select: { name: true } } } },
      messages: { orderBy: { createdAt: "desc" }, take: 10 },
    },
  });
  if (!party) notFound();
  const vettingLog = party.isSupplier ? await db.auditLog.findFirst({ where: { orgId: v.staff.orgId, action: "supplier.vet", entity: "Party", entityId: party.id }, orderBy: { createdAt: "desc" } }) : null;
  const vetting = parseVetting(vettingLog?.data);
  const score = vettingScore(vetting);
  const roles = rolesOf({
    ownerships: party.ownerships.filter((o) => !o.endDate).length,
    leases: party.leases.filter((l) => l.status === "ACTIVE" || l.status === "NOTICE").length,
    trusteeships: party.trusteeships.filter((t) => !t.endDate).length,
    landlordOf: party.landlordOf.length,
    applications: party.applications.filter((a) => a.status === "RECEIVED" || a.status === "SCREENING").length,
    isSupplier: party.isSupplier,
  });
  const firstProperty = party.ownerships[0]?.unit.property.id ?? party.leases[0]?.unit.property.id ?? party.trusteeships[0]?.property.id ?? party.landlordOf[0]?.id;

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href="/app/parties" className="text-sm text-neutral-500 hover:underline">
            ← People
          </Link>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">{party.name}</h1>
          <div className="mt-2 flex flex-wrap gap-1">
            {roles.map((r) => (
              <Badge key={r}>{ROLE_LABEL[r].toLowerCase()}</Badge>
            ))}
            {party.isSupplier && <Badge tone={score.complete ? "green" : "amber"}>{`vetting ${score.done}/${score.total}`}</Badge>}
          </div>
        </div>
        <LinkButton href={`/app/messages?party=${party.id}${firstProperty ? `&property=${firstProperty}` : ""}&template=general`} variant="secondary">
          Send a message
        </LinkButton>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Contact and bank details">
            <form action={saveContact} className="grid gap-3 sm:grid-cols-2">
              <input type="hidden" name="partyId" value={party.id} />
              <Field label="Name">
                <input name="name" defaultValue={party.name} required className={inputClass} />
              </Field>
              <Field label="Type">
                <select name="type" defaultValue={party.type} className={inputClass}>
                  <option value="PERSON">Person</option>
                  <option value="COMPANY">Company / CC / trust</option>
                </select>
              </Field>
              <Field label="Email">
                <input name="email" type="email" defaultValue={party.email ?? ""} className={inputClass} />
              </Field>
              <Field label="Phone">
                <input name="phone" defaultValue={party.phone ?? ""} className={inputClass} />
              </Field>
              <Field label="WhatsApp number" hint="Used for WhatsApp messages. Falls back to phone.">
                <input name="whatsapp" defaultValue={party.whatsapp ?? ""} className={inputClass} />
              </Field>
              <Field label="Preferred language">
                <select name="preferredLanguage" defaultValue={party.preferredLanguage} className={inputClass}>
                  <option value="en">English</option>
                  <option value="af">Afrikaans</option>
                  <option value="de">German</option>
                  <option value="ng">Oshiwambo</option>
                </select>
              </Field>
              <Field label="ID / registration number">
                <input name="idNumber" defaultValue={party.idNumber ?? ""} className={inputClass} />
              </Field>
              <Field label="VAT number">
                <input name="vatNumber" defaultValue={party.vatNumber ?? ""} className={inputClass} />
              </Field>
              <Field label="Bank">
                <input name="bankName" defaultValue={party.bankName ?? ""} className={inputClass} />
              </Field>
              <Field label="Account number">
                <input name="bankAccount" defaultValue={party.bankAccount ?? ""} className={inputClass} />
              </Field>
              <Field label="Branch code">
                <input name="bankBranch" defaultValue={party.bankBranch ?? ""} className={inputClass} />
              </Field>
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="isSupplier" defaultChecked={party.isSupplier} /> Supplier / contractor
                </label>
                <input name="supplierCategory" defaultValue={party.supplierCategory ?? ""} placeholder="Trade, e.g. PLUMBING" className={inputClass} />
              </div>
              <div className="sm:col-span-2">
                <Button type="submit">Save</Button>
                {party.isSupplier && <p className="mt-2 text-xs text-neutral-500">Bank detail changes are logged. Always confirm new supplier bank details by phone before paying.</p>}
              </div>
            </form>
          </Card>

          {(party.ownerships.length > 0 || party.leases.length > 0 || party.trusteeships.length > 0 || party.landlordOf.length > 0 || party.applications.length > 0) && (
            <Card title="Links to properties">
              <ul className="space-y-2 text-sm">
                {party.ownerships.map((o) => (
                  <li key={o.id}>
                    Owner of{" "}
                    <Link href={`/app/properties/${o.unit.property.id}`} className="text-brand-700 hover:underline">
                      {o.unit.label}, {o.unit.property.name}
                    </Link>{" "}
                    <span className="text-neutral-500">
                      since {fmtDate(o.startDate)}
                      {o.endDate ? ` until ${fmtDate(o.endDate)}` : ""}
                      {o.transferStatus ? ` · ${o.transferStatus}` : ""}
                    </span>
                  </li>
                ))}
                {party.leases.map((l) => (
                  <li key={l.id}>
                    Tenant of{" "}
                    <Link href={`/app/properties/${l.unit.property.id}/leases/${l.id}`} className="text-brand-700 hover:underline">
                      {l.unit.label}, {l.unit.property.name}
                    </Link>{" "}
                    <StatusBadge status={l.status} /> <Money cents={l.rentCents} className="text-neutral-500" />
                  </li>
                ))}
                {party.trusteeships.map((t) => (
                  <li key={t.id}>
                    {t.role.toLowerCase()} of{" "}
                    <Link href={`/app/parties/trustees?property=${t.property.id}`} className="text-brand-700 hover:underline">
                      {t.property.name}
                    </Link>{" "}
                    <span className="text-neutral-500">{t.endDate ? `ended ${fmtDate(t.endDate)}` : `since ${fmtDate(t.startDate)}`}</span>
                  </li>
                ))}
                {party.landlordOf.map((p) => (
                  <li key={p.id}>
                    Landlord of{" "}
                    <Link href={`/app/properties/${p.id}`} className="text-brand-700 hover:underline">
                      {p.name}
                    </Link>
                  </li>
                ))}
                {party.applications.map((a) => (
                  <li key={a.id}>
                    Applied for{" "}
                    <Link href={`/app/properties/${a.unit.property.id}/leases/applications`} className="text-brand-700 hover:underline">
                      {a.unit.label}, {a.unit.property.name}
                    </Link>{" "}
                    <StatusBadge status={a.status} />
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {party.isSupplier && (
            <Card title="Jobs and invoices">
              <Table head={["Job", "Property", "Status", "Logged"]} empty="No jobs assigned yet.">
                {party.workOrdersAssigned.map((w) => (
                  <tr key={w.id}>
                    <Td>
                      <Link href={`/app/properties/${w.propertyId}/maintenance/${w.id}`} className="text-brand-700 hover:underline">
                        {w.title}
                      </Link>
                    </Td>
                    <Td>{w.property.name}</Td>
                    <Td>
                      <StatusBadge status={w.status} />
                    </Td>
                    <Td>{fmtDate(w.createdAt)}</Td>
                  </tr>
                ))}
              </Table>
              {party.invoices.length > 0 && (
                <div className="mt-4">
                  <Table head={["Invoice", "Property", "Amount", "Status"]}>
                    {party.invoices.map((i) => (
                      <tr key={i.id}>
                        <Td className="font-mono text-xs">{i.number}</Td>
                        <Td>{i.property.name}</Td>
                        <Td right>
                          <Money cents={i.amountCents} />
                        </Td>
                        <Td>
                          <StatusBadge status={i.status} />
                        </Td>
                      </tr>
                    ))}
                  </Table>
                </div>
              )}
            </Card>
          )}

          <Card title="Recent messages">
            <Table head={["Date", "Channel", "Subject / text", "Status"]} empty="No messages yet.">
              {party.messages.map((m) => (
                <tr key={m.id}>
                  <Td className="whitespace-nowrap">{fmtDate(m.createdAt)}</Td>
                  <Td>{m.channel.toLowerCase()}</Td>
                  <Td className="max-w-xs truncate">{m.subject ?? m.body}</Td>
                  <Td>
                    <StatusBadge status={m.status} />
                  </Td>
                </tr>
              ))}
            </Table>
          </Card>
        </div>

        <div className="space-y-6">
          <Card title="Portal access">
            {party.userId ? (
              <p className="text-sm text-neutral-600">
                Linked to login <strong>{party.user?.email}</strong>.{" "}
                {party.user?.lastLoginAt ? `Last signed in ${fmtDate(party.user.lastLoginAt)}.` : "Has not signed in yet."}
              </p>
            ) : (
              <div className="space-y-2">
                <p className="text-sm text-neutral-600">
                  Give {party.name} a login for the owner / tenant / trustee portal. Their email {party.email ? <strong>{party.email}</strong> : "(none on file)"} becomes the username.
                </p>
                <InviteForm action={invite} partyId={party.id} />
              </div>
            )}
          </Card>

          {party.isSupplier && (
            <Card title="Supplier vetting">
              <form action={saveVetting} className="space-y-3">
                <input type="hidden" name="partyId" value={party.id} />
                {VETTING_ITEMS.map((i) => (
                  <label key={i.key} className="flex items-start gap-2 text-sm">
                    <input type="checkbox" name={i.key} defaultChecked={vetting.checks[i.key]} className="mt-1" />
                    <span>{i.label}</span>
                  </label>
                ))}
                <Field label="Rating (1-5)">
                  <select name="rating" defaultValue={vetting.rating ?? ""} className={inputClass}>
                    <option value="">Not rated</option>
                    {[5, 4, 3, 2, 1].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Notes">
                  <textarea name="notes" rows={3} defaultValue={vetting.notes} className={inputClass} />
                </Field>
                <Button type="submit" variant="secondary">
                  Save vetting
                </Button>
                {vetting.vettedAt && (
                  <p className="text-xs text-neutral-500">
                    Last updated {fmtDate(vetting.vettedAt)} by {vetting.vettedBy}.
                  </p>
                )}
              </form>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
