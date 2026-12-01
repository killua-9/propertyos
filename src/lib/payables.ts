import { db } from "./db";
import { accountBySubtype, postEntry } from "./ledger";

export class PayablesError extends Error {}

/**
 * Record a trustee's decision on a supplier invoice.
 * Sectional Titles Rules r25: contracts need two trustees (or one trustee plus the agent).
 * When approvals reach `approvalsRequired`, the invoice is APPROVED and posted to the ledger:
 *   Dr expense (excl. VAT), Dr VAT input (if any), Cr creditors (supplier).
 * A single rejection rejects the invoice.
 */
export async function decideInvoice(args: { invoiceId: string; userId: string; decision: "APPROVE" | "REJECT"; comment?: string }) {
  return db.$transaction(async (tx) => {
    const inv = await tx.supplierInvoice.findUniqueOrThrow({ where: { id: args.invoiceId }, include: { approvals: true } });
    if (inv.status !== "PENDING_APPROVAL") throw new PayablesError(`Invoice is already ${inv.status.toLowerCase().replace("_", " ")}`);
    if (inv.approvals.some((a) => a.userId === args.userId)) throw new PayablesError("You have already decided on this invoice");
    await tx.invoiceApproval.create({ data: { invoiceId: inv.id, userId: args.userId, decision: args.decision, comment: args.comment } });
    if (args.decision === "REJECT") {
      return tx.supplierInvoice.update({ where: { id: inv.id }, data: { status: "REJECTED" } });
    }
    const approvals = inv.approvals.filter((a) => a.decision === "APPROVE").length + 1;
    if (approvals < inv.approvalsRequired) return inv;

    const creditors = await accountBySubtype(inv.propertyId, "CREDITORS", tx);
    const lines = [
      { accountId: inv.expenseAccountId, amountCents: inv.amountCents - inv.vatCents, memo: inv.description },
      { accountId: creditors.id, amountCents: -inv.amountCents, partyId: inv.supplierPartyId, memo: `${inv.number}` },
    ];
    if (inv.vatCents > 0) {
      const vat = await accountBySubtype(inv.propertyId, "VAT_INPUT", tx);
      lines.push({ accountId: vat.id, amountCents: inv.vatCents, memo: "VAT" });
    }
    const entry = await postEntry(
      {
        propertyId: inv.propertyId,
        date: inv.invoiceDate,
        description: `Supplier invoice ${inv.number}`,
        source: "SUPPLIER_INVOICE",
        reference: inv.number,
        createdById: args.userId,
        lines,
      },
      tx,
    );
    return tx.supplierInvoice.update({ where: { id: inv.id }, data: { status: "APPROVED", journalEntryId: entry.id } });
  });
}

/** Pay an approved invoice from the bank account: Dr creditors, Cr bank. */
export async function payInvoice(invoiceId: string, userId: string, date = new Date()) {
  return db.$transaction(async (tx) => {
    const inv = await tx.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
    if (inv.status !== "APPROVED") throw new PayablesError("Only approved invoices can be paid");
    const creditors = await accountBySubtype(inv.propertyId, "CREDITORS", tx);
    const bank = await accountBySubtype(inv.propertyId, "BANK", tx);
    const entry = await postEntry(
      {
        propertyId: inv.propertyId,
        date,
        description: `Payment of supplier invoice ${inv.number}`,
        source: "SUPPLIER_PAYMENT",
        reference: inv.number,
        createdById: userId,
        lines: [
          { accountId: creditors.id, amountCents: inv.amountCents, partyId: inv.supplierPartyId },
          { accountId: bank.id, amountCents: -inv.amountCents },
        ],
      },
      tx,
    );
    return tx.supplierInvoice.update({ where: { id: inv.id }, data: { status: "PAID", paymentEntryId: entry.id } });
  });
}
