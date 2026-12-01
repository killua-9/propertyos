// Bank import, auto-matching and allocation against the ledger (database side).
// Parsing lives in bank-import.ts and matching rules in bank-match.ts (both pure).
import type { Prisma, PrismaClient } from "@prisma/client";
import { db } from "./db";
import { postEntry, reverseEntry } from "./ledger";
import { receiptPayment } from "./billing";
import { fingerprintLines, type ParsedBankLine } from "./bank-import";
import { matchLine, type MatchUnit } from "./bank-match";
import { FinanceError } from "./finance";

type Tx = Prisma.TransactionClient | PrismaClient;

/** Units with who pays, what they owe and their last charge, for matching. */
export async function matchUnitsFor(propertyId: string, tx: Tx = db): Promise<MatchUnit[]> {
  const units = await tx.unit.findMany({
    where: { propertyId },
    include: {
      ownerships: { where: { endDate: null }, include: { party: { select: { name: true } } } },
      leases: { where: { status: { in: ["ACTIVE", "NOTICE"] } }, include: { tenant: { select: { name: true } } } },
    },
    orderBy: { label: "asc" },
  });
  const balances = await tx.journalLine.groupBy({
    by: ["unitId"],
    _sum: { amountCents: true },
    where: { account: { propertyId, subtype: "DEBTORS" }, unitId: { not: null } },
  });
  const bal = new Map(balances.map((b) => [b.unitId!, b._sum.amountCents ?? 0]));
  const since = new Date(Date.now() - 120 * 86_400_000);
  const charges = await tx.journalLine.findMany({
    where: { account: { propertyId, subtype: "DEBTORS" }, amountCents: { gt: 0 }, unitId: { not: null }, entry: { date: { gte: since }, source: { in: ["LEVY_RUN", "RENT_RUN"] } } },
    select: { unitId: true, amountCents: true, entry: { select: { date: true } } },
    orderBy: { entry: { date: "desc" } },
  });
  const last = new Map<string, number>();
  for (const c of charges) if (!last.has(c.unitId!)) last.set(c.unitId!, c.amountCents);
  return units.map((u) => ({
    id: u.id,
    label: u.label,
    paymentReference: u.paymentReference,
    partyNames: [...u.ownerships.map((o) => o.party.name), ...u.leases.map((l) => l.tenant.name)],
    openBalanceCents: bal.get(u.id) ?? 0,
    lastChargeCents: last.get(u.id) ?? null,
  }));
}

/**
 * Run auto-matching on open money-in lines. Lines a person has rejected (confidence 0) are left alone.
 * Returns how many lines got a suggestion.
 */
export async function autoMatch(propertyId: string, tx: Tx = db) {
  const open = await tx.bankTransaction.findMany({
    where: { propertyId, status: "UNMATCHED", journalEntryId: null, amountCents: { gt: 0 }, OR: [{ confidence: null }, { confidence: { gt: 0 } }] },
  });
  if (open.length === 0) return 0;
  const units = await matchUnitsFor(propertyId, tx);
  let n = 0;
  for (const t of open) {
    const r = matchLine(t, units);
    if (r.status === "SUGGESTED") {
      await tx.bankTransaction.update({ where: { id: t.id }, data: { status: "SUGGESTED", unitId: r.unitId, confidence: r.confidence } });
      n++;
    }
  }
  return n;
}

/** Store parsed lines, skipping ones already imported (same fingerprint), then auto-match. */
export async function importBankLines(args: { propertyId: string; fileName: string; format: "CSV" | "OFX"; lines: ParsedBankLine[] }) {
  if (args.lines.length === 0) throw new FinanceError("No transactions found in the file");
  const prints = fingerprintLines(args.lines);
  const existing = await db.bankTransaction.findMany({
    where: { propertyId: args.propertyId, fingerprint: { in: prints } },
    select: { fingerprint: true },
  });
  const have = new Set(existing.map((e) => e.fingerprint));
  const fresh = args.lines.map((l, i) => ({ l, fp: prints[i] })).filter((x) => !have.has(x.fp));
  const imp = await db.bankStatementImport.create({
    data: { propertyId: args.propertyId, fileName: args.fileName.slice(0, 200), format: args.format, lineCount: fresh.length },
  });
  if (fresh.length) {
    await db.bankTransaction.createMany({
      data: fresh.map(({ l, fp }) => ({
        propertyId: args.propertyId,
        importId: imp.id,
        date: l.date,
        description: l.description.slice(0, 500),
        reference: l.reference?.slice(0, 120) ?? null,
        amountCents: l.amountCents,
        fingerprint: fp,
      })),
      skipDuplicates: true,
    });
  }
  const suggested = await autoMatch(args.propertyId);
  return { importId: imp.id, imported: fresh.length, duplicates: args.lines.length - fresh.length, suggested };
}

async function openLine(propertyId: string, txId: string, tx: Tx) {
  const line = await tx.bankTransaction.findFirst({ where: { id: txId, propertyId } });
  if (!line) throw new FinanceError("Bank line not found");
  if (line.status === "MATCHED" || line.journalEntryId) throw new FinanceError("This bank line is already posted");
  return line;
}

async function link(txId: string, data: Prisma.BankTransactionUpdateManyMutationInput & { journalEntryId: string; unitId?: string | null }, tx: Tx) {
  // guard against a double click posting twice: only link a line that is still unlinked
  const r = await tx.bankTransaction.updateMany({ where: { id: txId, journalEntryId: null }, data: { ...data, status: "MATCHED" } });
  if (r.count !== 1) throw new FinanceError("This bank line was posted by someone else a moment ago");
}

/** Receipt a money-in line against a unit's account (Dr Bank / Cr Debtors) and link it. */
export async function confirmToUnit(args: { propertyId: string; txId: string; unitId: string; userId: string }) {
  return db.$transaction(async (tx) => {
    const line = await openLine(args.propertyId, args.txId, tx);
    if (line.amountCents <= 0) throw new FinanceError("Only money received can be allocated to a unit");
    const unit = await tx.unit.findFirst({ where: { id: args.unitId, propertyId: args.propertyId } });
    if (!unit) throw new FinanceError("Unit not found in this property");
    const entry = await receiptPayment(
      {
        propertyId: args.propertyId,
        unitId: unit.id,
        amountCents: line.amountCents,
        date: line.date,
        reference: line.reference ?? unit.paymentReference,
        description: `Bank: ${line.description}`.slice(0, 200),
        userId: args.userId,
      },
      tx,
    );
    await link(line.id, { journalEntryId: entry.id, unitId: unit.id }, tx);
    return entry;
  });
}

/**
 * Post a bank line straight to another account: money out to an expense (bank charges,
 * municipal debit orders), or money in to income (bank interest). Bank and debtor/creditor
 * control accounts are excluded because they need a unit or supplier.
 */
export async function allocateToAccount(args: { propertyId: string; txId: string; accountId: string; userId: string; memo?: string }) {
  return db.$transaction(async (tx) => {
    const line = await openLine(args.propertyId, args.txId, tx);
    const account = await tx.ledgerAccount.findFirst({ where: { id: args.accountId, propertyId: args.propertyId } });
    if (!account) throw new FinanceError("Account not found");
    if (["BANK", "DEBTORS", "CREDITORS"].includes(account.subtype)) {
      throw new FinanceError("Choose an expense, income or other account. Use unit allocation for owner/tenant payments and the invoices page for suppliers.");
    }
    const bank = await tx.ledgerAccount.findFirst({ where: { propertyId: args.propertyId, subtype: "BANK" }, orderBy: { code: "asc" } });
    if (!bank) throw new FinanceError("Property has no bank account in its chart");
    const entry = await postEntry(
      {
        propertyId: args.propertyId,
        date: line.date,
        description: `Bank: ${line.description}`.slice(0, 200),
        source: "MANUAL",
        reference: line.reference,
        createdById: args.userId,
        lines: [
          { accountId: bank.id, amountCents: line.amountCents, memo: args.memo || line.description },
          { accountId: account.id, amountCents: -line.amountCents, memo: args.memo || line.description },
        ],
      },
      tx,
    );
    await link(line.id, { journalEntryId: entry.id, unitId: null }, tx);
    return entry;
  });
}

/** Ledger entries that already contain this bank movement (e.g. a supplier payment posted from the invoices page). */
export async function existingEntryCandidates(propertyId: string, line: { amountCents: number; date: Date }, tx: Tx = db) {
  const window = 20 * 86_400_000;
  return tx.journalEntry.findMany({
    where: {
      propertyId,
      bankTransaction: { is: null },
      reversedBy: { is: null },
      source: { not: "REVERSAL" },
      date: { gte: new Date(line.date.getTime() - window), lte: new Date(line.date.getTime() + window) },
      lines: { some: { amountCents: line.amountCents, account: { subtype: "BANK" } } },
    },
    orderBy: { date: "desc" },
    take: 5,
  });
}

/** Link a bank line to an entry already in the ledger, without posting anything new. */
export async function linkToExistingEntry(args: { propertyId: string; txId: string; entryId: string }) {
  return db.$transaction(async (tx) => {
    const line = await openLine(args.propertyId, args.txId, tx);
    const candidates = await existingEntryCandidates(args.propertyId, line, tx);
    if (!candidates.some((c) => c.id === args.entryId)) throw new FinanceError("That ledger entry does not match this bank line");
    await link(line.id, { journalEntryId: args.entryId }, tx);
  });
}

export async function ignoreLine(propertyId: string, txId: string) {
  const line = await openLine(propertyId, txId, db);
  await db.bankTransaction.update({ where: { id: line.id }, data: { status: "IGNORED", unitId: null } });
}

/** Turn a suggestion down: back to unmatched and excluded from future auto-matching. */
export async function rejectSuggestion(propertyId: string, txId: string) {
  const line = await openLine(propertyId, txId, db);
  await db.bankTransaction.update({ where: { id: line.id }, data: { status: "UNMATCHED", unitId: null, confidence: 0 } });
}

/**
 * Undo a match. If the entry was posted from this bank line it is reversed (entries are
 * immutable); if the line was only linked to an existing entry, the link is removed.
 */
export async function undoLine(args: { propertyId: string; txId: string; userId: string }) {
  return db.$transaction(async (tx) => {
    const line = await tx.bankTransaction.findFirst({ where: { id: args.txId, propertyId: args.propertyId }, include: { journalEntry: true } });
    if (!line) throw new FinanceError("Bank line not found");
    if (line.journalEntry && line.journalEntry.description.startsWith("Bank: ")) {
      await reverseEntry(line.journalEntry.id, "bank line unmatched", args.userId, tx);
    }
    await tx.bankTransaction.update({ where: { id: line.id }, data: { status: "UNMATCHED", journalEntryId: null, unitId: null, confidence: 0 } });
  });
}

/** Latest statement closing balance recorded from an import or typed in by staff (kept in the audit log). */
export async function latestStatementBalance(orgId: string, propertyId: string) {
  const logs = await db.auditLog.findMany({
    where: { orgId, action: { in: ["bank.import", "bank.statement_balance"] }, data: { path: ["propertyId"], equals: propertyId } },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  for (const l of logs) {
    const d = l.data as { closingBalanceCents?: number | null; closingDate?: string | null } | null;
    if (d && typeof d.closingBalanceCents === "number" && d.closingDate) {
      return { closingBalanceCents: d.closingBalanceCents, closingDate: new Date(d.closingDate), source: l.action, recordedAt: l.createdAt };
    }
  }
  return null;
}
