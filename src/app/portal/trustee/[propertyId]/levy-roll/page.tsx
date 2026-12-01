import { db } from "@/lib/db";
import { debtorAgeAnalysis } from "@/lib/ledger";
import { trusteeProperty } from "@/lib/portal-data";
import { sumAgeBuckets } from "@/lib/portal-access";
import { Card, Money, Table, Td } from "@/components/ui";
import { PrintButton } from "@/components/portal-client";

export const dynamic = "force-dynamic";

export default async function LevyRollPage({ params }: { params: Promise<{ propertyId: string }> }) {
  const { propertyId } = await params;
  const { property } = await trusteeProperty(propertyId);
  const [ages, owners] = await Promise.all([
    debtorAgeAnalysis(property.id),
    db.ownership.findMany({ where: { unit: { propertyId: property.id }, endDate: null }, include: { party: { select: { name: true } } } }),
  ]);
  ages.sort((a, b) => a.unit.label.localeCompare(b.unit.label, undefined, { numeric: true }));
  const ownerByUnit = new Map(owners.map((o) => [o.unitId, o]));
  const t = sumAgeBuckets(ages);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-neutral-600">Each unit&apos;s balance by age. Older amounts are the ones to follow up first.</p>
        <PrintButton />
      </div>
      <Card>
        <Table head={["Unit", "Owner", "PQ %", "Current", "30", "60", "90", "120+", "Balance"]} empty="No units.">
          {ages.map((r) => {
            const own = ownerByUnit.get(r.unit.id);
            const arrears = r.d30 + r.d60 + r.d90 + r.d120plus > 0;
            return (
              <tr key={r.unit.id} className={arrears ? "bg-amber-50/50" : ""}>
                <Td className="whitespace-nowrap font-medium">{r.unit.label}</Td>
                <Td>
                  {own?.party.name ?? "No current owner"}
                  {own?.transferStatus && <div className="text-xs text-amber-700">{own.transferStatus}</div>}
                </Td>
                <Td right>{r.unit.participationQuota.toFixed(4)}</Td>
                <Td right><Money cents={r.current} /></Td>
                <Td right><Money cents={r.d30} /></Td>
                <Td right><Money cents={r.d60} /></Td>
                <Td right><Money cents={r.d90} /></Td>
                <Td right><Money cents={r.d120plus} /></Td>
                <Td right className="font-semibold"><Money cents={r.total} /></Td>
              </tr>
            );
          })}
          {ages.length > 0 && (
            <tr className="border-t-2 border-neutral-300 font-semibold">
              <Td>Total</Td>
              <Td />
              <Td />
              <Td right><Money cents={t.current} /></Td>
              <Td right><Money cents={t.d30} /></Td>
              <Td right><Money cents={t.d60} /></Td>
              <Td right><Money cents={t.d90} /></Td>
              <Td right><Money cents={t.d120plus} /></Td>
              <Td right><Money cents={t.net} /></Td>
            </tr>
          )}
        </Table>
        <p className="mt-3 text-xs text-neutral-500">
          Bucket totals count only units that owe; the balance total is the net debtors balance after credits. Owners owe <Money cents={t.owing} /> in total.
        </p>
      </Card>
    </div>
  );
}
