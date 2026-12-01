import { db } from "@/lib/db";
import { portalContext } from "@/lib/portal-data";
import { memberPropertyIds } from "@/lib/portal-access";
import { Card, fmtDate } from "@/components/ui";
import { EmptyState } from "@/components/portal-ui";

export const dynamic = "force-dynamic";

const categoryTitle: Record<string, string> = {
  RULES: "Rules",
  MINUTES: "Meeting minutes",
  FINANCIALS: "Financial statements",
  INSURANCE: "Insurance",
  LEASE: "Lease documents",
  INVOICE: "Invoices",
  GENERAL: "General",
};

function size(bytes: number | null) {
  if (!bytes) return "";
  return bytes > 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

export default async function DocumentsPage() {
  const { viewer, units } = await portalContext();
  const propertyIds = [...new Set([...memberPropertyIds(units), ...viewer.trusteePropertyIds])];
  const unitIds = units.map((u) => u.unitId);
  // Shared documents for the property, plus documents tagged to one of the viewer's own units.
  const docs = await db.document.findMany({
    where: { visibleToOwners: true, propertyId: { in: propertyIds }, OR: [{ unitId: null }, { unitId: { in: unitIds } }] },
    include: { property: { select: { name: true } } },
    orderBy: [{ category: "asc" }, { uploadedAt: "desc" }],
  });
  const groups = new Map<string, typeof docs>();
  for (const d of docs) groups.set(d.category, [...(groups.get(d.category) ?? []), d]);
  const multipleProperties = propertyIds.length > 1;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Documents</h1>
        <p className="mt-1 text-sm text-neutral-600">Rules, minutes, financial statements and insurance shared by your managing agent.</p>
      </div>
      {docs.length === 0 && <EmptyState>No documents have been shared with you yet.</EmptyState>}
      {[...groups.entries()].map(([cat, list]) => (
        <Card key={cat} title={categoryTitle[cat] ?? cat}>
          <ul className="divide-y divide-neutral-100">
            {list.map((d) => (
              <li key={d.id}>
                <a href={`/api/documents/${d.id}`} className="flex items-center justify-between gap-3 py-3 hover:bg-neutral-50">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-brand-700">{d.name}</span>
                    <span className="text-xs text-neutral-500">
                      {multipleProperties && d.property ? `${d.property.name} · ` : ""}
                      Added {fmtDate(d.uploadedAt)}
                      {d.sizeBytes ? ` · ${size(d.sizeBytes)}` : ""}
                    </span>
                  </span>
                  <span className="shrink-0 text-sm text-neutral-500">Download</span>
                </a>
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}
