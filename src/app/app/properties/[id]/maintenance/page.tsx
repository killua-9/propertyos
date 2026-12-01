import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import { CATEGORIES, PRIORITIES, isPriority, queueOrder, slaSummary } from "@/lib/maintenance";
import { Button, Card, Field, inputClass, Money, Stat, StatusBadge, Table, Td } from "@/components/ui";
import { errorMessage, Flash, flashUrl, optStr, PriorityBadge, SlaBadge, str } from "@/components/operations-ui";

async function createWorkOrder(formData: FormData) {
  "use server";
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const base = `/app/properties/${propertyId}/maintenance`;
  let woId: string | null = null;
  let error: string | null = null;
  try {
    const title = str(formData, "title");
    if (!title) throw new Error("Give the job a short title");
    const unitId = optStr(formData, "unitId");
    if (unitId && !(await db.unit.findFirst({ where: { id: unitId, propertyId } }))) throw new Error("Unknown unit");
    const contractorId = optStr(formData, "contractorId");
    if (contractorId && !(await db.party.findFirst({ where: { id: contractorId, orgId: property.orgId } }))) throw new Error("Unknown contractor");
    const reportedById = optStr(formData, "reportedById");
    if (reportedById && !(await db.party.findFirst({ where: { id: reportedById, orgId: property.orgId } }))) throw new Error("Unknown reporter");
    const category = str(formData, "category");
    const priority = str(formData, "priority");
    const est = optStr(formData, "estimate");
    const wo = await db.workOrder.create({
      data: {
        propertyId,
        unitId,
        title,
        description: optStr(formData, "description"),
        category: (CATEGORIES as readonly string[]).includes(category) ? category : "GENERAL",
        priority: isPriority(priority) ? priority : "NORMAL",
        status: contractorId ? "QUOTING" : "OPEN",
        contractorId,
        reportedById,
        estimateCents: est ? parseToCents(est) : null,
        updates: { create: { author: viewer.user.name, body: "Job logged." } },
      },
    });
    woId = wo.id;
    await audit(property.orgId, viewer.user.id, "workorder.create", "WorkOrder", wo.id, { title, priority });
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(base);
  if (error) redirect(flashUrl(base, "error", error));
  redirect(`${base}/${woId}`);
}

type SP = Promise<Record<string, string | undefined>>;

export default async function PropertyMaintenance({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: SP }) {
  const { id } = await params;
  const sp = await searchParams;
  const { property } = await staffProperty(id);
  const showClosed = sp.closed === "1";
  const [workOrders, units, suppliers, people] = await Promise.all([
    db.workOrder.findMany({
      where: { propertyId: id, ...(showClosed ? {} : { status: { notIn: ["DONE", "CANCELLED"] } }) },
      include: { unit: { select: { label: true } }, contractor: { select: { name: true } }, _count: { select: { invoices: true } } },
      orderBy: { createdAt: "desc" },
    }),
    db.unit.findMany({ where: { propertyId: id }, orderBy: [{ sectionNumber: "asc" }, { label: "asc" }], select: { id: true, label: true } }),
    db.party.findMany({ where: { orgId: property.orgId, isSupplier: true }, orderBy: { name: "asc" }, select: { id: true, name: true, supplierCategory: true } }),
    db.party.findMany({
      where: { orgId: property.orgId, OR: [{ ownerships: { some: { endDate: null, unit: { propertyId: id } } } }, { leases: { some: { status: { in: ["ACTIVE", "NOTICE"] }, unit: { propertyId: id } } } }] },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
  ]);
  const now = new Date();
  const list = showClosed ? workOrders : queueOrder(workOrders, now);
  const s = slaSummary(workOrders, now);

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <div className="grid grid-cols-3 gap-4">
        <Stat label="Open jobs" value={s.open} />
        <Stat label="Overdue" value={s.overdue} tone={s.overdue ? "bad" : "good"} />
        <Stat label="Urgent" value={s.urgent} tone={s.urgent ? "warn" : undefined} />
      </div>
      <div className="grid gap-6 lg:grid-cols-3">
        <Card
          title={showClosed ? "All work orders" : "Open work orders"}
          className="lg:col-span-2"
          actions={
            <Link href={showClosed ? "?" : "?closed=1"} className="text-sm text-brand-700 hover:underline">
              {showClosed ? "Hide closed" : "Show done and cancelled"}
            </Link>
          }
        >
          <Table head={["Job", "Priority", "Status", "Contractor", "Estimate", "Age"]} empty="No open work orders. Log one with the form.">
            {list.map((w) => (
              <tr key={w.id}>
                <Td>
                  <Link href={`/app/properties/${id}/maintenance/${w.id}`} className="font-medium text-brand-700 hover:underline">
                    {w.title}
                  </Link>
                  <div className="text-xs text-neutral-500">
                    {w.category.toLowerCase()}
                    {w.unit ? ` · ${w.unit.label}` : " · common property"}
                    {w._count.invoices ? ` · ${w._count.invoices} invoice${w._count.invoices > 1 ? "s" : ""}` : ""}
                  </div>
                </Td>
                <Td>
                  <PriorityBadge priority={w.priority} />
                </Td>
                <Td>
                  <StatusBadge status={w.status} />
                </Td>
                <Td>{w.contractor?.name ?? <span className="text-neutral-400">Unassigned</span>}</Td>
                <Td right>{w.estimateCents != null ? <Money cents={w.estimateCents} /> : ""}</Td>
                <Td>
                  <SlaBadge wo={w} now={now} />
                </Td>
              </tr>
            ))}
          </Table>
        </Card>

        <Card title="Log a job">
          <form action={createWorkOrder} className="space-y-3">
            <input type="hidden" name="propertyId" value={id} />
            <Field label="Title">
              <input name="title" required placeholder="Geyser leaking in Unit 4" className={inputClass} />
            </Field>
            <Field label="Description">
              <textarea name="description" rows={3} className={inputClass} />
            </Field>
            <Field label="Unit" hint="Leave empty for common property">
              <select name="unitId" className={inputClass} defaultValue="">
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
                <select name="category" className={inputClass} defaultValue="GENERAL">
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c.toLowerCase()}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Priority">
                <select name="priority" className={inputClass} defaultValue="NORMAL">
                  {PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {p.toLowerCase()}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label="Contractor" hint="Optional. Assigning one moves the job to quoting.">
              <select name="contractorId" className={inputClass} defaultValue="">
                <option value="">Not yet</option>
                {suppliers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.supplierCategory ? ` (${p.supplierCategory.toLowerCase()})` : ""}
                  </option>
                ))}
              </select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Estimate N$">
                <input name="estimate" inputMode="decimal" className={inputClass} />
              </Field>
              <Field label="Reported by">
                <select name="reportedById" className={inputClass} defaultValue="">
                  <option value="">Agent</option>
                  {people.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Button type="submit">Log job</Button>
          </form>
        </Card>
      </div>
    </div>
  );
}
