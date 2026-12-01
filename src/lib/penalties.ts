// Conduct-rule warnings and fines for schemes (bodies corporate and HOAs).
import type { Prisma, PrismaClient } from "@prisma/client";
import { db } from "./db";
import { accountBySubtype, currentDebtor, postEntry, reverseEntry } from "./ledger";

type Tx = Prisma.TransactionClient | PrismaClient;

export class PenaltyError extends Error {}

/** Status for a newly issued penalty: amount 0 is a warning only. */
export function initialPenaltyStatus(amountCents: number) {
  if (!Number.isInteger(amountCents) || amountCents < 0) throw new PenaltyError("Fine amount must be zero (warning) or more");
  return amountCents === 0 ? "WARNING" : "ISSUED";
}

export function canBill(p: { status: string; amountCents: number }) {
  return p.status === "ISSUED" && p.amountCents > 0;
}

export function canWithdraw(p: { status: string }) {
  return p.status !== "WITHDRAWN";
}

/** Bill a fine to the unit's current owner: Dr DEBTORS (unit, owner), Cr PENALTY_INCOME. */
export async function billPenalty(penaltyId: string, userId?: string) {
  return db.$transaction(async (tx: Tx) => {
    const p = await tx.penalty.findUniqueOrThrow({ where: { id: penaltyId }, include: { unit: true } });
    if (!canBill(p)) throw new PenaltyError(p.amountCents === 0 ? "A warning has no amount to bill" : `This fine is already ${p.status.toLowerCase()}`);
    const debtor = await currentDebtor(p.unitId, tx);
    const debtors = await accountBySubtype(p.propertyId, "DEBTORS", tx);
    const income = await accountBySubtype(p.propertyId, "PENALTY_INCOME", tx);
    const entry = await postEntry(
      {
        propertyId: p.propertyId,
        date: new Date(),
        description: `Fine: ${p.rule}`,
        source: "PENALTY",
        reference: p.unit.paymentReference,
        createdById: userId,
        lines: [
          { accountId: debtors.id, amountCents: p.amountCents, unitId: p.unitId, partyId: debtor?.party.id, memo: `Fine: ${p.rule}` },
          { accountId: income.id, amountCents: -p.amountCents, memo: p.rule },
        ],
      },
      tx,
    );
    return tx.penalty.update({ where: { id: p.id }, data: { status: "BILLED", journalEntryId: entry.id } });
  });
}

/** Withdraw a warning or fine. A billed fine is reversed in the ledger. */
export async function withdrawPenalty(penaltyId: string, reason: string, userId?: string) {
  return db.$transaction(async (tx: Tx) => {
    const p = await tx.penalty.findUniqueOrThrow({ where: { id: penaltyId } });
    if (!canWithdraw(p)) throw new PenaltyError("Already withdrawn");
    if (p.status === "BILLED" && p.journalEntryId) await reverseEntry(p.journalEntryId, reason || "fine withdrawn", userId, tx);
    const note = `Withdrawn ${new Date().toISOString().slice(0, 10)}${reason ? `: ${reason}` : ""}`;
    return tx.penalty.update({ where: { id: p.id }, data: { status: "WITHDRAWN", description: [p.description, note].filter(Boolean).join("\n") } });
  });
}
