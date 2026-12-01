import Link from "next/link";
import { trusteeProperty } from "@/lib/portal-data";
import { TabNav } from "@/components/nav";
import { Badge, propertyKindLabel } from "@/components/ui";

export default async function TrusteePropertyLayout({ children, params }: { children: React.ReactNode; params: Promise<{ propertyId: string }> }) {
  const { propertyId } = await params;
  const { property } = await trusteeProperty(propertyId);
  const base = `/portal/trustee/${property.id}`;
  return (
    <div>
      <Link href="/portal/trustee" className="text-sm text-brand-700 hover:underline">
        All my schemes
      </Link>
      <div className="mb-3 mt-1 flex flex-wrap items-center gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">{property.name}</h1>
        <Badge tone="blue">{propertyKindLabel[property.kind]}</Badge>
      </div>
      <TabNav
        items={[
          { href: base, label: "Overview", exact: true },
          { href: `${base}/levy-roll`, label: "Levy roll" },
          { href: `${base}/invoices`, label: "Invoices to approve" },
        ]}
      />
      {children}
    </div>
  );
}
