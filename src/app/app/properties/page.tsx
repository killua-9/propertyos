import Link from "next/link";
import { db } from "@/lib/db";
import { requireStaff } from "@/lib/auth";
import { Card, LinkButton, Money, PageHeader, Table, Td, propertyKindLabel } from "@/components/ui";

export default async function PropertiesPage() {
  const v = await requireStaff();
  const properties = await db.property.findMany({
    where: { orgId: v.staff.orgId },
    orderBy: { name: "asc" },
    include: { _count: { select: { units: true } } },
  });
  const arrears = await db.journalLine.groupBy({
    by: ["accountId"],
    _sum: { amountCents: true },
    where: { account: { subtype: "DEBTORS", property: { orgId: v.staff.orgId } } },
  });
  const accounts = await db.ledgerAccount.findMany({ where: { id: { in: arrears.map((a) => a.accountId) } } });
  const owedByProperty = new Map<string, number>();
  for (const a of arrears) {
    const acc = accounts.find((x) => x.id === a.accountId)!;
    owedByProperty.set(acc.propertyId, (owedByProperty.get(acc.propertyId) ?? 0) + (a._sum.amountCents ?? 0));
  }
  return (
    <div>
      <PageHeader title="Properties" subtitle={`${properties.length} properties under management`} actions={<LinkButton href="/app/properties/new">Add property</LinkButton>} />
      <Card>
        <Table head={["Name", "Type", "Town", "Units", "Debtors balance"]} empty="No properties yet. Add your first scheme or rental.">
          {properties.map((p) => (
            <tr key={p.id} className="hover:bg-neutral-50">
              <Td>
                <Link href={`/app/properties/${p.id}`} className="font-medium text-brand-700 hover:underline">
                  {p.name}
                </Link>
                <div className="text-xs text-neutral-500">{p.code}</div>
              </Td>
              <Td>{propertyKindLabel[p.kind]}</Td>
              <Td>{p.town}</Td>
              <Td>{p._count.units}</Td>
              <Td right>
                <Money cents={owedByProperty.get(p.id) ?? 0} />
              </Td>
            </tr>
          ))}
        </Table>
      </Card>
    </div>
  );
}
