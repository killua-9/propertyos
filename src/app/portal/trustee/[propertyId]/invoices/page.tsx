import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, requirePortalUser } from "@/lib/auth";
import { accountBalance } from "@/lib/ledger";
import { PayablesError, decideInvoice } from "@/lib/payables";
import { trusteeProperty } from "@/lib/portal-data";
import { approvalProgress, isTrusteeOf } from "@/lib/portal-access";
import { Badge, Button, Card, Money, Notice, StatusBadge, fmtDate, inputClass } from "@/components/ui";
import { EmptyState } from "@/components/portal-ui";

export const dynamic = "force-dynamic";

async function decide(formData: FormData) {
  "use server";
  const viewer = await requirePortalUser();
  const invoiceId = String(formData.get("invoiceId") ?? "");
  const decision = formData.get("decision") === "REJECT" ? "REJECT" : "APPROVE";
  const comment = String(formData.get("comment") ?? "").trim().slice(0, 500) || undefined;
  const inv = await db.supplierInvoice.findUnique({ where: { id: invoiceId }, include: { property: { select: { id: true, orgId: true } } } });
  // Check trusteeship against the invoice's own property, never a property id from the form.
  if (!inv || !isTrusteeOf(viewer.trusteePropertyIds, inv.propertyId)) redirect("/portal/trustee");
  const back = `/portal/trustee/${inv.propertyId}/invoices`;
  if (decision === "REJECT" && !comment) redirect(`${back}?error=${encodeURIComponent("Please give a reason when rejecting an invoice.")}`);
  let result: string;
  try {
    const updated = await decideInvoice({ invoiceId: inv.id, userId: viewer.user.id, decision, comment });
    result = updated.status;
  } catch (e) {
    if (e instanceof PayablesError) redirect(`${back}?error=${encodeURIComponent(e.message)}`);
    throw e;
  }
  await audit(inv.property.orgId, viewer.user.id, decision === "APPROVE" ? "invoice.approve" : "invoice.reject", "SupplierInvoice", inv.id, {
    number: inv.number,
    amountCents: inv.amountCents,
    comment: comment ?? null,
    via: "trustee-portal",
    resultingStatus: result,
  });
  revalidatePath(back);
  revalidatePath(`/portal/trustee/${inv.propertyId}`);
  const msg = decision === "REJECT" ? "rejected" : result === "APPROVED" ? "approved-final" : "approved";
  redirect(`${back}?done=${msg}`);
}

const doneText: Record<string, string> = {
  rejected: "Invoice rejected. The managing agent will follow up with the supplier.",
  approved: "Your approval is recorded. It needs another trustee approval before it can be paid.",
  "approved-final": "Invoice fully approved and posted to the ledger. The managing agent can now pay it.",
};

export default async function TrusteeInvoicesPage({ params, searchParams }: { params: Promise<{ propertyId: string }>; searchParams: Promise<{ error?: string; done?: string }> }) {
  const { propertyId } = await params;
  const sp = await searchParams;
  const { viewer, property } = await trusteeProperty(propertyId);
  const bankAcc = await db.ledgerAccount.findFirst({ where: { propertyId: property.id, subtype: "BANK" }, orderBy: { code: "asc" } });
  const [bankCents, pending, decided, approvedUnpaid] = await Promise.all([
    bankAcc ? accountBalance(bankAcc.id) : Promise.resolve(0),
    db.supplierInvoice.findMany({
      where: { propertyId: property.id, status: "PENDING_APPROVAL" },
      include: { supplier: { select: { name: true } }, expenseAccount: { select: { name: true } }, workOrder: { select: { title: true } }, approvals: { include: { user: { select: { name: true } } }, orderBy: { createdAt: "asc" } } },
      orderBy: [{ dueDate: "asc" }, { invoiceDate: "asc" }],
    }),
    db.supplierInvoice.findMany({
      where: { propertyId: property.id, status: { in: ["APPROVED", "REJECTED", "PAID"] } },
      include: { supplier: { select: { name: true } }, approvals: { include: { user: { select: { name: true } } }, orderBy: { createdAt: "asc" } } },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    db.supplierInvoice.aggregate({ _sum: { amountCents: true }, where: { propertyId: property.id, status: "APPROVED" } }),
  ]);
  const committed = approvedUnpaid._sum.amountCents ?? 0;
  const available = bankCents - committed;

  return (
    <div className="space-y-6">
      {sp.error && <Notice tone="red">{sp.error}</Notice>}
      {sp.done && doneText[sp.done] && <Notice tone="green">{doneText[sp.done]}</Notice>}

      <Card>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <div className="text-xs uppercase tracking-wide text-neutral-500">Bank balance now</div>
            <div className="text-xl font-semibold"><Money cents={bankCents} /></div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-neutral-500">Approved, not yet paid</div>
            <div className="text-xl font-semibold"><Money cents={committed} /></div>
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-neutral-500">Available before new approvals</div>
            <div className={`text-xl font-semibold ${available < 0 ? "text-red-700" : ""}`}><Money cents={available} /></div>
          </div>
        </div>
        <p className="mt-3 text-xs text-neutral-500">Contracts and payments need two trustees (or a trustee and the managing agent) under Sectional Titles Rules r25. Confirm with a lawyer for unusual cases.</p>
      </Card>

      <section className="space-y-4">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-neutral-500">Waiting for approval ({pending.length})</h2>
        {pending.length === 0 && <EmptyState>Nothing is waiting for your approval. Thank you!</EmptyState>}
        {pending.map((inv) => {
          const prog = approvalProgress(
            inv.approvals.map((a) => ({ ...a, userName: a.user.name })),
            inv.approvalsRequired,
            viewer.user.id,
          );
          const after = available - inv.amountCents;
          return (
            <Card key={inv.id}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="font-semibold">{inv.supplier.name}</div>
                  <div className="text-sm text-neutral-600">{inv.description ?? inv.expenseAccount.name}</div>
                  <div className="text-xs text-neutral-500">
                    Invoice {inv.number} · {fmtDate(inv.invoiceDate)}
                    {inv.dueDate ? ` · due ${fmtDate(inv.dueDate)}` : ""} · {inv.expenseAccount.name}
                    {inv.workOrder ? ` · for "${inv.workOrder.title}"` : ""}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-xl font-semibold"><Money cents={inv.amountCents} /></div>
                  {inv.vatCents > 0 && <div className="text-xs text-neutral-500">incl. VAT <Money cents={inv.vatCents} /></div>}
                </div>
              </div>

              <div className="mt-3 rounded-lg bg-neutral-50 p-3 text-sm">
                <div className="flex justify-between"><span className="text-neutral-600">Bank balance before this invoice</span><Money cents={bankCents} /></div>
                <div className="flex justify-between"><span className="text-neutral-600">Available after this and other approved invoices</span><Money cents={after} className="font-semibold" /></div>
                {after < 0 && <div className="mt-1 text-xs text-red-700">Paying this would overdraw the current account. Consider timing or a reserve transfer.</div>}
              </div>

              <div className="mt-3">
                <div className="mb-1 flex items-center gap-2 text-sm">
                  <span className="font-medium">Approvals</span>
                  <Badge tone={prog.remaining === 0 ? "green" : "amber"}>
                    {prog.approved} of {prog.required}
                  </Badge>
                </div>
                {inv.approvals.length === 0 ? (
                  <p className="text-sm text-neutral-500">No decisions yet.</p>
                ) : (
                  <ul className="space-y-1 text-sm">
                    {inv.approvals.map((a) => (
                      <li key={a.id}>
                        <StatusBadge status={a.decision === "APPROVE" ? "APPROVED" : "REJECTED"} /> {a.user.name}, {fmtDate(a.createdAt)}
                        {a.comment && <span className="text-neutral-600">: &ldquo;{a.comment}&rdquo;</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {prog.viewerDecided ? (
                <p className="mt-3 text-sm text-neutral-600">You have already given your decision on this invoice.</p>
              ) : (
                <form action={decide} className="mt-4 space-y-2">
                  <input type="hidden" name="invoiceId" value={inv.id} />
                  <input name="comment" placeholder="Comment (required when rejecting)" maxLength={500} className={inputClass} />
                  <div className="flex gap-2">
                    <Button type="submit" name="decision" value="APPROVE" className="flex-1 sm:flex-none">
                      Approve
                    </Button>
                    <Button type="submit" name="decision" value="REJECT" variant="secondary" className="flex-1 sm:flex-none">
                      Reject
                    </Button>
                  </div>
                </form>
              )}
            </Card>
          );
        })}
      </section>

      <section>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-neutral-500">Recent decisions</h2>
        {decided.length === 0 ? (
          <EmptyState>No decided invoices yet.</EmptyState>
        ) : (
          <Card>
            <ul className="divide-y divide-neutral-100">
              {decided.map((inv) => (
                <li key={inv.id} className="py-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-sm">
                      <span className="font-medium">{inv.supplier.name}</span> · {inv.number}
                    </div>
                    <div className="flex items-center gap-2">
                      <Money cents={inv.amountCents} className="text-sm" />
                      <StatusBadge status={inv.status} />
                    </div>
                  </div>
                  <div className="mt-1 text-xs text-neutral-500">
                    {inv.approvals.length === 0
                      ? "No trustee decisions recorded"
                      : inv.approvals.map((a) => `${a.decision === "APPROVE" ? "Approved" : "Rejected"} by ${a.user.name} on ${fmtDate(a.createdAt)}`).join(" · ")}
                  </div>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </section>
    </div>
  );
}
