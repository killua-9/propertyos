import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import { CATEGORIES, PRIORITIES, STATUS_LABEL, canTransition, isPriority, isStatus, nextStatuses, slaFor, statusChangeNote } from "@/lib/maintenance";
import { Button, Card, Field, fmtDate, inputClass, LinkButton, Money, StatusBadge, Table, Td } from "@/components/ui";
import { errorMessage, Flash, flashUrl, optStr, PriorityBadge, SlaBadge, str } from "@/components/operations-ui";

async function loadForAction(formData: FormData) {
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const wo = await db.workOrder.findFirst({ where: { id: str(formData, "workOrderId"), propertyId } });
  if (!wo) redirect(`/app/properties/${propertyId}/maintenance`);
  return { viewer, property, wo, path: `/app/properties/${propertyId}/maintenance/${wo.id}` };
}

async function changeStatus(formData: FormData) {
  "use server";
  const { viewer, property, wo, path } = await loadForAction(formData);
  const to = str(formData, "to");
  if (!isStatus(to) || !canTransition(wo.status, to)) redirect(flashUrl(path, "error", `Cannot move a job from ${wo.status} to ${to}`));
  const note = str(formData, "note");
  await db.workOrder.update({
    where: { id: wo.id },
    data: {
      status: to,
      completedAt: to === "DONE" ? new Date() : null,
      updates: { create: { author: viewer.user.name, body: statusChangeNote(wo.status, to) + (note ? ` ${note}` : "") } },
    },
  });
  await audit(property.orgId, viewer.user.id, "workorder.status", "WorkOrder", wo.id, { from: wo.status, to });
  revalidatePath(path);
  redirect(flashUrl(path, "ok", `Moved to ${STATUS_LABEL[to].toLowerCase()}`));
}

async function saveDetails(formData: FormData) {
  "use server";
  const { viewer, property, wo, path } = await loadForAction(formData);
  let error: string | null = null;
  try {
    const contractorId = optStr(formData, "contractorId");
    if (contractorId && !(await db.party.findFirst({ where: { id: contractorId, orgId: property.orgId } }))) throw new Error("Unknown contractor");
    const unitId = optStr(formData, "unitId");
    if (unitId && !(await db.unit.findFirst({ where: { id: unitId, propertyId: wo.propertyId } }))) throw new Error("Unknown unit");
    const est = optStr(formData, "estimate");
    const estimateCents = est ? parseToCents(est) : null;
    if (estimateCents !== null && estimateCents < 0) throw new Error("Estimate cannot be negative");
    const priority = str(formData, "priority");
    const category = str(formData, "category");
    const changes: string[] = [];
    if (contractorId !== wo.contractorId) {
      const c = contractorId ? await db.party.findUnique({ where: { id: contractorId }, select: { name: true } }) : null;
      changes.push(c ? `Assigned to ${c.name}.` : "Contractor removed.");
    }
    if (estimateCents !== wo.estimateCents) changes.push(estimateCents !== null ? `Estimate set to N$${(estimateCents / 100).toFixed(2)}.` : "Estimate cleared.");
    if (priority !== wo.priority && isPriority(priority)) changes.push(`Priority changed to ${priority.toLowerCase()}.`);
    await db.workOrder.update({
      where: { id: wo.id },
      data: {
        title: str(formData, "title") || wo.title,
        description: optStr(formData, "description"),
        unitId,
        contractorId,
        estimateCents,
        priority: isPriority(priority) ? priority : wo.priority,
        category: (CATEGORIES as readonly string[]).includes(category) ? category : wo.category,
        ...(changes.length ? { updates: { create: { author: viewer.user.name, body: changes.join(" ") } } } : {}),
      },
    });
    await audit(property.orgId, viewer.user.id, "workorder.update", "WorkOrder", wo.id, { contractorId, estimateCents, priority });
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(path);
  redirect(error ? flashUrl(path, "error", error) : flashUrl(path, "ok", "Saved"));
}

async function addUpdate(formData: FormData) {
  "use server";
  const { viewer, property, wo, path } = await loadForAction(formData);
  const body = str(formData, "body");
  if (!body) redirect(flashUrl(path, "error", "Write something first"));
  const u = await db.workOrderUpdate.create({ data: { workOrderId: wo.id, author: viewer.user.name, body } });
  await audit(property.orgId, viewer.user.id, "workorder.note", "WorkOrderUpdate", u.id);
  revalidatePath(path);
  redirect(path);
}

export default async function WorkOrderPage({ params, searchParams }: { params: Promise<{ id: string; workOrderId: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id, workOrderId } = await params;
  const sp = await searchParams;
  const { property } = await staffProperty(id);
  const wo = await db.workOrder.findFirst({
    where: { id: workOrderId, propertyId: id },
    include: {
      unit: true,
      contractor: true,
      reportedBy: true,
      updates: { orderBy: { createdAt: "desc" } },
      invoices: { orderBy: { invoiceDate: "desc" }, include: { supplier: { select: { name: true } } } },
    },
  });
  if (!wo) notFound();
  const [units, suppliers] = await Promise.all([
    db.unit.findMany({ where: { propertyId: id }, orderBy: [{ sectionNumber: "asc" }, { label: "asc" }], select: { id: true, label: true } }),
    db.party.findMany({ where: { orgId: property.orgId, isSupplier: true }, orderBy: { name: "asc" }, select: { id: true, name: true, supplierCategory: true } }),
  ]);
  const sla = slaFor(wo);
  const invoiced = wo.invoices.filter((i) => i.status !== "REJECTED").reduce((s, i) => s + i.amountCents, 0);
  const notifyParty = wo.reportedById;
  const notifyHref = `/app/messages?property=${id}&template=maintenance${notifyParty ? `&party=${notifyParty}` : ""}&workOrder=${wo.id}`;
  const hidden = (
    <>
      <input type="hidden" name="propertyId" value={id} />
      <input type="hidden" name="workOrderId" value={wo.id} />
    </>
  );

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href={`/app/properties/${id}/maintenance`} className="text-sm text-neutral-500 hover:underline">
            ← Maintenance
          </Link>
          <h2 className="mt-1 text-xl font-semibold">{wo.title}</h2>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-neutral-600">
            <StatusBadge status={wo.status} />
            <PriorityBadge priority={wo.priority} />
            <SlaBadge wo={wo} />
            <span>
              {wo.category.toLowerCase()} · {wo.unit ? wo.unit.label : "common property"} · logged {fmtDate(wo.createdAt)}
              {wo.reportedBy ? ` by ${wo.reportedBy.name}` : ""}
            </span>
          </div>
          {sla.overdue && <p className="mt-1 text-sm text-red-700">Past the {sla.slaDays}-day SLA for {wo.priority.toLowerCase()} jobs (due {fmtDate(sla.dueAt)}).</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <LinkButton href={notifyHref} variant="secondary">
            Send update
          </LinkButton>
          <LinkButton href={`/app/properties/${id}/invoices?workOrder=${wo.id}`} variant="secondary">
            Capture invoice
          </LinkButton>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Move job along">
            {nextStatuses(wo.status).length === 0 ? (
              <p className="text-sm text-neutral-500">No further steps.</p>
            ) : (
              <form action={changeStatus} className="space-y-3">
                {hidden}
                <Field label="Note (optional, added to the timeline)">
                  <input name="note" className={inputClass} placeholder="e.g. Quote accepted by trustees on 2 Dec" />
                </Field>
                <div className="flex flex-wrap gap-2">
                  {nextStatuses(wo.status).map((s) => (
                    <Button key={s} type="submit" name="to" value={s} variant={s === "CANCELLED" ? "danger" : s === "DONE" || s === "APPROVED" ? "primary" : "secondary"}>
                      {s === "OPEN" && wo.status === "CANCELLED" ? "Reopen" : s === "IN_PROGRESS" && wo.status === "DONE" ? "Reopen (in progress)" : STATUS_LABEL[s]}
                    </Button>
                  ))}
                </div>
                <p className="text-xs text-neutral-500">Workflow: open → getting quotes → approved → in progress → done. Contracts and spending usually need two trustees (Rules r25).</p>
              </form>
            )}
          </Card>

          <Card title="Timeline">
            <form action={addUpdate} className="mb-4 flex gap-2">
              {hidden}
              <input name="body" placeholder="Add an update, e.g. contractor on site Tuesday" className={inputClass} />
              <Button type="submit">Add</Button>
            </form>
            <ol className="space-y-3">
              {wo.updates.map((u) => (
                <li key={u.id} className="border-l-2 border-neutral-200 pl-3">
                  <div className="text-sm">{u.body}</div>
                  <div className="text-xs text-neutral-500">
                    {u.author} · {u.createdAt.toLocaleString("en-NA", { timeZone: "Africa/Windhoek", dateStyle: "medium", timeStyle: "short" })}
                  </div>
                </li>
              ))}
              {wo.updates.length === 0 && <li className="text-sm text-neutral-500">No updates yet.</li>}
            </ol>
          </Card>

          <Card title="Supplier invoices for this job" actions={<span className="text-sm text-neutral-600">Total <Money cents={invoiced} /></span>}>
            <Table head={["Number", "Supplier", "Date", "Amount", "Status"]} empty="No invoices linked yet. Use Capture invoice when the contractor bills.">
              {wo.invoices.map((i) => (
                <tr key={i.id}>
                  <Td className="font-mono text-xs">{i.number}</Td>
                  <Td>{i.supplier.name}</Td>
                  <Td>{fmtDate(i.invoiceDate)}</Td>
                  <Td right>
                    <Money cents={i.amountCents} />
                  </Td>
                  <Td>
                    <StatusBadge status={i.status} />
                  </Td>
                </tr>
              ))}
            </Table>
            {wo.estimateCents != null && invoiced > wo.estimateCents && (
              <p className="mt-3 text-sm text-amber-700">
                Invoiced amount is <Money cents={invoiced - wo.estimateCents} /> over the estimate.
              </p>
            )}
          </Card>
        </div>

        <Card title="Details">
          <form action={saveDetails} className="space-y-3">
            {hidden}
            <Field label="Title">
              <input name="title" defaultValue={wo.title} className={inputClass} />
            </Field>
            <Field label="Description">
              <textarea name="description" defaultValue={wo.description ?? ""} rows={3} className={inputClass} />
            </Field>
            <Field label="Unit">
              <select name="unitId" defaultValue={wo.unitId ?? ""} className={inputClass}>
                <option value="">Common property</option>
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                  </option>
                ))}
              </select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Category">
                <select name="category" defaultValue={wo.category} className={inputClass}>
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c.toLowerCase()}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Priority">
                <select name="priority" defaultValue={wo.priority} className={inputClass}>
                  {PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {p.toLowerCase()}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label="Contractor">
              <select name="contractorId" defaultValue={wo.contractorId ?? ""} className={inputClass}>
                <option value="">Unassigned</option>
                {suppliers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.supplierCategory ? ` (${p.supplierCategory.toLowerCase()})` : ""}
                  </option>
                ))}
              </select>
            </Field>
            {wo.contractor && (
              <p className="text-xs text-neutral-500">
                <Link href={`/app/parties/${wo.contractor.id}`} className="hover:underline">
                  {wo.contractor.name}
                </Link>
                {wo.contractor.phone ? ` · ${wo.contractor.phone}` : ""}
                {wo.contractor.email ? ` · ${wo.contractor.email}` : ""}
              </p>
            )}
            <Field label="Estimate N$">
              <input name="estimate" defaultValue={wo.estimateCents != null ? (wo.estimateCents / 100).toFixed(2) : ""} inputMode="decimal" className={inputClass} />
            </Field>
            {wo.completedAt && <p className="text-xs text-neutral-500">Completed {fmtDate(wo.completedAt)}</p>}
            <Button type="submit">Save</Button>
          </form>
        </Card>
      </div>
    </div>
  );
}
