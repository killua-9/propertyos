import Link from "next/link";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { ageItems, currentDebtor, unitStatement } from "@/lib/ledger";
import { BillingError, receiptPayment } from "@/lib/billing";
import { parseToCents } from "@/lib/money";
import { endOfDay, financialYearBounds, financialYearOf, parseDateInput, toDateInput } from "@/lib/finance";
import { formString, runAction } from "@/lib/finance-actions";
import { Card, Field, inputClass, LinkButton, Money, Table, Td, fmtDate } from "@/components/ui";
import { AGE_HEADS, AgeCells, FlashNotice, sourceLabel, sp, type SearchParams } from "@/components/finance-ui";
import { PrintButton, SubmitButton } from "@/components/finance-client";

async function recordReceipt(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const unitId = formString(fd, "unitId");
  const { viewer, property } = await staffProperty(propertyId);
  await runAction(`/app/properties/${propertyId}/debtors/${unitId}`, async () => {
    const unit = await db.unit.findFirst({ where: { id: unitId, propertyId } });
    if (!unit) throw new BillingError("Unit not found");
    let amountCents: number;
    try {
      amountCents = parseToCents(formString(fd, "amount"));
    } catch {
      throw new BillingError("Enter the amount received in N$");
    }
    let date: Date;
    try {
      date = parseDateInput(formString(fd, "date"));
    } catch {
      throw new BillingError("Enter a valid date");
    }
    if (date.getTime() > Date.now() + 86_400_000) throw new BillingError("The receipt date cannot be in the future");
    const method = formString(fd, "method") || "EFT";
    const reference = formString(fd, "reference") || unit.paymentReference;
    const entry = await receiptPayment({
      propertyId,
      unitId,
      amountCents,
      date,
      reference,
      description: `${method} received${formString(fd, "note") ? `: ${formString(fd, "note")}` : ""}`.slice(0, 200),
      userId: viewer.user.id,
    });
    await audit(property.orgId, viewer.user.id, "receipt.manual", "JournalEntry", entry.id, { unitId, amountCents, method, reference });
    return `Receipt of ${(amountCents / 100).toFixed(2)} recorded. If this money also appears on a bank statement, link it on the Bank page so it is not posted twice.`;
  });
}

export default async function UnitStatementPage({ params, searchParams }: { params: Promise<{ id: string; unitId: string }>; searchParams: Promise<SearchParams> }) {
  const { id, unitId } = await params;
  const query = await searchParams;
  const { property, viewer } = await staffProperty(id);
  const unit = await db.unit.findFirst({
    where: { id: unitId, propertyId: id },
    include: { ownerships: { include: { party: true }, orderBy: { startDate: "desc" } }, leases: { include: { tenant: true }, orderBy: { startDate: "desc" } } },
  });
  if (!unit) redirect(`/app/properties/${id}/debtors`);
  const scheme = property.kind === "SECTIONAL_TITLE" || property.kind === "HOA";
  const printView = sp(query, "print") === "1";
  const now = new Date();

  const fy = financialYearOf(now, property.financialYearEndMonth);
  const defaultFrom = financialYearBounds(fy, property.financialYearEndMonth).from;
  let from: Date;
  let to: Date;
  try {
    from = parseDateInput(sp(query, "from"), defaultFrom);
    to = parseDateInput(sp(query, "to"), now);
  } catch {
    from = defaultFrom;
    to = now;
  }
  const fromDay = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const [statement, debtor, org, allLines] = await Promise.all([
    unitStatement(unitId, fromDay, endOfDay(to)),
    currentDebtor(unitId),
    db.organization.findUniqueOrThrow({ where: { id: viewer.staff.orgId } }),
    db.journalLine.findMany({ where: { unitId, account: { subtype: "DEBTORS" }, entry: { date: { lte: endOfDay(to) } } }, select: { amountCents: true, entry: { select: { date: true } } } }),
  ]);
  const ages = ageItems(allLines.map((l) => ({ date: l.entry.date, amountCents: l.amountCents })), endOfDay(to));
  const party = debtor?.party;
  const qs = `from=${toDateInput(fromDay)}&to=${toDateInput(to)}`;
  const base = `/app/properties/${id}/debtors/${unitId}`;

  return (
    <div className="space-y-6">
      {/* Print: hide the app chrome and the forms, keep the statement */}
      <style>{`@media print { aside, nav, main > div > div:first-child { display: none !important; } main { padding: 0 !important; } body { background: white; } }`}</style>
      <FlashNotice params={query} />
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link href={`/app/properties/${id}/debtors`} className="text-sm text-brand-700 hover:underline">
          ← All debtors
        </Link>
        <div className="flex flex-wrap gap-2">
          {printView ? <LinkButton href={`${base}?${qs}`} variant="secondary">Back to account</LinkButton> : <LinkButton href={`${base}?${qs}&print=1`} variant="secondary">Statement print view</LinkButton>}
          <PrintButton />
        </div>
      </div>

      <div className={printView ? "mx-auto max-w-3xl" : "grid gap-6 xl:grid-cols-3"}>
        <section className="rounded-xl border border-neutral-200 bg-white p-6 shadow-sm xl:col-span-2 print:border-0 print:p-0 print:shadow-none">
          <header className="mb-6 flex flex-wrap justify-between gap-4 border-b border-neutral-200 pb-4">
            <div>
              <div className="text-lg font-semibold">{scheme ? "Levy statement" : "Rent statement"}</div>
              <div className="text-sm text-neutral-600">
                {property.name}
                {property.schemeNumber ? ` · ${property.schemeNumber}` : ""}
              </div>
              <div className="text-sm text-neutral-600">
                {unit.label} · Reference <span className="font-mono font-medium">{unit.paymentReference}</span>
              </div>
            </div>
            <div className="text-right text-xs text-neutral-600">
              <div className="font-medium text-neutral-800">{org.name}</div>
              {org.address && <div>{org.address}</div>}
              {org.phone && <div>{org.phone}</div>}
              {org.email && <div>{org.email}</div>}
            </div>
          </header>
          <div className="mb-4 grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <div className="text-xs uppercase tracking-wide text-neutral-500">{scheme ? "Owner" : "Tenant"}</div>
              {party ? (
                <>
                  <div className="font-medium">{party.name}</div>
                  {party.email && <div className="text-neutral-600">{party.email}</div>}
                  {party.phone && <div className="text-neutral-600">{party.phone}</div>}
                </>
              ) : (
                <div className="text-neutral-500">No current {scheme ? "owner" : "tenant"}</div>
              )}
              {debtor?.lease && (
                <div className="text-xs text-neutral-500">
                  Lease {fmtDate(debtor.lease.startDate)} to {debtor.lease.endDate ? fmtDate(debtor.lease.endDate) : "open"} · deposit <Money cents={debtor.lease.depositCents} />
                </div>
              )}
            </div>
            <div className="sm:text-right">
              <div className="text-xs uppercase tracking-wide text-neutral-500">Period</div>
              <div>
                {fmtDate(fromDay)} to {fmtDate(to)}
              </div>
              <div className="mt-1 text-xs uppercase tracking-wide text-neutral-500">Amount due</div>
              <div className="text-xl font-semibold">
                <Money cents={statement.closingCents} />
              </div>
            </div>
          </div>

          <form className="mb-4 flex flex-wrap items-end gap-3 print:hidden" action={base}>
            {printView && <input type="hidden" name="print" value="1" />}
            <Field label="From">
              <input type="date" name="from" defaultValue={toDateInput(fromDay)} className={inputClass} />
            </Field>
            <Field label="To">
              <input type="date" name="to" defaultValue={toDateInput(to)} className={inputClass} />
            </Field>
            <button className="mb-0.5 text-sm text-brand-700 hover:underline">Update</button>
          </form>

          <Table head={["Date", "Description", "Reference", "Debit", "Credit", "Balance"]}>
            <tr className="bg-neutral-50">
              <Td>{fmtDate(fromDay)}</Td>
              <Td className="font-medium">Opening balance</Td>
              <Td />
              <Td />
              <Td />
              <Td right className="font-medium">
                <Money cents={statement.openingCents} />
              </Td>
            </tr>
            {statement.rows.map((r) => (
              <tr key={r.id}>
                <Td className="whitespace-nowrap">{fmtDate(r.date)}</Td>
                <Td>
                  {r.description}
                  <span className="ml-1 text-xs text-neutral-400 print:hidden">{sourceLabel[r.source]}</span>
                </Td>
                <Td className="font-mono text-xs">{r.reference}</Td>
                <Td right>{r.debitCents ? <Money cents={r.debitCents} /> : ""}</Td>
                <Td right>{r.creditCents ? <Money cents={r.creditCents} /> : ""}</Td>
                <Td right>
                  <Money cents={r.balanceCents} />
                </Td>
              </tr>
            ))}
            <tr className="border-t-2 border-neutral-300">
              <Td />
              <Td className="font-semibold">Closing balance</Td>
              <Td />
              <Td />
              <Td />
              <Td right className="font-semibold">
                <Money cents={statement.closingCents} />
              </Td>
            </tr>
          </Table>

          <div className="mt-6">
            <div className="mb-2 text-xs uppercase tracking-wide text-neutral-500">Age of balance at {fmtDate(to)}</div>
            <Table head={AGE_HEADS}>
              <tr>
                <AgeCells b={ages} />
              </tr>
            </Table>
          </div>

          <footer className="mt-6 rounded-lg bg-neutral-50 p-3 text-sm text-neutral-700 print:bg-white">
            Please pay into {property.bankName ?? "the trust account"}
            {property.bankAccount ? `, account ${property.bankAccount}` : ""}, using reference <span className="font-mono font-semibold">{unit.paymentReference}</span> so your payment is allocated automatically.
            {scheme && ages.total > 0 && ages.d30 + ages.d60 + ages.d90 + ages.d120plus > 0 && (
              <div className="mt-1 text-xs text-neutral-600">Interest is charged on overdue levies at {(property.arrearsInterestRateBp / 100).toFixed(2)}% a year as set by the trustees.</div>
            )}
          </footer>
        </section>

        {!printView && (
          <div className="space-y-6 print:hidden">
            <Card title="Record a receipt">
              <form action={recordReceipt} className="space-y-3">
                <input type="hidden" name="propertyId" value={id} />
                <input type="hidden" name="unitId" value={unitId} />
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Amount (N$)">
                    <input name="amount" required inputMode="decimal" className={inputClass} placeholder={statement.closingCents > 0 ? (statement.closingCents / 100).toFixed(2) : ""} />
                  </Field>
                  <Field label="Date">
                    <input type="date" name="date" required defaultValue={toDateInput(now)} className={inputClass} />
                  </Field>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Method">
                    <select name="method" className={inputClass} defaultValue="EFT">
                      <option>EFT</option>
                      <option>Cash deposit</option>
                      <option>Cheque</option>
                      <option>Card</option>
                    </select>
                  </Field>
                  <Field label="Reference">
                    <input name="reference" className={inputClass} placeholder={unit.paymentReference} />
                  </Field>
                </div>
                <Field label="Note">
                  <input name="note" className={inputClass} />
                </Field>
                <SubmitButton>Record receipt</SubmitButton>
              </form>
              <p className="mt-3 text-xs text-neutral-500">Payments that come in through the bank are best allocated on the Bank page, so the bank reconciliation stays complete.</p>
            </Card>
            {(scheme ? unit.ownerships.length > 1 : unit.leases.length > 1) && (
              <Card title={scheme ? "Ownership history" : "Lease history"}>
                <ul className="space-y-1 text-sm">
                  {scheme
                    ? unit.ownerships.map((o) => (
                        <li key={o.id} className="flex justify-between gap-2">
                          <span>{o.party.name}</span>
                          <span className="text-neutral-500">
                            {fmtDate(o.startDate)} – {o.endDate ? fmtDate(o.endDate) : "now"}
                          </span>
                        </li>
                      ))
                    : unit.leases.map((l) => (
                        <li key={l.id} className="flex justify-between gap-2">
                          <span>{l.tenant.name}</span>
                          <span className="text-neutral-500">
                            {fmtDate(l.startDate)} – {l.endDate ? fmtDate(l.endDate) : "open"}
                          </span>
                        </li>
                      ))}
                </ul>
              </Card>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
