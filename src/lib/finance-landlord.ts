// Landlord statement and payout for rental properties (database side).
// The double-entry treatment is documented on landlordPayoutLines in finance.ts.
import type { Prisma, PrismaClient } from "@prisma/client";
import { db } from "./db";
import { accountBySubtype, postEntry } from "./ledger";
import { computeLandlordPayout, FinanceError, landlordPayoutLines, periodBounds } from "./finance";

type Tx = Prisma.TransactionClient | PrismaClient;

export function payoutReference(code: string, period: string) {
  return `LP-${code}-${period}`;
}

export async function landlordStatement(propertyId: string, period: string, retainCents = 0, tx: Tx = db) {
  const property = await tx.property.findUniqueOrThrow({ where: { id: propertyId }, include: { landlord: true } });
  const { from, to } = periodBounds(period);
  const inPeriod = { date: { gte: from, lte: to } };

  // Rent and other tenant receipts in the month (credits to debtors from payments).
  const receipts = await tx.journalLine.findMany({
    where: { account: { propertyId, subtype: "DEBTORS" }, amountCents: { lt: 0 }, entry: { ...inPeriod, source: "PAYMENT" } },
    include: { entry: true, unit: { select: { label: true } } },
    orderBy: { entry: { date: "asc" } },
  });
  // Reversed receipts reduce collections.
  const reversedReceipts = await tx.journalLine.aggregate({
    _sum: { amountCents: true },
    where: { account: { propertyId, subtype: "DEBTORS" }, entry: { ...inPeriod, source: "REVERSAL", reverses: { source: "PAYMENT" } } },
  });
  const collectedCents = -receipts.reduce((s, l) => s + l.amountCents, 0) - (reversedReceipts._sum.amountCents ?? 0);

  // Property expenses charged to the landlord's account in the month (management fee excluded: it is calculated here).
  const expenseLines = await tx.journalLine.findMany({
    where: { account: { propertyId, type: "EXPENSE", subtype: { not: "MANAGEMENT_FEES" } }, entry: { ...inPeriod, source: { not: "LANDLORD_PAYOUT" } } },
    include: { entry: true, account: true },
    orderBy: { entry: { date: "asc" } },
  });
  const expensesCents = expenseLines.reduce((s, l) => s + l.amountCents, 0);

  // Free trust money: bank less tenant deposits, unpaid creditors and amounts already owed to the landlord.
  const sums = await tx.journalLine.groupBy({
    by: ["accountId"],
    _sum: { amountCents: true },
    where: { account: { propertyId, subtype: { in: ["BANK", "DEPOSITS_HELD", "CREDITORS", "LANDLORD_PAYABLE"] } } },
  });
  const accounts = await tx.ledgerAccount.findMany({ where: { propertyId, subtype: { in: ["BANK", "DEPOSITS_HELD", "CREDITORS", "LANDLORD_PAYABLE"] } } });
  const bySub = (sub: string) => accounts.filter((a) => a.subtype === sub).reduce((s, a) => s + (sums.find((x) => x.accountId === a.id)?._sum.amountCents ?? 0), 0);
  const bankCents = bySub("BANK");
  const depositsCents = -bySub("DEPOSITS_HELD");
  const creditorsCents = -bySub("CREDITORS");
  const owedToLandlordCents = -bySub("LANDLORD_PAYABLE");
  const availableCents = bankCents - depositsCents - creditorsCents - owedToLandlordCents;

  const reference = payoutReference(property.code, period);
  const existing = await tx.journalEntry.findMany({ where: { propertyId, source: "LANDLORD_PAYOUT", reference, reversedBy: { is: null } }, include: { lines: true } });
  const payout = computeLandlordPayout({ collectedCents, managementFeeBp: property.managementFeeBp, expensesCents, retainCents, availableCents });

  return {
    property,
    landlord: property.landlord,
    period,
    from,
    to,
    receipts: receipts.map((l) => ({ id: l.id, date: l.entry.date, unit: l.unit?.label ?? "", description: l.entry.description, amountCents: -l.amountCents })),
    expenses: expenseLines.map((l) => ({ id: l.id, date: l.entry.date, account: l.account.name, description: l.memo ?? l.entry.description, amountCents: l.amountCents })),
    collectedCents,
    expensesCents,
    bankCents,
    depositsCents,
    creditorsCents,
    owedToLandlordCents,
    availableCents,
    reference,
    alreadyPaid: existing.length > 0,
    payout,
  };
}

/** Post the management fee, the distribution to the landlord and its payment (see landlordPayoutLines). */
export async function postLandlordPayout(args: { propertyId: string; period: string; retainCents: number; date: Date; userId: string }) {
  return db.$transaction(async (tx) => {
    const st = await landlordStatement(args.propertyId, args.period, args.retainCents, tx);
    const kind = st.property.kind;
    if (kind !== "RENTAL_RESIDENTIAL" && kind !== "RENTAL_COMMERCIAL") throw new FinanceError("Landlord payouts apply to rental properties only");
    if (!st.landlord) throw new FinanceError("Set the landlord on the property before paying out");
    if (st.alreadyPaid) throw new FinanceError(`The landlord has already been paid for ${args.period}`);
    if (st.payout.problems.length) throw new FinanceError(st.payout.problems.join(". "));
    const [bank, fees, retained, payable] = await Promise.all([
      accountBySubtype(args.propertyId, "BANK", tx),
      accountBySubtype(args.propertyId, "MANAGEMENT_FEES", tx),
      accountBySubtype(args.propertyId, "ACCUMULATED_FUND", tx),
      accountBySubtype(args.propertyId, "LANDLORD_PAYABLE", tx),
    ]);
    const { accrual, payment } = landlordPayoutLines(
      { bank: bank.id, managementFees: fees.id, retained: retained.id, landlordPayable: payable.id },
      { feeCents: st.payout.feeCents, netCents: st.payout.netCents },
      st.landlord.id,
    );
    const a = await postEntry(
      { propertyId: args.propertyId, date: args.date, description: `Landlord statement ${args.period}: management fee and amount due`, source: "LANDLORD_PAYOUT", reference: st.reference, createdById: args.userId, lines: accrual },
      tx,
    );
    const p = await postEntry(
      { propertyId: args.propertyId, date: args.date, description: `Payment to ${st.landlord.name} for ${args.period}`, source: "LANDLORD_PAYOUT", reference: st.reference, createdById: args.userId, lines: payment },
      tx,
    );
    return { accrualId: a.id, paymentId: p.id, feeCents: st.payout.feeCents, netCents: st.payout.netCents };
  });
}
