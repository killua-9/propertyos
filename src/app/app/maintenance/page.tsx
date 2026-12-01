import Link from "next/link";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { ACTIVE_STATUSES, PRIORITIES, queueOrder, slaFor, slaSummary, STATUS_LABEL, WORK_ORDER_STATUSES, isStatus, isPriority } from "@/lib/maintenance";
import { Button, Card, inputClass, Money, PageHeader, Stat, StatusBadge, Table, Td, cn } from "@/components/ui";
import { PriorityBadge, SlaBadge } from "@/components/operations-ui";

type SP = Promise<{ property?: string; status?: string; priority?: string; view?: string; q?: string }>;

export default async function MaintenancePage({ searchParams }: { searchParams: SP }) {
  const v = await requireStaff();
  const sp = await searchParams;
  const status = sp.status && isStatus(sp.status) ? sp.status : undefined;
  const priority = sp.priority && isPriority(sp.priority) ? sp.priority : undefined;
  const view = sp.view === "table" ? "table" : "board";
  const q = sp.q?.trim() || undefined;

  const properties = await db.property.findMany({ where: { orgId: v.staff.orgId }, orderBy: { name: "asc" }, select: { id: true, name: true, code: true } });
  const propertyId = properties.some((p) => p.id === sp.property) ? sp.property : undefined;
  const since = new Date(Date.now() - 30 * 86_400_000);

  const workOrders = await db.workOrder.findMany({
    where: {
      property: { orgId: v.staff.orgId },
      ...(propertyId ? { propertyId } : {}),
      ...(priority ? { priority } : {}),
      ...(q ? { title: { contains: q, mode: "insensitive" as const } } : {}),
      ...(status
        ? { status }
        : { OR: [{ status: { in: ACTIVE_STATUSES } }, { status: "DONE", completedAt: { gte: since } }] }),
    },
    include: { property: { select: { id: true, name: true, code: true } }, unit: { select: { label: true } }, contractor: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  const now = new Date();
  const ordered = queueOrder(workOrders, now);
  const summary = slaSummary(workOrders, now);
  const columns = status ? [status] : [...ACTIVE_STATUSES, "DONE" as const];

  const filterHref = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const merged = { property: propertyId, status, priority, view, q, ...patch };
    for (const [k, val] of Object.entries(merged)) if (val) p.set(k, val);
    return `/app/maintenance?${p.toString()}`;
  };

  return (
    <div>
      <PageHeader title="Maintenance" subtitle="All work orders across your portfolio. Log new jobs from a property's Maintenance tab." />
      <div className="mb-6 grid grid-cols-3 gap-4">
        <Stat label="Open jobs" value={summary.open} />
        <Stat label="Overdue (SLA)" value={summary.overdue} tone={summary.overdue ? "bad" : "good"} hint="Urgent 1 day, high 3, normal 10, low 30" />
        <Stat label="Urgent" value={summary.urgent} tone={summary.urgent ? "warn" : undefined} />
      </div>

      <Card className="mb-6">
        <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6" method="get">
          <input type="hidden" name="view" value={view} />
          <select name="property" defaultValue={propertyId ?? ""} className={cn(inputClass, "lg:col-span-2")} aria-label="Property">
            <option value="">All properties</option>
            {properties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select name="status" defaultValue={status ?? ""} className={inputClass} aria-label="Status">
            <option value="">Active + done (30 days)</option>
            {WORK_ORDER_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
          <select name="priority" defaultValue={priority ?? ""} className={inputClass} aria-label="Priority">
            <option value="">Any priority</option>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p.toLowerCase()}
              </option>
            ))}
          </select>
          <input name="q" defaultValue={q} placeholder="Search title" className={inputClass} />
          <Button type="submit" variant="secondary">
            Filter
          </Button>
        </form>
        <div className="mt-3 flex gap-3 text-sm">
          <Link href={filterHref({ view: "board" })} className={view === "board" ? "font-semibold text-brand-700" : "text-neutral-600 hover:underline"}>
            Board
          </Link>
          <Link href={filterHref({ view: "table" })} className={view === "table" ? "font-semibold text-brand-700" : "text-neutral-600 hover:underline"}>
            Table
          </Link>
        </div>
      </Card>

      {view === "board" ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
          {columns.map((col) => {
            const items = ordered.filter((w) => w.status === col);
            return (
              <div key={col} className="rounded-xl bg-neutral-100 p-3">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-sm font-semibold">{STATUS_LABEL[col]}</h2>
                  <span className="text-xs text-neutral-500">{items.length}</span>
                </div>
                <div className="space-y-2">
                  {items.length === 0 && <p className="px-1 py-4 text-center text-xs text-neutral-500">Nothing here</p>}
                  {items.map((w) => {
                    const overdue = slaFor(w, now).overdue;
                    return (
                      <Link
                        key={w.id}
                        href={`/app/properties/${w.propertyId}/maintenance/${w.id}`}
                        className={cn("block rounded-lg border bg-white p-3 shadow-sm hover:border-brand-500", overdue ? "border-red-300" : "border-neutral-200")}
                      >
                        <div className="text-sm font-medium">{w.title}</div>
                        <div className="mt-1 text-xs text-neutral-500">
                          {w.property.name}
                          {w.unit ? ` · ${w.unit.label}` : ""}
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-1">
                          <PriorityBadge priority={w.priority} />
                          <SlaBadge wo={w} now={now} />
                        </div>
                        {w.contractor && <div className="mt-1 text-xs text-neutral-600">{w.contractor.name}</div>}
                      </Link>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <Card>
          <Table head={["Job", "Property", "Category", "Priority", "Status", "Contractor", "Estimate", "Age"]} empty="No work orders match these filters.">
            {ordered.map((w) => (
              <tr key={w.id}>
                <Td>
                  <Link href={`/app/properties/${w.propertyId}/maintenance/${w.id}`} className="font-medium text-brand-700 hover:underline">
                    {w.title}
                  </Link>
                  {w.unit && <div className="text-xs text-neutral-500">{w.unit.label}</div>}
                </Td>
                <Td>{w.property.name}</Td>
                <Td className="text-xs">{w.category.toLowerCase()}</Td>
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
      )}
    </div>
  );
}
