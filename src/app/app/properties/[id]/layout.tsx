import { staffProperty } from "@/lib/auth";
import { TabNav } from "@/components/nav";
import { Badge, propertyKindLabel } from "@/components/ui";

export default async function PropertyLayout({ children, params }: { children: React.ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { property } = await staffProperty(id);
  const scheme = property.kind === "SECTIONAL_TITLE" || property.kind === "HOA";
  const base = `/app/properties/${id}`;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{property.name}</h1>
        <Badge tone="blue">{propertyKindLabel[property.kind]}</Badge>
        <span className="text-sm text-neutral-500">
          {property.code} · {property.town}
          {property.schemeNumber ? ` · Scheme ${property.schemeNumber}` : ""}
        </span>
      </div>
      <TabNav
        items={[
          { href: base, label: "Overview", exact: true },
          { href: `${base}/finance`, label: "Finance" },
          { href: `${base}/debtors`, label: scheme ? "Levies and debtors" : "Rent and debtors" },
          { href: `${base}/bank`, label: "Bank" },
          { href: `${base}/invoices`, label: "Supplier invoices" },
          { href: `${base}/budget`, label: "Budget", show: scheme },
          { href: `${base}/leases`, label: "Leases", show: !scheme },
          { href: `${base}/maintenance`, label: "Maintenance" },
          { href: `${base}/compliance`, label: "Compliance" },
          { href: `${base}/meetings`, label: "Meetings", show: scheme },
          { href: `${base}/penalties`, label: "Rules and fines", show: scheme },
          { href: `${base}/documents`, label: "Documents" },
          { href: `${base}/report`, label: "Monthly report" },
        ]}
      />
      {children}
    </div>
  );
}
