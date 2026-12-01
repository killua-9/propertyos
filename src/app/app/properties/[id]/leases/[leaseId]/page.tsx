import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import {
  compareInspections,
  currentRent,
  depositCapCheck,
  depositHeld,
  expiryWarning,
  formatInspectionRows,
  LeaseError,
  nextEscalationDate,
  parseInspectionRows,
  receiptDeposit,
  refundDeposit,
  RENEWED_MARK,
  tenantBalance,
  toInspectionItems,
  transferDeposit,
} from "@/lib/leases";
import { addressFor } from "@/lib/messaging";
import { Badge, Button, Card, Field, fmtDate, inputClass, Money, Notice, StatusBadge, Table, Td } from "@/components/ui";
import { dateInputValue, errorMessage, Flash, flashUrl, optStr, parseDateInput, str } from "@/components/operations-ui";

const SIGN_SUBJECT = "Lease for signature";

async function load(formData: FormData) {
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const lease = await db.lease.findFirst({ where: { id: str(formData, "leaseId"), unit: { propertyId } }, include: { unit: true, tenant: true } });
  if (!lease) redirect(`/app/properties/${propertyId}/leases`);
  return { viewer, property, lease, path: `/app/properties/${propertyId}/leases/${lease.id}` };
}

/** Run a lease action, then redirect back with a message. */
async function run(formData: FormData, fn: (ctx: Awaited<ReturnType<typeof load>>) => Promise<string>) {
  const ctx = await load(formData);
  let ok = "";
  let error: string | null = null;
  try {
    ok = await fn(ctx);
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(ctx.path);
  revalidatePath(`/app/properties/${ctx.property.id}/leases`);
  redirect(error ? flashUrl(ctx.path, "error", error) : ok.startsWith("/") ? ok : flashUrl(ctx.path, "ok", ok));
}

async function receiveDepositAction(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    const amountCents = parseToCents(str(formData, "amount"));
    const e = await receiptDeposit({ leaseId: lease.id, amountCents, date: parseDateInput(optStr(formData, "date"), new Date()), reference: optStr(formData, "reference") ?? undefined, userId: viewer.user.id });
    await audit(property.orgId, viewer.user.id, "lease.deposit.receipt", "Lease", lease.id, { amountCents, entryId: e.id });
    return "Deposit receipted and held in trust";
  });
}

async function sendForSignature(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    const channel = addressFor(lease.tenant, "EMAIL") ? "EMAIL" : addressFor(lease.tenant, "WHATSAPP") ? "WHATSAPP" : null;
    if (!channel) throw new Error("The tenant has no email or mobile number. Add contact details first.");
    const to = addressFor(lease.tenant, channel)!;
    const m = await db.message.create({
      data: {
        orgId: property.orgId,
        propertyId: property.id,
        partyId: lease.tenantPartyId,
        channel,
        to,
        subject: `${SIGN_SUBJECT}: ${lease.unit.label}`,
        body: `Dear ${lease.tenant.name},\n\nPlease review and sign your lease for ${lease.unit.label}, ${property.name}. You will receive a secure signing link from our e-signature provider.\n\nKind regards`,
        status: "QUEUED",
      },
    });
    await audit(property.orgId, viewer.user.id, "lease.sign.request", "Lease", lease.id, { messageId: m.id });
    return "Signature request queued. It will go out once an e-signature provider is connected.";
  });
}

async function markSigned(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    const signedAt = parseDateInput(optStr(formData, "date"), new Date());
    await db.lease.update({ where: { id: lease.id }, data: { signedAt } });
    await db.message.updateMany({
      where: { partyId: lease.tenantPartyId, propertyId: property.id, status: "QUEUED", subject: `${SIGN_SUBJECT}: ${lease.unit.label}` },
      data: { status: "SENT", sentAt: new Date(), error: "Closed: lease marked signed" },
    });
    await audit(property.orgId, viewer.user.id, "lease.signed", "Lease", lease.id, { signedAt });
    return "Lease marked as signed";
  });
}

async function giveNotice(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    if (lease.status !== "ACTIVE") throw new LeaseError("Only an active lease can be put on notice");
    const endDate = parseDateInput(str(formData, "endDate"));
    const by = str(formData, "by") === "LANDLORD" ? "landlord" : "tenant";
    const note = `Notice given by ${by} on ${new Date().toISOString().slice(0, 10)}, vacating ${endDate.toISOString().slice(0, 10)}.${optStr(formData, "reason") ? ` ${str(formData, "reason")}` : ""}`;
    await db.lease.update({ where: { id: lease.id }, data: { status: "NOTICE", endDate, notes: [lease.notes, note].filter(Boolean).join("\n") } });
    await audit(property.orgId, viewer.user.id, "lease.notice", "Lease", lease.id, { endDate, by });
    return "Notice recorded. Book the outgoing inspection before the tenant moves out.";
  });
}

async function endLease(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    if (lease.status === "ENDED") throw new LeaseError("Lease already ended");
    const endDate = parseDateInput(optStr(formData, "endDate"), new Date());
    await db.$transaction(async (tx) => {
      await tx.lease.update({ where: { id: lease.id }, data: { status: "ENDED", endDate } });
      const other = await tx.lease.count({ where: { unitId: lease.unitId, id: { not: lease.id }, status: { in: ["ACTIVE", "NOTICE"] } } });
      if (other === 0) await tx.unit.update({ where: { id: lease.unitId }, data: { status: "VACANT" } });
    });
    await audit(property.orgId, viewer.user.id, "lease.end", "Lease", lease.id, { endDate });
    return "Lease ended. Refund the deposit once the outgoing inspection is done.";
  });
}

async function renewLease(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    if (lease.status === "ENDED") throw new LeaseError("This lease has ended. Create a new lease instead.");
    if (lease.notes?.includes(RENEWED_MARK)) throw new LeaseError("This lease has already been renewed");
    const startDate = parseDateInput(str(formData, "startDate"));
    if (startDate <= lease.startDate) throw new LeaseError("The renewal must start after the current lease started");
    const endRaw = optStr(formData, "endDate");
    const endDate = endRaw ? parseDateInput(endRaw) : null;
    if (endDate && endDate <= startDate) throw new LeaseError("End date must be after the start date");
    const rentCents = parseToCents(str(formData, "rent"));
    if (rentCents <= 0) throw new LeaseError("Enter the new rent");
    const escalationBp = Math.round(Number(str(formData, "escalation") || "8") * 100);
    const dayBefore = new Date(startDate.getTime() - 86_400_000);
    const renewed = await db.$transaction(async (tx) => {
      const n = await tx.lease.create({
        data: {
          unitId: lease.unitId,
          tenantPartyId: lease.tenantPartyId,
          startDate,
          endDate,
          rentCents,
          depositCents: lease.depositCents,
          escalationBp,
          dueDay: lease.dueDay,
          status: "ACTIVE",
          notes: `Renewal of the lease that started ${lease.startDate.toISOString().slice(0, 10)}.`,
        },
      });
      await tx.lease.update({
        where: { id: lease.id },
        data: {
          endDate: dayBefore,
          status: startDate <= new Date() ? "ENDED" : lease.status,
          notes: [lease.notes, `${RENEWED_MARK} Renewed from ${startDate.toISOString().slice(0, 10)} at N$${(rentCents / 100).toFixed(2)}.`].filter(Boolean).join("\n"),
        },
      });
      await transferDeposit(lease.id, n.id, viewer.user.id, tx);
      return n;
    });
    await audit(property.orgId, viewer.user.id, "lease.renew", "Lease", renewed.id, { from: lease.id, rentCents });
    return flashUrl(`/app/properties/${property.id}/leases/${renewed.id}`, "ok", "Renewal created and deposit carried over. Send it for signature.");
  });
}

async function refundDepositAction(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    const damages = str(formData, "damages")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const i = line.lastIndexOf("|");
        if (i < 0) throw new LeaseError(`Write deductions as "Description | amount": ${line}`);
        return { description: line.slice(0, i).trim(), amountCents: parseToCents(line.slice(i + 1)) };
      });
    const arrears = optStr(formData, "arrears");
    const r = await refundDeposit({
      leaseId: lease.id,
      damages,
      arrearsDeductionCents: arrears ? parseToCents(arrears) : 0,
      date: parseDateInput(optStr(formData, "date"), new Date()),
      userId: viewer.user.id,
    });
    await audit(property.orgId, viewer.user.id, "lease.deposit.refund", "Lease", lease.id, { ...r.plan, chargeEntry: r.charge?.id, settlementEntry: r.settlement.id });
    return `Deposit settled: N$${(r.plan.deductionsCents / 100).toFixed(2)} deducted, N$${(r.plan.refundCents / 100).toFixed(2)} to refund to the tenant.`;
  });
}

async function addInspection(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    const type = str(formData, "type");
    if (!["INGOING", "OUTGOING", "ROUTINE"].includes(type)) throw new LeaseError("Choose the inspection type");
    const items = parseInspectionRows(str(formData, "rows"));
    const i = await db.inspection.create({
      data: { leaseId: lease.id, type, date: parseDateInput(optStr(formData, "date"), new Date()), inspector: optStr(formData, "inspector") ?? viewer.user.name, items, notes: optStr(formData, "notes") },
    });
    await audit(property.orgId, viewer.user.id, "inspection.create", "Inspection", i.id, { type, rows: items.length });
    return `${type.toLowerCase()} inspection saved with ${items.length} items`;
  });
}

async function saveNotes(formData: FormData) {
  "use server";
  await run(formData, async ({ viewer, property, lease }) => {
    await db.lease.update({ where: { id: lease.id }, data: { notes: optStr(formData, "notes") } });
    await audit(property.orgId, viewer.user.id, "lease.notes", "Lease", lease.id);
    return "Notes saved";
  });
}

const DEFAULT_ROWS = ["Kitchen | Stove | Good", "Kitchen | Sink and taps | Good", "Bathroom | Shower | Good", "Bathroom | Toilet | Good", "Bedroom | Walls | Good", "Lounge | Floors | Good", "General | Keys and remotes | Good"].join("\n");

export default async function LeasePage({ params, searchParams }: { params: Promise<{ id: string; leaseId: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id, leaseId } = await params;
  const sp = await searchParams;
  const { property } = await staffProperty(id);
  const lease = await db.lease.findFirst({
    where: { id: leaseId, unit: { propertyId: id } },
    include: { unit: true, tenant: true, inspections: { orderBy: { date: "desc" } } },
  });
  if (!lease) notFound();
  const now = new Date();
  const [held, balance, signMsg, depositLines] = await Promise.all([
    depositHeld(lease.id),
    tenantBalance(lease.unitId, lease.tenantPartyId),
    db.message.findFirst({ where: { partyId: lease.tenantPartyId, propertyId: id, subject: `${SIGN_SUBJECT}: ${lease.unit.label}` }, orderBy: { createdAt: "desc" } }),
    db.journalLine.findMany({ where: { leaseId: lease.id, account: { subtype: "DEPOSITS_HELD" } }, include: { entry: true }, orderBy: { entry: { date: "asc" } } }),
  ]);
  const rentNow = currentRent(lease, now);
  const exp = expiryWarning(lease.endDate, now);
  const cap = depositCapCheck(lease.rentCents, lease.depositCents);
  const renewed = lease.notes?.includes(RENEWED_MARK);
  const ingoing = lease.inspections.find((i) => i.type === "INGOING");
  const outgoing = lease.inspections.find((i) => i.type === "OUTGOING");
  const comparison = ingoing && outgoing ? compareInspections(toInspectionItems(ingoing.items), toInspectionItems(outgoing.items)) : null;
  const worse = comparison?.filter((r) => r.change === "WORSE" || r.change === "MISSING") ?? [];
  const live = lease.status === "ACTIVE" || lease.status === "NOTICE";
  const hidden = (
    <>
      <input type="hidden" name="propertyId" value={id} />
      <input type="hidden" name="leaseId" value={lease.id} />
    </>
  );
  const defaultRenewStart = lease.endDate ? new Date(lease.endDate.getTime() + 86_400_000) : now;
  const signPending = signMsg?.status === "QUEUED" && !lease.signedAt;

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <div>
        <Link href={`/app/properties/${id}/leases`} className="text-sm text-neutral-500 hover:underline">
          ← Leases
        </Link>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <h2 className="text-xl font-semibold">
            {lease.unit.label}: {lease.tenant.name}
          </h2>
          <StatusBadge status={lease.status} />
          {renewed && <Badge tone="blue">renewed</Badge>}
          {lease.signedAt ? <Badge tone="green">signed {fmtDate(lease.signedAt)}</Badge> : signPending ? <Badge tone="amber">signature pending</Badge> : <Badge tone="amber">unsigned</Badge>}
          {live && !renewed && exp.level && <Badge tone={exp.level === "90" ? "amber" : "red"}>{exp.level === "EXPIRED" ? "past end date" : `ends in ${exp.daysLeft} days`}</Badge>}
        </div>
        <p className="mt-1 text-sm text-neutral-600">
          {fmtDate(lease.startDate)} to {lease.endDate ? fmtDate(lease.endDate) : "month to month"} · rent due on day {lease.dueDay} ·{" "}
          <Link href={`/app/parties/${lease.tenantPartyId}`} className="text-brand-700 hover:underline">
            tenant details
          </Link>
          {" · "}
          <Link href={`/app/properties/${id}/debtors/${lease.unitId}`} className="text-brand-700 hover:underline">
            statement
          </Link>
        </p>
      </div>

      {live && !renewed && (exp.level === "30" || exp.level === "60" || exp.level === "EXPIRED") && (
        <Notice tone="amber">This lease {exp.level === "EXPIRED" ? "has passed its end date" : `ends in ${exp.daysLeft} days`}. Renew it, give notice, or let it continue month to month.</Notice>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <Card title="Rent">
          <div className="text-2xl font-semibold">
            <Money cents={rentNow} />
          </div>
          <p className="mt-1 text-xs text-neutral-500">
            Base <Money cents={lease.rentCents} /> escalating {lease.escalationBp / 100}% on each anniversary. Next escalation {fmtDate(nextEscalationDate(lease.startDate, now))} to{" "}
            <Money cents={Math.round((rentNow * (10_000 + lease.escalationBp)) / 10_000)} />.
          </p>
        </Card>
        <Card title="Deposit held in trust">
          <div className="text-2xl font-semibold">
            <Money cents={held} />
          </div>
          <p className="mt-1 text-xs text-neutral-500">
            Agreed <Money cents={lease.depositCents} />
            {held < lease.depositCents && live ? ". Not fully received yet." : "."}
          </p>
          {cap.exceeds && property.kind === "RENTAL_RESIDENTIAL" && (
            <p className="mt-1 text-xs text-amber-700">
              Above half a month&apos;s rent (<Money cents={cap.capCents} />). Our research suggests the Rents Ordinance 1977 caps deposits at that: confirm with lawyer.
            </p>
          )}
        </Card>
        <Card title="Tenant balance">
          <div className={`text-2xl font-semibold ${balance > 0 ? "text-amber-700" : ""}`}>
            <Money cents={balance} />
          </div>
          <p className="mt-1 text-xs text-neutral-500">{balance > 0 ? "Owing on the rent account" : balance < 0 ? "In credit" : "Up to date"}</p>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Inspections">
            {comparison && (
              <div className="mb-6">
                <h3 className="mb-2 text-sm font-semibold">
                  Ingoing ({fmtDate(ingoing!.date)}) vs outgoing ({fmtDate(outgoing!.date)})
                  {worse.length > 0 && <span className="ml-2 text-red-700">{worse.length} item{worse.length > 1 ? "s" : ""} worse or missing</span>}
                </h3>
                <Table head={["Room", "Item", "Ingoing", "Outgoing", ""]}>
                  {comparison.map((r, i) => (
                    <tr key={i} className={r.change === "WORSE" || r.change === "MISSING" ? "bg-red-50" : ""}>
                      <Td>{r.room}</Td>
                      <Td>{r.item}</Td>
                      <Td>
                        {r.ingoing?.condition ?? "-"}
                        {r.ingoing?.notes && <div className="text-xs text-neutral-500">{r.ingoing.notes}</div>}
                      </Td>
                      <Td>
                        {r.outgoing?.condition ?? "-"}
                        {r.outgoing?.notes && <div className="text-xs text-neutral-500">{r.outgoing.notes}</div>}
                      </Td>
                      <Td>
                        <Badge tone={r.change === "WORSE" || r.change === "MISSING" ? "red" : r.change === "SAME" ? "gray" : r.change === "BETTER" ? "green" : "amber"}>{r.change.toLowerCase()}</Badge>
                      </Td>
                    </tr>
                  ))}
                </Table>
                <p className="mt-2 text-xs text-neutral-500">Fair wear and tear cannot be deducted from the deposit. Use this comparison to support deductions.</p>
              </div>
            )}
            <div className="space-y-4">
              {lease.inspections.map((ins) => (
                <details key={ins.id} className="rounded-lg border border-neutral-200 p-3">
                  <summary className="cursor-pointer text-sm font-medium">
                    {ins.type.toLowerCase()} · {fmtDate(ins.date)}
                    {ins.inspector ? ` · ${ins.inspector}` : ""} · {toInspectionItems(ins.items).length} items
                  </summary>
                  <div className="mt-3">
                    <Table head={["Room", "Item", "Condition", "Notes"]}>
                      {toInspectionItems(ins.items).map((it, i) => (
                        <tr key={i}>
                          <Td>{it.room}</Td>
                          <Td>{it.item}</Td>
                          <Td>{it.condition}</Td>
                          <Td className="text-xs text-neutral-600">{it.notes}</Td>
                        </tr>
                      ))}
                    </Table>
                    {ins.notes && <p className="mt-2 text-sm text-neutral-600">{ins.notes}</p>}
                  </div>
                </details>
              ))}
              {lease.inspections.length === 0 && <p className="text-sm text-neutral-500">No inspections yet. Do an ingoing inspection with the tenant before they move in.</p>}
            </div>
            <form action={addInspection} className="mt-6 space-y-3 border-t border-neutral-200 pt-4">
              {hidden}
              <h3 className="text-sm font-semibold">Record an inspection</h3>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Type">
                  <select name="type" defaultValue={ingoing ? (lease.status === "ACTIVE" ? "ROUTINE" : "OUTGOING") : "INGOING"} className={inputClass}>
                    <option value="INGOING">Ingoing</option>
                    <option value="ROUTINE">Routine</option>
                    <option value="OUTGOING">Outgoing</option>
                  </select>
                </Field>
                <Field label="Date">
                  <input name="date" type="date" defaultValue={dateInputValue(now)} className={inputClass} />
                </Field>
                <Field label="Inspector">
                  <input name="inspector" className={inputClass} />
                </Field>
              </div>
              <Field label="Rows: Room | Item | Condition | Notes" hint="One per line. Conditions: Excellent, Good, Fair, Poor, Damaged, Missing. Prefilled from the ingoing inspection when there is one.">
                <textarea name="rows" rows={8} defaultValue={ingoing ? formatInspectionRows(toInspectionItems(ingoing.items)) : DEFAULT_ROWS} className={`${inputClass} font-mono text-xs`} />
              </Field>
              <Field label="General notes">
                <input name="notes" className={inputClass} />
              </Field>
              <Button type="submit">Save inspection</Button>
            </form>
          </Card>

          <Card title="Deposit ledger">
            <Table head={["Date", "Description", "Amount"]} empty="No deposit movements yet.">
              {depositLines.map((l) => (
                <tr key={l.id}>
                  <Td>{fmtDate(l.entry.date)}</Td>
                  <Td>{l.memo ?? l.entry.description}</Td>
                  <Td right>
                    <Money cents={-l.amountCents} />
                  </Td>
                </tr>
              ))}
            </Table>
          </Card>

          <Card title="Notes">
            <form action={saveNotes} className="space-y-2">
              {hidden}
              <textarea name="notes" rows={4} defaultValue={lease.notes ?? ""} className={inputClass} />
              <Button type="submit" variant="secondary">
                Save notes
              </Button>
            </form>
          </Card>
        </div>

        <div className="space-y-6">
          {live && (
            <Card title="Signature">
              {lease.signedAt ? (
                <p className="text-sm text-neutral-600">Signed on {fmtDate(lease.signedAt)}.</p>
              ) : (
                <div className="space-y-3">
                  {signPending && <p className="text-sm text-amber-700">Signature request queued on {fmtDate(signMsg!.createdAt)} (waiting for the e-signature integration).</p>}
                  <form action={sendForSignature}>
                    {hidden}
                    <Button type="submit" variant="secondary">
                      {signPending ? "Send again" : "Send for signature"}
                    </Button>
                  </form>
                  <form action={markSigned} className="flex gap-2">
                    {hidden}
                    <input name="date" type="date" defaultValue={dateInputValue(now)} className={inputClass} />
                    <Button type="submit">Mark signed</Button>
                  </form>
                </div>
              )}
            </Card>
          )}

          {live && held < lease.depositCents && (
            <Card title="Receive deposit">
              <form action={receiveDepositAction} className="space-y-3">
                {hidden}
                <Field label="Amount N$">
                  <input name="amount" required defaultValue={((lease.depositCents - held) / 100).toFixed(2)} className={inputClass} />
                </Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Date">
                    <input name="date" type="date" defaultValue={dateInputValue(now)} className={inputClass} />
                  </Field>
                  <Field label="Reference">
                    <input name="reference" defaultValue={lease.unit.paymentReference} className={inputClass} />
                  </Field>
                </div>
                <Button type="submit">Receipt deposit</Button>
                <p className="text-xs text-neutral-500">Dr bank, Cr tenant deposits held in trust. Keep deposits in a trust account (confirm interest rules with lawyer).</p>
              </form>
            </Card>
          )}

          {live && !renewed && (
            <Card title="Renew">
              <form action={renewLease} className="space-y-3">
                {hidden}
                <div className="grid grid-cols-2 gap-2">
                  <Field label="New start">
                    <input name="startDate" type="date" required defaultValue={dateInputValue(defaultRenewStart)} className={inputClass} />
                  </Field>
                  <Field label="New end">
                    <input name="endDate" type="date" defaultValue={dateInputValue(new Date(Date.UTC(defaultRenewStart.getUTCFullYear() + 1, defaultRenewStart.getUTCMonth(), defaultRenewStart.getUTCDate() - 1)))} className={inputClass} />
                  </Field>
                  <Field label="New rent N$">
                    <input name="rent" required defaultValue={(Math.round((rentNow * (10_000 + lease.escalationBp)) / 10_000) / 100).toFixed(2)} className={inputClass} />
                  </Field>
                  <Field label="Escalation %">
                    <input name="escalation" type="number" step="0.1" defaultValue={lease.escalationBp / 100} className={inputClass} />
                  </Field>
                </div>
                <Button type="submit">Create renewal</Button>
                <p className="text-xs text-neutral-500">Creates a new lease from the new start date and carries the deposit over. The current lease runs until the day before.</p>
              </form>
            </Card>
          )}

          {lease.status === "ACTIVE" && (
            <Card title="Give notice">
              <form action={giveNotice} className="space-y-3">
                {hidden}
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Notice by">
                    <select name="by" className={inputClass}>
                      <option value="TENANT">Tenant</option>
                      <option value="LANDLORD">Landlord</option>
                    </select>
                  </Field>
                  <Field label="Vacating on">
                    <input name="endDate" type="date" required defaultValue={dateInputValue(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 0)))} className={inputClass} />
                  </Field>
                </div>
                <Field label="Reason">
                  <input name="reason" className={inputClass} />
                </Field>
                <Button type="submit" variant="secondary">
                  Record notice
                </Button>
                <p className="text-xs text-neutral-500">Check the notice period in the lease (usually one calendar month for month-to-month). Confirm with lawyer for landlord-initiated termination.</p>
              </form>
            </Card>
          )}

          {live && (
            <Card title="End lease">
              <form action={endLease} className="space-y-3">
                {hidden}
                <Field label="Final day">
                  <input name="endDate" type="date" defaultValue={dateInputValue(lease.endDate ?? now)} className={inputClass} />
                </Field>
                <Button type="submit" variant="danger">
                  End lease
                </Button>
                <p className="text-xs text-neutral-500">Stops rent billing after this date and marks the unit vacant.</p>
              </form>
            </Card>
          )}

          {(lease.status === "NOTICE" || lease.status === "ENDED") && held > 0 && (
            <Card title="Refund deposit">
              <form action={refundDepositAction} className="space-y-3">
                {hidden}
                <Field label="Deductions for damage / cleaning" hint='One per line: "Description | amount". Billed to the tenant, then settled from the deposit.'>
                  <textarea
                    name="damages"
                    rows={3}
                    placeholder={worse.length ? worse.map((r) => `${r.room} ${r.item.toLowerCase()} | 0.00`).join("\n") : "Carpet cleaning | 450.00"}
                    className={`${inputClass} font-mono text-xs`}
                  />
                </Field>
                <Field label="Arrears to deduct N$" hint={`Tenant owes ${(Math.max(0, balance) / 100).toFixed(2)}`}>
                  <input name="arrears" defaultValue={(Math.min(Math.max(0, balance), held) / 100).toFixed(2)} className={inputClass} />
                </Field>
                <Field label="Date">
                  <input name="date" type="date" defaultValue={dateInputValue(now)} className={inputClass} />
                </Field>
                <Button type="submit">Settle deposit</Button>
                <p className="text-xs text-neutral-500">
                  Posts Dr deposits held <Money cents={held} />, Cr debtors for deductions, Cr bank for the refund. Pay the refund to the tenant from the trust account. Refund timelines: confirm with lawyer.
                </p>
              </form>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
