import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit } from "@/lib/auth";
import { portalContext } from "@/lib/portal-data";
import { REQUEST_CATEGORIES, REQUEST_PRIORITIES, parseMaintenanceRequest } from "@/lib/portal-access";
import { Button, Card, Field, Notice, StatusBadge, fmtDate, inputClass } from "@/components/ui";
import { EmptyState, RequestProgress, progressLabel } from "@/components/portal-ui";

export const dynamic = "force-dynamic";

async function createRequest(formData: FormData) {
  "use server";
  // Re-derive the viewer's units on the server: never trust the unit id from the form.
  const { viewer, units } = await portalContext();
  const parsed = parseMaintenanceRequest(Object.fromEntries(formData), units);
  if (!parsed.ok) redirect(`/portal/maintenance?error=${encodeURIComponent(parsed.error)}`);
  const input = parsed.value;
  const unit = units.find((u) => u.unitId === input.unitId)!;
  const wo = await db.workOrder.create({
    data: {
      propertyId: unit.propertyId,
      unitId: unit.unitId,
      title: input.title,
      description: input.description,
      category: input.category,
      priority: input.priority,
      status: "OPEN",
      reportedById: unit.partyId,
      updates: { create: { author: viewer.user.name, body: `Reported via the portal by ${viewer.user.name} (${unit.role === "OWNER" ? "owner" : "tenant"}).` } },
    },
  });
  await audit(unit.orgId, viewer.user.id, "portal.maintenance.create", "WorkOrder", wo.id, { unitId: unit.unitId, priority: input.priority });
  revalidatePath("/portal/maintenance");
  revalidatePath("/portal");
  redirect(`/portal/maintenance?created=1#wo-${wo.id}`);
}

const categoryLabel: Record<string, string> = {
  GENERAL: "General",
  PLUMBING: "Plumbing and water",
  ELECTRICAL: "Electrical",
  GARDEN: "Garden",
  SECURITY: "Security, gates and access",
  ROOF: "Roof and leaks",
  PAINT: "Painting and walls",
};
const priorityLabel: Record<string, string> = {
  LOW: "Low: whenever convenient",
  NORMAL: "Normal",
  HIGH: "High: affects daily living",
  URGENT: "Urgent: safety risk, flooding, no water or power",
};

export default async function MaintenancePage({ searchParams }: { searchParams: Promise<{ error?: string; created?: string }> }) {
  const sp = await searchParams;
  const { viewer, units } = await portalContext();
  const workOrders = await db.workOrder.findMany({
    where: { OR: [{ reportedById: { in: viewer.partyIds } }, { unitId: { in: units.map((u) => u.unitId) } }] },
    include: { unit: true, property: { select: { name: true } }, updates: { orderBy: { createdAt: "asc" } } },
    orderBy: { createdAt: "desc" },
  });
  const open = workOrders.filter((w) => !["DONE", "CANCELLED"].includes(w.status));
  const closed = workOrders.filter((w) => ["DONE", "CANCELLED"].includes(w.status));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Maintenance</h1>
        <p className="mt-1 text-sm text-neutral-600">Report a problem and follow progress. For emergencies (fire, gas, burst pipes), call your managing agent right away as well.</p>
      </div>
      {sp.created && <Notice tone="green">Thank you. Your request has been logged and your managing agent can now see it.</Notice>}
      {sp.error && <Notice tone="red">{sp.error}</Notice>}

      {units.length > 0 ? (
        <Card title="Report a problem">
          <form action={createRequest} className="grid gap-4 md:grid-cols-2">
            <Field label="Unit">
              <select name="unitId" className={inputClass} defaultValue={units[0].unitId} required>
                {units.map((u) => (
                  <option key={`${u.unitId}-${u.role}`} value={u.unitId}>
                    {u.unitLabel}, {u.propertyName}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="What is the problem?">
              <input name="title" required minLength={3} maxLength={120} placeholder="e.g. Kitchen tap is leaking" className={inputClass} />
            </Field>
            <div className="md:col-span-2">
              <Field label="Details" hint="Where exactly, since when, and anything that helps the contractor.">
                <textarea name="description" rows={3} maxLength={4000} className={inputClass} />
              </Field>
            </div>
            <Field label="Category">
              <select name="category" className={inputClass} defaultValue="GENERAL">
                {REQUEST_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {categoryLabel[c]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="How urgent is it?">
              <select name="priority" className={inputClass} defaultValue="NORMAL">
                {REQUEST_PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {priorityLabel[p]}
                  </option>
                ))}
              </select>
            </Field>
            <div className="md:col-span-2">
              <Button type="submit" className="w-full md:w-auto">
                Send request
              </Button>
            </div>
          </form>
        </Card>
      ) : (
        <EmptyState>Your login is not linked to a unit yet, so you cannot log requests here. Please contact your managing agent.</EmptyState>
      )}

      <section>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-neutral-500">Open requests ({open.length})</h2>
        {open.length === 0 ? <EmptyState>No open requests.</EmptyState> : <div className="space-y-3">{open.map((w) => <RequestCard key={w.id} w={w} />)}</div>}
      </section>
      {closed.length > 0 && (
        <section>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-neutral-500">Completed and closed</h2>
          <div className="space-y-3">
            {closed.map((w) => (
              <RequestCard key={w.id} w={w} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

type WO = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  category: string;
  createdAt: Date;
  completedAt: Date | null;
  unit: { label: string } | null;
  property: { name: string };
  updates: { id: string; author: string; body: string; createdAt: Date }[];
};

function RequestCard({ w }: { w: WO }) {
  return (
    <Card className="scroll-mt-20">
      <div id={`wo-${w.id}`} className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-medium">{w.title}</div>
          <div className="text-xs text-neutral-500">
            {w.unit?.label ? `${w.unit.label}, ` : ""}
            {w.property.name} · {categoryLabel[w.category] ?? w.category} · logged {fmtDate(w.createdAt)}
          </div>
        </div>
        <div className="flex gap-1">
          <StatusBadge status={w.priority} />
          <StatusBadge status={w.status} />
        </div>
      </div>
      {w.description && <p className="mt-2 text-sm text-neutral-700">{w.description}</p>}
      <div className="mt-3">
        <div className="mb-1 text-xs font-medium text-neutral-600">{progressLabel(w.status)}</div>
        <RequestProgress status={w.status} />
      </div>
      <ol className="mt-4 space-y-3 border-l-2 border-neutral-200 pl-4">
        {w.updates.length === 0 && <li className="text-sm text-neutral-500">No updates yet.</li>}
        {w.updates.map((u) => (
          <li key={u.id} className="relative">
            <span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full bg-brand-500" />
            <div className="text-xs text-neutral-500">
              {fmtDate(u.createdAt)} · {u.author}
            </div>
            <div className="text-sm">{u.body}</div>
          </li>
        ))}
        {w.completedAt && (
          <li className="relative">
            <span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full bg-emerald-500" />
            <div className="text-xs text-neutral-500">{fmtDate(w.completedAt)}</div>
            <div className="text-sm">Marked as done</div>
          </li>
        )}
      </ol>
    </Card>
  );
}
