import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { generateComplianceCalendar, lastYearEnd, refreshOverdue } from "@/lib/compliance";
import { complianceScore, effectiveStatus } from "@/lib/community-report";
import { Button, Card, fmtDate, Notice, Stat, StatusBadge } from "@/components/ui";

function back(propertyId: string, msg?: string, tone: "ok" | "error" = "ok") {
  revalidatePath(`/app/properties/${propertyId}/compliance`);
  redirect(`/app/properties/${propertyId}/compliance${msg ? `?${tone}=${encodeURIComponent(msg)}` : ""}`);
}

async function calendarAction(formData: FormData) {
  "use server";
  const propertyId = String(formData.get("propertyId"));
  const { viewer, property } = await staffProperty(propertyId);
  const intent = String(formData.get("intent"));
  if (intent === "regenerate") {
    const n = await generateComplianceCalendar(propertyId);
    await refreshOverdue(propertyId);
    await audit(property.orgId, viewer.user.id, "compliance.generate", "Property", propertyId, { created: n });
    back(propertyId, n ? `${n} new item(s) added to the calendar.` : "Calendar is up to date. No new items.");
  }
  await refreshOverdue(propertyId);
  await audit(property.orgId, viewer.user.id, "compliance.refresh", "Property", propertyId);
  back(propertyId, "Overdue items refreshed.");
}

async function itemAction(formData: FormData) {
  "use server";
  const propertyId = String(formData.get("propertyId"));
  const { viewer, property } = await staffProperty(propertyId);
  const item = await db.complianceItem.findFirst({ where: { id: String(formData.get("itemId")), propertyId } });
  if (!item) back(propertyId, "Item not found", "error");
  const intent = String(formData.get("intent"));
  const notes = String(formData.get("notes") || "").trim() || null;
  if (intent === "done") {
    const dateStr = String(formData.get("completedAt") || "");
    const completedAt = dateStr ? new Date(`${dateStr}T12:00:00Z`) : new Date();
    if (Number.isNaN(completedAt.getTime())) back(propertyId, "Invalid date", "error");
    const documentId = String(formData.get("documentId") || "") || null;
    if (documentId && !(await db.document.findFirst({ where: { id: documentId, propertyId, orgId: property.orgId } }))) back(propertyId, "Unknown document", "error");
    await db.complianceItem.update({ where: { id: item!.id }, data: { status: "DONE", completedAt, notes: notes ?? item!.notes, documentId: documentId ?? item!.documentId } });
  } else if (intent === "na") {
    await db.complianceItem.update({ where: { id: item!.id }, data: { status: "NOT_APPLICABLE", notes: notes ?? item!.notes, completedAt: null } });
  } else if (intent === "reopen") {
    await db.complianceItem.update({ where: { id: item!.id }, data: { status: item!.dueDate < new Date() ? "OVERDUE" : "UPCOMING", completedAt: null } });
  }
  await audit(property.orgId, viewer.user.id, `compliance.${intent}`, "ComplianceItem", item!.id, { notes });
  back(propertyId);
}

const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;

export default async function CompliancePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ ok?: string; error?: string; show?: string }> }) {
  const { id } = await params;
  const { ok, error, show } = await searchParams;
  const { property } = await staffProperty(id);
  const scheme = property.kind === "SECTIONAL_TITLE" || property.kind === "HOA";
  const now = new Date();
  const [items, docs] = await Promise.all([
    db.complianceItem.findMany({ where: { propertyId: id }, orderBy: [{ dueDate: "asc" }, { title: "asc" }], include: { document: true } }),
    db.document.findMany({ where: { propertyId: id, orgId: property.orgId }, orderBy: { uploadedAt: "desc" }, select: { id: true, name: true } }),
  ]);
  const ye = lastYearEnd(now, property.financialYearEndMonth);
  const windowStart = new Date(Date.UTC(ye.getUTCFullYear(), ye.getUTCMonth() + 1, 1));
  const windowEnd = new Date(Date.UTC(windowStart.getUTCFullYear() + 1, windowStart.getUTCMonth(), 1));
  const months: string[] = [];
  for (let i = 0; i < 12; i++) months.push(monthKey(new Date(Date.UTC(windowStart.getUTCFullYear(), windowStart.getUTCMonth() + i, 1))));
  const inWindow = items.filter((i) => i.dueDate >= windowStart && i.dueDate < windowEnd);
  const earlierOpen = items.filter((i) => i.dueDate < windowStart && ["UPCOMING", "OVERDUE"].includes(i.status));
  const history = items.filter((i) => i.dueDate < windowStart && !["UPCOMING", "OVERDUE"].includes(i.status));
  const score = complianceScore(inWindow.concat(earlierOpen), now);
  const overdue = items.filter((i) => effectiveStatus(i, now) === "OVERDUE").length;
  const nextDue = inWindow.find((i) => i.status === "UPCOMING" && i.dueDate >= now);
  const byMonth = new Map<string, typeof items>();
  for (const i of inWindow) byMonth.set(monthKey(i.dueDate), [...(byMonth.get(monthKey(i.dueDate)) ?? []), i]);
  const thisMonth = monthKey(now);

  return (
    <div className="space-y-6">
      {ok && <Notice tone="green">{ok}</Notice>}
      {error && <Notice tone="red">{error}</Notice>}
      {!scheme && (
        <Notice>The statutory compliance calendar applies to sectional title schemes and HOAs. Rental properties have no body corporate obligations here.</Notice>
      )}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Compliance score" value={score.pct === null ? "n/a" : `${score.pct}%`} tone={score.pct === null ? undefined : score.pct >= 90 ? "good" : score.pct >= 60 ? "warn" : "bad"} hint={`${score.done} of ${score.due} due items done`} />
        <Stat label="Overdue" value={overdue} tone={overdue ? "bad" : "good"} />
        <Stat label="Next due" value={nextDue ? fmtDate(nextDue.dueDate) : "None"} hint={nextDue?.title} />
        <Stat label="Financial year" value={`FY ${ye.getUTCFullYear() + 1}`} hint={`Previous year-end ${fmtDate(ye)}`} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <form action={calendarAction} className="flex gap-2">
          <input type="hidden" name="propertyId" value={id} />
          <Button name="intent" value="regenerate" variant="secondary">
            Regenerate calendar
          </Button>
          <Button name="intent" value="refresh" variant="secondary">
            Refresh overdue
          </Button>
        </form>
        <span className="text-xs text-neutral-500">Based on the Sectional Titles Act 2 of 2009 and Rules GN 224/2014. Confirm legal references with a lawyer.</span>
      </div>

      {earlierOpen.length > 0 && (
        <Card title="Still open from previous years">
          <div className="space-y-3">
            {earlierOpen.map((i) => (
              <Item key={i.id} item={i} propertyId={id} docs={docs} now={now} />
            ))}
          </div>
        </Card>
      )}

      {items.length === 0 ? (
        <Card>
          <p className="text-sm text-neutral-600">No compliance items yet. Use “Regenerate calendar” to create this year’s statutory calendar.</p>
        </Card>
      ) : (
        <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
          {months.map((m) => {
            const list = byMonth.get(m) ?? [];
            const label = new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-NA", { month: "long", year: "numeric", timeZone: "UTC" });
            return (
              <section key={m} className={`rounded-xl border bg-white p-4 shadow-sm ${m === thisMonth ? "border-brand-500 ring-1 ring-brand-500" : "border-neutral-200"}`}>
                <h3 className="mb-3 flex items-center justify-between text-sm font-semibold">
                  {label}
                  {m === thisMonth && <span className="text-xs font-medium text-brand-700">This month</span>}
                </h3>
                {list.length === 0 ? <p className="text-xs text-neutral-400">Nothing due.</p> : <div className="space-y-3">{list.map((i) => <Item key={i.id} item={i} propertyId={id} docs={docs} now={now} />)}</div>}
              </section>
            );
          })}
        </div>
      )}

      {history.length > 0 && (
        <Card title="History">
          {show === "history" ? (
            <ul className="divide-y divide-neutral-100 text-sm">
              {history.reverse().map((i) => (
                <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span>
                    {i.title} <span className="text-xs text-neutral-500">due {fmtDate(i.dueDate)}</span>
                  </span>
                  <StatusBadge status={i.status} />
                </li>
              ))}
            </ul>
          ) : (
            <Link href="?show=history" className="text-sm text-brand-700 hover:underline">
              Show {history.length} completed items from previous years
            </Link>
          )}
        </Card>
      )}
    </div>
  );
}

function Item({
  item,
  propertyId,
  docs,
  now,
}: {
  item: { id: string; title: string; description: string | null; legalRef: string | null; dueDate: Date; status: string; completedAt: Date | null; notes: string | null; document: { id: string; name: string } | null };
  propertyId: string;
  docs: { id: string; name: string }[];
  now: Date;
}) {
  const status = effectiveStatus(item, now);
  const open = status === "UPCOMING" || status === "OVERDUE";
  return (
    <div className={`rounded-lg border p-3 text-sm ${status === "OVERDUE" ? "border-red-200 bg-red-50/40" : "border-neutral-200"}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="font-medium">{item.title}</div>
        <StatusBadge status={status === "NOT_APPLICABLE" ? "N/A" : status} />
      </div>
      <div className="mt-1 text-xs text-neutral-500">
        Due {fmtDate(item.dueDate)}
        {item.legalRef ? ` · ${item.legalRef}` : ""}
      </div>
      {item.description && <p className="mt-1 text-xs text-neutral-600">{item.description}</p>}
      {item.completedAt && <p className="mt-1 text-xs text-emerald-700">Done {fmtDate(item.completedAt)}</p>}
      {item.notes && <p className="mt-1 text-xs italic text-neutral-600">{item.notes}</p>}
      {item.document && (
        <a href={`/api/documents/${item.document.id}`} className="mt-1 block text-xs text-brand-700 hover:underline">
          📎 {item.document.name}
        </a>
      )}
      {open ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-medium text-brand-700">Update</summary>
          <form action={itemAction} className="mt-2 space-y-2">
            <input type="hidden" name="propertyId" value={propertyId} />
            <input type="hidden" name="itemId" value={item.id} />
            <label className="block text-xs">
              Completed on
              <input type="date" name="completedAt" defaultValue={now.toISOString().slice(0, 10)} className="mt-1 block w-full rounded border border-neutral-300 px-2 py-1" />
            </label>
            <label className="block text-xs">
              Evidence document
              <select name="documentId" defaultValue="" className="mt-1 block w-full rounded border border-neutral-300 px-2 py-1">
                <option value="">None</option>
                {docs.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
            <textarea name="notes" rows={2} placeholder="Notes" className="block w-full rounded border border-neutral-300 px-2 py-1 text-xs" />
            <div className="flex flex-wrap gap-2">
              <Button name="intent" value="done" className="px-2 py-1 text-xs">
                Mark done
              </Button>
              <Button name="intent" value="na" variant="secondary" className="px-2 py-1 text-xs">
                Not applicable
              </Button>
            </div>
          </form>
        </details>
      ) : (
        <form action={itemAction} className="mt-2">
          <input type="hidden" name="propertyId" value={propertyId} />
          <input type="hidden" name="itemId" value={item.id} />
          <button name="intent" value="reopen" className="text-xs text-neutral-500 hover:underline">
            Reopen
          </button>
        </form>
      )}
    </div>
  );
}
