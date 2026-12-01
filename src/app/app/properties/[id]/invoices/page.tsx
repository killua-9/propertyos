import Link from "next/link";
import type { InvoiceStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import { decideInvoice, payInvoice, PayablesError } from "@/lib/payables";
import { agentMayCosign, parseDateInput, toDateInput, vatFromInclusive } from "@/lib/finance";
import { creditorAgeAnalysis } from "@/lib/reports";
import { formString, runAction } from "@/lib/finance-actions";
import { Badge, Card, Field, inputClass, Money, Stat, StatusBadge, Table, Td, fmtDate } from "@/components/ui";
import { AGE_HEADS, AgeCells, FlashNotice, SubNav, sp, sumBuckets, type SearchParams } from "@/components/finance-ui";
import { SubmitButton } from "@/components/finance-client";

function isScheme(kind: string) {
  return kind === "SECTIONAL_TITLE" || kind === "HOA";
}

async function trusteeUserIds(propertyId: string) {
  const trustees = await db.trustee.findMany({ where: { propertyId, endDate: null }, include: { party: { select: { userId: true } } } });
  return trustees.map((t) => t.party.userId).filter((u): u is string => !!u);
}

async function captureInvoice(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  await runAction(`/app/properties/${propertyId}/invoices`, async () => {
    const supplier = await db.party.findFirst({ where: { id: formString(fd, "supplierId"), orgId: property.orgId, isSupplier: true } });
    if (!supplier) throw new PayablesError("Choose a supplier");
    const account = await db.ledgerAccount.findFirst({ where: { id: formString(fd, "accountId"), propertyId, type: "EXPENSE" } });
    if (!account) throw new PayablesError("Choose an expense account");
    const number = formString(fd, "number");
    if (!number) throw new PayablesError("Enter the supplier's invoice number");
    const dup = await db.supplierInvoice.findFirst({ where: { propertyId, supplierPartyId: supplier.id, number } });
    if (dup) throw new PayablesError(`Invoice ${number} from ${supplier.name} is already captured`);
    let amountCents: number;
    let vatCents = 0;
    try {
      amountCents = parseToCents(formString(fd, "amount"));
      const vat = formString(fd, "vat");
      vatCents = vat === "auto" ? vatFromInclusive(amountCents) : vat ? parseToCents(vat) : 0;
    } catch {
      throw new PayablesError("Check the amount and VAT");
    }
    if (amountCents <= 0) throw new PayablesError("The invoice amount must be more than zero");
    if (vatCents < 0 || vatCents >= amountCents) throw new PayablesError("VAT must be less than the invoice total");
    let invoiceDate: Date;
    let dueDate: Date | null;
    try {
      invoiceDate = parseDateInput(formString(fd, "invoiceDate"));
      dueDate = formString(fd, "dueDate") ? parseDateInput(formString(fd, "dueDate")) : null;
    } catch {
      throw new PayablesError("Check the invoice and due dates");
    }
    let workOrderId: string | null = formString(fd, "workOrderId") || null;
    if (workOrderId) {
      const wo = await db.workOrder.findFirst({ where: { id: workOrderId, propertyId } });
      if (!wo) workOrderId = null;
    }
    const inv = await db.supplierInvoice.create({
      data: {
        propertyId,
        supplierPartyId: supplier.id,
        number,
        invoiceDate,
        dueDate,
        amountCents,
        vatCents,
        expenseAccountId: account.id,
        description: formString(fd, "description") || null,
        workOrderId,
        // Schemes: two trustees (Rules r25). Rentals: the agent approves under its mandate.
        approvalsRequired: isScheme(property.kind) ? 2 : 1,
      },
    });
    await audit(property.orgId, viewer.user.id, "invoice.capture", "SupplierInvoice", inv.id, { number, amountCents, vatCents, supplier: supplier.name });
    return isScheme(property.kind) ? `Invoice ${number} captured. Trustees can now approve it in their portal.` : `Invoice ${number} captured and waiting for your approval.`;
  });
}

async function invoiceAction(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const op = formString(fd, "op");
  const back = `/app/properties/${propertyId}/invoices?show=${encodeURIComponent(formString(fd, "show") || "open")}`;
  await runAction(back, async () => {
    const inv = await db.supplierInvoice.findFirst({ where: { id: formString(fd, "invoiceId"), propertyId }, include: { approvals: true } });
    if (!inv) throw new PayablesError("Invoice not found");
    if (op === "cosign") {
      if (!isScheme(property.kind)) throw new PayablesError("Co-signing applies to schemes only");
      const ok = agentMayCosign({ status: inv.status, approvals: inv.approvals, trusteeUserIds: await trusteeUserIds(propertyId), staffUserId: viewer.user.id, approvalsRequired: inv.approvalsRequired });
      if (!ok) throw new PayablesError("The managing agent can only co-sign after exactly one trustee has approved");
      await decideInvoice({ invoiceId: inv.id, userId: viewer.user.id, decision: "APPROVE", comment: "Co-signed by the managing agent with one trustee (Rules r25)" });
      await audit(property.orgId, viewer.user.id, "invoice.agent_cosign", "SupplierInvoice", inv.id, { number: inv.number });
      return `Invoice ${inv.number} approved by one trustee and the managing agent, and posted to creditors.`;
    }
    if (op === "approve") {
      if (isScheme(property.kind)) throw new PayablesError("Scheme invoices are approved by trustees in the portal");
      await decideInvoice({ invoiceId: inv.id, userId: viewer.user.id, decision: "APPROVE", comment: "Approved by the managing agent under the management mandate" });
      await audit(property.orgId, viewer.user.id, "invoice.approve", "SupplierInvoice", inv.id, { number: inv.number });
      return `Invoice ${inv.number} approved and posted to creditors.`;
    }
    if (op === "reject") {
      if (isScheme(property.kind)) throw new PayablesError("Scheme invoices are rejected by trustees in the portal");
      await decideInvoice({ invoiceId: inv.id, userId: viewer.user.id, decision: "REJECT", comment: formString(fd, "comment") || "Rejected by the managing agent" });
      await audit(property.orgId, viewer.user.id, "invoice.reject", "SupplierInvoice", inv.id, { number: inv.number });
      return `Invoice ${inv.number} rejected.`;
    }
    if (op === "pay") {
      let date: Date;
      try {
        date = parseDateInput(formString(fd, "date"), new Date());
      } catch {
        throw new PayablesError("Enter a valid payment date");
      }
      await payInvoice(inv.id, viewer.user.id, date);
      await audit(property.orgId, viewer.user.id, "invoice.pay", "SupplierInvoice", inv.id, { number: inv.number, amountCents: inv.amountCents });
      return `Payment of invoice ${inv.number} posted. Link it to the bank line when the statement comes in.`;
    }
    throw new PayablesError("Unknown action");
  });
}

const SHOW: { key: string; label: string; statuses: InvoiceStatus[] }[] = [
  { key: "open", label: "Awaiting approval", statuses: ["PENDING_APPROVAL"] },
  { key: "approved", label: "Approved, to pay", statuses: ["APPROVED"] },
  { key: "paid", label: "Paid", statuses: ["PAID"] },
  { key: "rejected", label: "Rejected", statuses: ["REJECTED"] },
];

export default async function InvoicesPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const query = await searchParams;
  const { property, viewer } = await staffProperty(id);
  const scheme = isScheme(property.kind);
  const show = SHOW.find((s) => s.key === sp(query, "show")) ?? SHOW[0];
  const base = `/app/properties/${id}/invoices`;
  const now = new Date();

  const [invoices, counts, suppliers, accounts, workOrders, ages, trusteeIds] = await Promise.all([
    db.supplierInvoice.findMany({
      where: { propertyId: id, status: { in: show.statuses } },
      orderBy: [{ dueDate: "asc" }, { invoiceDate: "desc" }],
      take: 100,
      include: { supplier: true, expenseAccount: true, workOrder: { select: { id: true, title: true } }, approvals: { include: { user: { select: { name: true } } }, orderBy: { createdAt: "asc" } } },
    }),
    db.supplierInvoice.groupBy({ by: ["status"], where: { propertyId: id }, _count: true, _sum: { amountCents: true } }),
    db.party.findMany({ where: { orgId: property.orgId, isSupplier: true }, orderBy: { name: "asc" } }),
    db.ledgerAccount.findMany({ where: { propertyId: id, type: "EXPENSE" }, orderBy: { code: "asc" } }),
    db.workOrder.findMany({ where: { propertyId: id, status: { notIn: ["CANCELLED"] } }, orderBy: { createdAt: "desc" }, take: 50, select: { id: true, title: true, status: true } }),
    creditorAgeAnalysis(id, now),
    trusteeUserIds(id),
  ]);
  const c = (s: InvoiceStatus) => counts.find((x) => x.status === s);
  const ageTotals = sumBuckets(ages);

  return (
    <div className="space-y-6">
      <FlashNotice params={query} />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Awaiting approval" value={c("PENDING_APPROVAL")?._count ?? 0} hint={<Money cents={c("PENDING_APPROVAL")?._sum.amountCents ?? 0} />} tone={c("PENDING_APPROVAL") ? "warn" : undefined} />
        <Stat label="Approved, unpaid" value={c("APPROVED")?._count ?? 0} hint={<Money cents={c("APPROVED")?._sum.amountCents ?? 0} />} />
        <Stat label="Creditors balance" value={<Money cents={ageTotals.total} />} />
        <Stat label="Overdue 30+ days" value={<Money cents={ageTotals.d30 + ageTotals.d60 + ageTotals.d90 + ageTotals.d120plus} />} tone={ageTotals.d30 + ageTotals.d60 + ageTotals.d90 + ageTotals.d120plus > 0 ? "bad" : "good"} />
      </div>

      <div className="grid gap-6 xl:grid-cols-3">
        <Card title="Invoices" className="xl:col-span-2">
          <SubNav active={show.key} items={SHOW.map((s) => ({ key: s.key, label: `${s.label} (${c(s.statuses[0])?._count ?? 0})`, href: `${base}?show=${s.key}` }))} />
          {invoices.length === 0 ? (
            <p className="py-6 text-center text-sm text-neutral-500">No invoices here.</p>
          ) : (
            <ul className="divide-y divide-neutral-100">
              {invoices.map((inv) => {
                const approvals = inv.approvals.filter((a) => a.decision === "APPROVE");
                const canCosign = scheme && agentMayCosign({ status: inv.status, approvals: inv.approvals, trusteeUserIds: trusteeIds, staffUserId: viewer.user.id, approvalsRequired: inv.approvalsRequired });
                const overdue = inv.dueDate && inv.dueDate < now && inv.status !== "PAID" && inv.status !== "REJECTED";
                const hidden = (op: string) => (
                  <>
                    <input type="hidden" name="propertyId" value={id} />
                    <input type="hidden" name="invoiceId" value={inv.id} />
                    <input type="hidden" name="op" value={op} />
                    <input type="hidden" name="show" value={show.key} />
                  </>
                );
                return (
                  <li key={inv.id} className="py-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-medium">
                          {inv.supplier.name} <span className="font-mono text-xs text-neutral-500">#{inv.number}</span>
                        </div>
                        <div className="text-sm text-neutral-600">{inv.description}</div>
                        <div className="text-xs text-neutral-500">
                          {inv.expenseAccount.code} {inv.expenseAccount.name} · invoiced {fmtDate(inv.invoiceDate)}
                          {inv.dueDate && <span className={overdue ? "text-red-700" : ""}> · due {fmtDate(inv.dueDate)}</span>}
                          {inv.workOrder && (
                            <>
                              {" "}
                              · work order:{" "}
                              <Link className="text-brand-700 hover:underline" href={`/app/properties/${id}/maintenance`}>
                                {inv.workOrder.title}
                              </Link>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="text-right">
                        <Money cents={inv.amountCents} className="font-semibold" />
                        {inv.vatCents > 0 && (
                          <div className="text-xs text-neutral-500">
                            incl. VAT <Money cents={inv.vatCents} />
                          </div>
                        )}
                        <div className="mt-1">
                          <StatusBadge status={inv.status} />
                        </div>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                      <Badge tone={approvals.length >= inv.approvalsRequired ? "green" : "amber"}>
                        {approvals.length} of {inv.approvalsRequired} approvals
                      </Badge>
                      {inv.approvals.map((a) => (
                        <span key={a.id} className={a.decision === "REJECT" ? "text-red-700" : "text-neutral-600"} title={a.comment ?? ""}>
                          {a.decision === "APPROVE" ? "✓" : "✗"} {a.user.name} {fmtDate(a.createdAt)}
                          {a.comment ? `: “${a.comment}”` : ""}
                        </span>
                      ))}
                    </div>
                    <div className="mt-2 flex flex-wrap items-end gap-2">
                      {canCosign && (
                        <form action={invoiceAction}>
                          {hidden("cosign")}
                          <SubmitButton confirm="Sign as the managing agent together with the trustee who approved? Only do this if the management agreement allows it (Rules r25, confirm with lawyer).">
                            Co-sign as managing agent (r25)
                          </SubmitButton>
                        </form>
                      )}
                      {scheme && inv.status === "PENDING_APPROVAL" && !canCosign && <span className="text-xs text-neutral-500">Waiting for trustees to approve in the portal.</span>}
                      {!scheme && inv.status === "PENDING_APPROVAL" && (
                        <>
                          <form action={invoiceAction}>
                            {hidden("approve")}
                            <SubmitButton>Approve</SubmitButton>
                          </form>
                          <form action={invoiceAction}>
                            {hidden("reject")}
                            <SubmitButton variant="secondary" confirm="Reject this invoice?">
                              Reject
                            </SubmitButton>
                          </form>
                        </>
                      )}
                      {inv.status === "APPROVED" && (
                        <form action={invoiceAction} className="flex flex-wrap items-end gap-2">
                          {hidden("pay")}
                          <input type="date" name="date" defaultValue={toDateInput(now)} className={`${inputClass} w-auto`} aria-label="Payment date" />
                          <SubmitButton confirm={`Post payment of ${(inv.amountCents / 100).toFixed(2)} to ${inv.supplier.name}?`}>Pay</SubmitButton>
                          {inv.supplier.bankAccount && (
                            <span className="text-xs text-neutral-500">
                              {inv.supplier.bankName} {inv.supplier.bankAccount}
                            </span>
                          )}
                        </form>
                      )}
                      {inv.journalEntryId && (
                        <Link className="text-xs text-brand-700 hover:underline" href={`/app/properties/${id}/finance?view=journals&entry=${inv.journalEntryId}`}>
                          Ledger entry
                        </Link>
                      )}
                      {inv.paymentEntryId && (
                        <Link className="text-xs text-brand-700 hover:underline" href={`/app/properties/${id}/finance?view=journals&entry=${inv.paymentEntryId}`}>
                          Payment entry
                        </Link>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card title="Capture supplier invoice">
          {suppliers.length === 0 ? (
            <p className="text-sm text-neutral-600">
              No suppliers yet. Add one under{" "}
              <Link href="/app/parties" className="text-brand-700 hover:underline">
                People and suppliers
              </Link>
              .
            </p>
          ) : (
            <form action={captureInvoice} className="space-y-3">
              <input type="hidden" name="propertyId" value={id} />
              <Field label="Supplier">
                <select name="supplierId" required className={inputClass} defaultValue="">
                  <option value="" disabled>
                    Choose...
                  </option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                      {s.supplierCategory ? ` (${s.supplierCategory.toLowerCase()})` : ""}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Invoice number">
                  <input name="number" required className={inputClass} />
                </Field>
                <Field label="Invoice date">
                  <input type="date" name="invoiceDate" required defaultValue={toDateInput(now)} className={inputClass} />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Total incl. VAT (N$)">
                  <input name="amount" required inputMode="decimal" className={inputClass} />
                </Field>
                <Field label="VAT (N$)" hint={property.vatRegistered ? "Type auto for 15% of the total" : "Leave blank: not VAT registered, so VAT is part of the cost"}>
                  <input name="vat" inputMode="decimal" placeholder={property.vatRegistered ? "auto" : "0.00"} className={inputClass} />
                </Field>
              </div>
              <Field label="Expense account">
                <select name="accountId" required className={inputClass} defaultValue="">
                  <option value="" disabled>
                    Choose...
                  </option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} {a.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Due date">
                <input type="date" name="dueDate" className={inputClass} />
              </Field>
              <Field label="Description">
                <input name="description" className={inputClass} placeholder="What was done" />
              </Field>
              {workOrders.length > 0 && (
                <Field label="Work order (optional)">
                  <select name="workOrderId" className={inputClass} defaultValue="">
                    <option value="">None</option>
                    {workOrders.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.title} ({w.status.toLowerCase().replace("_", " ")})
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <SubmitButton>Capture invoice</SubmitButton>
              <p className="text-xs text-neutral-500">
                {scheme
                  ? "Two trustees must approve before it is posted (Rules r25). The managing agent may co-sign with one trustee where the management agreement allows (confirm with lawyer)."
                  : "You approve rental invoices under the management mandate; approval posts the expense to creditors."}
              </p>
            </form>
          )}
        </Card>
      </div>

      <Card title={`Supplier age analysis at ${fmtDate(now)}`}>
        <Table head={["Supplier", ...AGE_HEADS]} empty="Nothing owed to suppliers.">
          {ages.length > 0 && [
            ...ages.map((a) => (
              <tr key={a.partyId ?? "none"}>
                <Td className="font-medium">{a.name}</Td>
                <AgeCells b={a} />
              </tr>
            )),
            <tr key="t" className="border-t-2 border-neutral-300 bg-neutral-50">
              <Td className="font-semibold">Total</Td>
              <AgeCells b={ageTotals} strong />
            </tr>,
          ]}
        </Table>
        <p className="mt-2 text-xs text-neutral-500">Only approved invoices appear here; invoices awaiting approval are not yet in the ledger.</p>
      </Card>
    </div>
  );
}
