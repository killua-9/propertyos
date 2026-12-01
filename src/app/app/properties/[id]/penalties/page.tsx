import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import { billPenalty, canBill, canWithdraw, initialPenaltyStatus, withdrawPenalty } from "@/lib/penalties";
import { Button, Card, Field, fmtDate, inputClass, Money, Notice, Stat, StatusBadge, Table, Td } from "@/components/ui";
import { errorMessage, Flash, flashUrl, str } from "@/components/operations-ui";

function isScheme(kind: string) {
  return kind === "SECTIONAL_TITLE" || kind === "HOA";
}

async function issue(formData: FormData) {
  "use server";
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const path = `/app/properties/${propertyId}/penalties`;
  let error: string | null = null;
  let ok = "";
  try {
    const unit = await db.unit.findFirst({ where: { id: str(formData, "unitId"), propertyId } });
    if (!unit) throw new Error("Choose a unit");
    const rule = str(formData, "rule");
    if (!rule) throw new Error("Give the rule reference, e.g. Conduct Rule 7: noise");
    const amount = str(formData, "amount");
    const amountCents = str(formData, "kind") === "WARNING" || !amount ? 0 : parseToCents(amount);
    const status = initialPenaltyStatus(amountCents);
    const p = await db.penalty.create({ data: { propertyId, unitId: unit.id, rule, description: str(formData, "description") || null, amountCents, status } });
    await audit(property.orgId, viewer.user.id, "penalty.issue", "Penalty", p.id, { rule, amountCents });
    ok = status === "WARNING" ? `Warning recorded for ${unit.label}` : `Fine issued to ${unit.label}. Bill it when the trustees confirm.`;
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(path);
  redirect(error ? flashUrl(path, "error", error) : flashUrl(path, "ok", ok));
}

async function act(formData: FormData) {
  "use server";
  const propertyId = str(formData, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const path = `/app/properties/${propertyId}/penalties`;
  const p = await db.penalty.findFirst({ where: { id: str(formData, "penaltyId"), propertyId } });
  if (!p) redirect(flashUrl(path, "error", "Fine not found"));
  const action = str(formData, "action");
  let error: string | null = null;
  try {
    if (action === "bill") {
      await billPenalty(p.id, viewer.user.id);
      await audit(property.orgId, viewer.user.id, "penalty.bill", "Penalty", p.id, { amountCents: p.amountCents });
    } else if (action === "withdraw") {
      await withdrawPenalty(p.id, str(formData, "reason"), viewer.user.id);
      await audit(property.orgId, viewer.user.id, "penalty.withdraw", "Penalty", p.id, { wasBilled: p.status === "BILLED" });
    }
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath(path);
  revalidatePath(`/app/properties/${propertyId}/debtors`);
  redirect(error ? flashUrl(path, "error", error) : flashUrl(path, "ok", action === "bill" ? "Fine billed to the owner's levy account" : "Withdrawn"));
}

export default async function PenaltiesPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const { property } = await staffProperty(id);
  if (!isScheme(property.kind)) {
    return <Notice>Conduct rules and fines apply to sectional title schemes and HOAs. For rentals, record lease breaches as notes on the lease.</Notice>;
  }
  const unitFilter = sp.unit;
  const [penalties, units] = await Promise.all([
    db.penalty.findMany({ where: { propertyId: id }, include: { unit: { select: { id: true, label: true } } }, orderBy: { issuedAt: "desc" } }),
    db.unit.findMany({
      where: { propertyId: id },
      orderBy: [{ sectionNumber: "asc" }, { label: "asc" }],
      include: { ownerships: { where: { endDate: null }, include: { party: { select: { name: true } } } } },
    }),
  ]);
  const shown = unitFilter ? penalties.filter((p) => p.unitId === unitFilter) : penalties;
  const byUnit = new Map<string, typeof penalties>();
  for (const p of shown) byUnit.set(p.unitId, [...(byUnit.get(p.unitId) ?? []), p]);
  const outstanding = penalties.filter((p) => p.status === "ISSUED").reduce((s, p) => s + p.amountCents, 0);
  const billed = penalties.filter((p) => p.status === "BILLED").reduce((s, p) => s + p.amountCents, 0);
  const hidden = (pid: string) => (
    <>
      <input type="hidden" name="propertyId" value={id} />
      <input type="hidden" name="penaltyId" value={pid} />
    </>
  );

  return (
    <div className="space-y-6">
      <Flash sp={sp} />
      <div className="grid grid-cols-3 gap-4">
        <Stat label="Warnings" value={penalties.filter((p) => p.status === "WARNING").length} />
        <Stat label="Fines not yet billed" value={<Money cents={outstanding} />} tone={outstanding ? "warn" : undefined} />
        <Stat label="Fines billed" value={<Money cents={billed} />} />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card
            title={unitFilter ? `History for ${units.find((u) => u.id === unitFilter)?.label ?? "unit"}` : "History by unit"}
            actions={unitFilter ? <Link href="?" className="text-sm text-brand-700 hover:underline">All units</Link> : undefined}
          >
            {byUnit.size === 0 && <p className="text-sm text-neutral-500">No warnings or fines recorded.</p>}
            <div className="space-y-6">
              {[...byUnit.entries()].map(([unitId, list]) => {
                const u = units.find((x) => x.id === unitId);
                return (
                  <div key={unitId}>
                    <div className="mb-2 flex items-baseline justify-between">
                      <Link href={`?unit=${unitId}`} className="font-medium text-brand-700 hover:underline">
                        {u?.label}
                      </Link>
                      <span className="text-xs text-neutral-500">
                        {u?.ownerships[0]?.party.name ?? "No owner"} · {list.length} record{list.length > 1 ? "s" : ""}
                      </span>
                    </div>
                    <Table head={["Date", "Rule", "Amount", "Status", ""]}>
                      {list.map((p) => (
                        <tr key={p.id}>
                          <Td className="whitespace-nowrap">{fmtDate(p.issuedAt)}</Td>
                          <Td>
                            <div className="font-medium">{p.rule}</div>
                            {p.description && <div className="whitespace-pre-line text-xs text-neutral-500">{p.description}</div>}
                          </Td>
                          <Td right>{p.amountCents ? <Money cents={p.amountCents} /> : <span className="text-neutral-400">warning</span>}</Td>
                          <Td>
                            <StatusBadge status={p.status} />
                          </Td>
                          <Td>
                            <div className="flex flex-col items-end gap-1">
                              {canBill(p) && (
                                <form action={act}>
                                  {hidden(p.id)}
                                  <Button type="submit" name="action" value="bill" className="px-2 py-1 text-xs">
                                    Bill to owner
                                  </Button>
                                </form>
                              )}
                              {canWithdraw(p) && (
                                <form action={act} className="flex gap-1">
                                  {hidden(p.id)}
                                  <input name="reason" placeholder="Reason" className={`${inputClass} w-28 px-2 py-1 text-xs`} />
                                  <Button type="submit" name="action" value="withdraw" variant="secondary" className="px-2 py-1 text-xs">
                                    {p.status === "BILLED" ? "Reverse" : "Withdraw"}
                                  </Button>
                                </form>
                              )}
                            </div>
                          </Td>
                        </tr>
                      ))}
                    </Table>
                  </div>
                );
              })}
            </div>
          </Card>
        </div>

        <Card title="Issue a warning or fine">
          <form action={issue} className="space-y-3">
            <input type="hidden" name="propertyId" value={id} />
            <Field label="Unit">
              <select name="unitId" required defaultValue={unitFilter ?? ""} className={inputClass}>
                <option value="" disabled>
                  Choose a unit
                </option>
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                    {u.ownerships[0] ? ` · ${u.ownerships[0].party.name}` : ""}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Rule reference">
              <input name="rule" required placeholder="Conduct Rule 7: noise after 22:00" className={inputClass} />
            </Field>
            <Field label="What happened">
              <textarea name="description" rows={3} className={inputClass} />
            </Field>
            <Field label="Type">
              <select name="kind" className={inputClass} defaultValue="WARNING">
                <option value="WARNING">Written warning (no amount)</option>
                <option value="FINE">Fine</option>
              </select>
            </Field>
            <Field label="Fine amount N$" hint="Ignored for warnings">
              <input name="amount" inputMode="decimal" className={inputClass} />
            </Field>
            <Button type="submit">Record</Button>
            <p className="text-xs text-neutral-500">
              Fines must be allowed by the scheme&apos;s conduct rules and imposed by the trustees after giving the owner a chance to respond. Billing posts the fine to the owner&apos;s levy account
              (Dr debtors, Cr penalty income). Confirm with lawyer before relying on a fine in collections.
            </p>
          </form>
        </Card>
      </div>
    </div>
  );
}
