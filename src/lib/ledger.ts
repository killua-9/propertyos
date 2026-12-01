import type { AccountSubtype, AccountType, JournalSource, Prisma, PrismaClient, PropertyKind } from "@prisma/client";
import { db } from "./db";

type Tx = Prisma.TransactionClient | PrismaClient;

// ---------- Chart of accounts ----------

type AccountTemplate = { code: string; name: string; type: AccountType; subtype: AccountSubtype };

const COMMON: AccountTemplate[] = [
  { code: "1000", name: "Bank: current account", type: "ASSET", subtype: "BANK" },
  { code: "1100", name: "Debtors control", type: "ASSET", subtype: "DEBTORS" },
  { code: "1200", name: "VAT input", type: "ASSET", subtype: "VAT_INPUT" },
  { code: "2000", name: "Creditors control", type: "LIABILITY", subtype: "CREDITORS" },
  { code: "2200", name: "VAT output", type: "LIABILITY", subtype: "VAT_OUTPUT" },
  { code: "4500", name: "Interest on arrears", type: "INCOME", subtype: "INTEREST_INCOME" },
  { code: "4600", name: "Penalties and fines", type: "INCOME", subtype: "PENALTY_INCOME" },
  { code: "4700", name: "Utility recoveries", type: "INCOME", subtype: "RECOVERY_INCOME" },
  { code: "6000", name: "Management fees", type: "EXPENSE", subtype: "MANAGEMENT_FEES" },
  { code: "6100", name: "Repairs and maintenance", type: "EXPENSE", subtype: "EXPENSE" },
  { code: "6200", name: "Electricity and water", type: "EXPENSE", subtype: "EXPENSE" },
  { code: "6300", name: "Insurance", type: "EXPENSE", subtype: "EXPENSE" },
  { code: "6400", name: "Security", type: "EXPENSE", subtype: "EXPENSE" },
  { code: "6500", name: "Garden and cleaning", type: "EXPENSE", subtype: "EXPENSE" },
  { code: "6600", name: "Audit and accounting", type: "EXPENSE", subtype: "EXPENSE" },
  { code: "6700", name: "Bank charges", type: "EXPENSE", subtype: "EXPENSE" },
  { code: "6800", name: "Municipal rates and refuse", type: "EXPENSE", subtype: "EXPENSE" },
  { code: "6900", name: "Legal and collection costs", type: "EXPENSE", subtype: "EXPENSE" },
];

const SCHEME: AccountTemplate[] = [
  { code: "1010", name: "Bank: reserve fund investment", type: "ASSET", subtype: "RESERVE_BANK" },
  { code: "3000", name: "Accumulated fund", type: "EQUITY", subtype: "ACCUMULATED_FUND" },
  { code: "3100", name: "Reserve fund", type: "EQUITY", subtype: "RESERVE_FUND" },
  { code: "4000", name: "Levies: administrative fund", type: "INCOME", subtype: "LEVY_INCOME" },
  { code: "4010", name: "Levies: reserve fund contribution", type: "INCOME", subtype: "LEVY_INCOME" },
  { code: "4100", name: "Special levies", type: "INCOME", subtype: "SPECIAL_LEVY_INCOME" },
];

const RENTAL: AccountTemplate[] = [
  { code: "2100", name: "Tenant deposits held in trust", type: "LIABILITY", subtype: "DEPOSITS_HELD" },
  { code: "2300", name: "Owing to landlord", type: "LIABILITY", subtype: "LANDLORD_PAYABLE" },
  { code: "3000", name: "Retained funds", type: "EQUITY", subtype: "ACCUMULATED_FUND" },
  { code: "4200", name: "Rental income", type: "INCOME", subtype: "RENT_INCOME" },
];

export function chartFor(kind: PropertyKind): AccountTemplate[] {
  const extra = kind === "SECTIONAL_TITLE" || kind === "HOA" ? SCHEME : RENTAL;
  return [...COMMON, ...extra].sort((a, b) => a.code.localeCompare(b.code));
}

/** Create the standard chart of accounts for a property (idempotent). */
export async function ensureChart(propertyId: string, tx: Tx = db) {
  const property = await tx.property.findUniqueOrThrow({ where: { id: propertyId } });
  for (const a of chartFor(property.kind)) {
    await tx.ledgerAccount.upsert({
      where: { propertyId_code: { propertyId, code: a.code } },
      update: {},
      create: { propertyId, ...a, isSystem: true },
    });
  }
}

/** Find the (first) account of a subtype for a property. Throws if missing. */
export async function accountBySubtype(propertyId: string, subtype: AccountSubtype, tx: Tx = db) {
  const acc = await tx.ledgerAccount.findFirst({
    where: { propertyId, subtype },
    orderBy: { code: "asc" },
  });
  if (!acc) throw new Error(`Property ${propertyId} has no ${subtype} account. Run ensureChart first.`);
  return acc;
}

// ---------- Posting ----------

export type LineInput = {
  accountId: string;
  amountCents: number; // + debit, - credit
  unitId?: string | null;
  partyId?: string | null;
  leaseId?: string | null;
  memo?: string | null;
};

export type EntryInput = {
  propertyId: string;
  date: Date;
  description: string;
  source: JournalSource;
  reference?: string | null;
  billingRunId?: string | null;
  createdById?: string | null;
  lines: LineInput[];
};

export class LedgerError extends Error {}

export function validateLines(lines: LineInput[]) {
  if (lines.length < 2) throw new LedgerError("A journal entry needs at least two lines");
  for (const l of lines) {
    if (!Number.isInteger(l.amountCents)) throw new LedgerError("Amounts must be integer cents");
    if (l.amountCents === 0) throw new LedgerError("Zero-amount lines are not allowed");
  }
  const sum = lines.reduce((s, l) => s + l.amountCents, 0);
  if (sum !== 0) throw new LedgerError(`Journal entry does not balance (off by ${sum} cents)`);
}

/**
 * Post a balanced journal entry. Entries are immutable: to correct one, reverse it.
 * All accounts must belong to the entry's property.
 */
export async function postEntry(input: EntryInput, tx: Tx = db) {
  validateLines(input.lines);
  const accountIds = [...new Set(input.lines.map((l) => l.accountId))];
  const accounts = await tx.ledgerAccount.findMany({ where: { id: { in: accountIds } } });
  if (accounts.length !== accountIds.length) throw new LedgerError("Unknown ledger account");
  if (accounts.some((a) => a.propertyId !== input.propertyId)) {
    throw new LedgerError("All accounts must belong to the entry's property");
  }
  return tx.journalEntry.create({
    data: {
      propertyId: input.propertyId,
      date: input.date,
      description: input.description,
      source: input.source,
      reference: input.reference ?? null,
      billingRunId: input.billingRunId ?? null,
      createdById: input.createdById ?? null,
      lines: {
        create: input.lines.map((l) => ({
          accountId: l.accountId,
          amountCents: l.amountCents,
          unitId: l.unitId ?? null,
          partyId: l.partyId ?? null,
          leaseId: l.leaseId ?? null,
          memo: l.memo ?? null,
        })),
      },
    },
    include: { lines: true },
  });
}

/** Reverse an entry by posting its mirror image. An entry can only be reversed once. */
export async function reverseEntry(entryId: string, reason: string, userId?: string, tx: Tx = db) {
  const entry = await tx.journalEntry.findUniqueOrThrow({
    where: { id: entryId },
    include: { lines: true, reversedBy: true },
  });
  if (entry.reversedBy) throw new LedgerError("Entry has already been reversed");
  if (entry.source === "REVERSAL") throw new LedgerError("Cannot reverse a reversal");
  const rev = await postEntry(
    {
      propertyId: entry.propertyId,
      date: new Date(),
      description: `Reversal: ${entry.description} (${reason})`,
      source: "REVERSAL",
      reference: entry.reference,
      createdById: userId,
      lines: entry.lines.map((l) => ({ ...l, amountCents: -l.amountCents })),
    },
    tx,
  );
  await tx.journalEntry.update({ where: { id: rev.id }, data: { reversesId: entry.id } });
  return rev;
}

// ---------- Balances ----------

/** Raw balance (debit positive) of an account, optionally up to a date. */
export async function accountBalance(accountId: string, asOf?: Date, tx: Tx = db) {
  const r = await tx.journalLine.aggregate({
    _sum: { amountCents: true },
    where: { accountId, ...(asOf ? { entry: { date: { lte: asOf } } } : {}) },
  });
  return r._sum.amountCents ?? 0;
}

/** Balance per account for a property (trial balance). Debit positive. */
export async function trialBalance(propertyId: string, asOf?: Date, tx: Tx = db) {
  const accounts = await tx.ledgerAccount.findMany({ where: { propertyId }, orderBy: { code: "asc" } });
  const sums = await tx.journalLine.groupBy({
    by: ["accountId"],
    _sum: { amountCents: true },
    where: { account: { propertyId }, ...(asOf ? { entry: { date: { lte: asOf } } } : {}) },
  });
  const byId = new Map(sums.map((s) => [s.accountId, s._sum.amountCents ?? 0]));
  return accounts.map((a) => ({ ...a, balanceCents: byId.get(a.id) ?? 0 }));
}

/** What a unit owes (positive) or has in credit (negative) on the debtors account. */
export async function unitBalance(unitId: string, asOf?: Date, tx: Tx = db) {
  const r = await tx.journalLine.aggregate({
    _sum: { amountCents: true },
    where: { unitId, account: { subtype: "DEBTORS" }, ...(asOf ? { entry: { date: { lte: asOf } } } : {}) },
  });
  return r._sum.amountCents ?? 0;
}

export type AgeBuckets = { current: number; d30: number; d60: number; d90: number; d120plus: number; total: number };

/**
 * Pure age analysis: credits settle the oldest charges first (FIFO).
 * Returns outstanding charges bucketed by age relative to asOf.
 */
export function ageItems(items: { date: Date; amountCents: number }[], asOf: Date): AgeBuckets {
  const sorted = [...items].sort((a, b) => a.date.getTime() - b.date.getTime());
  const charges: { date: Date; open: number }[] = [];
  let credit = 0;
  for (const it of sorted) {
    if (it.amountCents > 0) charges.push({ date: it.date, open: it.amountCents });
    else credit += -it.amountCents;
  }
  for (const c of charges) {
    const used = Math.min(c.open, credit);
    c.open -= used;
    credit -= used;
  }
  const b: AgeBuckets = { current: 0, d30: 0, d60: 0, d90: 0, d120plus: 0, total: 0 };
  for (const c of charges) {
    if (c.open === 0) continue;
    const days = Math.floor((asOf.getTime() - c.date.getTime()) / 86_400_000);
    if (days < 30) b.current += c.open;
    else if (days < 60) b.d30 += c.open;
    else if (days < 90) b.d60 += c.open;
    else if (days < 120) b.d90 += c.open;
    else b.d120plus += c.open;
  }
  b.total = b.current + b.d30 + b.d60 + b.d90 + b.d120plus - credit;
  if (credit > 0) b.current -= credit; // unallocated credit shows as negative current
  return b;
}

/** Debtor age analysis for every unit in a property. */
export async function debtorAgeAnalysis(propertyId: string, asOf: Date = new Date(), tx: Tx = db) {
  const lines = await tx.journalLine.findMany({
    where: { account: { propertyId, subtype: "DEBTORS" }, entry: { date: { lte: asOf } }, unitId: { not: null } },
    select: { unitId: true, amountCents: true, entry: { select: { date: true } } },
  });
  const byUnit = new Map<string, { date: Date; amountCents: number }[]>();
  for (const l of lines) {
    const arr = byUnit.get(l.unitId!) ?? [];
    arr.push({ date: l.entry.date, amountCents: l.amountCents });
    byUnit.set(l.unitId!, arr);
  }
  const units = await tx.unit.findMany({ where: { propertyId }, orderBy: { label: "asc" } });
  return units.map((u) => ({ unit: u, ...ageItems(byUnit.get(u.id) ?? [], asOf) }));
}

/** Who is billed for a unit: active tenant for rentals, current owner for schemes. */
export async function currentDebtor(unitId: string, tx: Tx = db) {
  const unit = await tx.unit.findUniqueOrThrow({ where: { id: unitId }, include: { property: true } });
  if (unit.property.kind === "RENTAL_RESIDENTIAL" || unit.property.kind === "RENTAL_COMMERCIAL") {
    const lease = await tx.lease.findFirst({
      where: { unitId, status: { in: ["ACTIVE", "NOTICE"] } },
      orderBy: { startDate: "desc" },
      include: { tenant: true },
    });
    return lease ? { party: lease.tenant, lease } : null;
  }
  const own = await tx.ownership.findFirst({
    where: { unitId, endDate: null },
    orderBy: { startDate: "desc" },
    include: { party: true },
  });
  return own ? { party: own.party, lease: null } : null;
}

/**
 * Statement lines for a unit with running balance.
 * Pass `partyIds` to limit it to one debtor's lines (portal users must not see a previous
 * owner's or tenant's history on the same unit).
 */
export async function unitStatement(unitId: string, from?: Date, to?: Date, tx: Tx = db, partyIds?: string[]) {
  const partyFilter = partyIds ? { partyId: { in: partyIds } } : {};
  let opening = 0;
  if (from) {
    const r = await tx.journalLine.aggregate({
      _sum: { amountCents: true },
      where: { unitId, ...partyFilter, account: { subtype: "DEBTORS" }, entry: { date: { lt: from } } },
    });
    opening = r._sum.amountCents ?? 0;
  }
  const lines = await tx.journalLine.findMany({
    where: {
      unitId,
      ...partyFilter,
      account: { subtype: "DEBTORS" },
      entry: { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } },
    },
    include: { entry: true },
    orderBy: [{ entry: { date: "asc" } }, { entry: { createdAt: "asc" } }],
  });
  let running = opening;
  const rows = lines.map((l) => {
    running += l.amountCents;
    return {
      id: l.id,
      date: l.entry.date,
      description: l.memo ?? l.entry.description,
      reference: l.entry.reference,
      source: l.entry.source,
      debitCents: l.amountCents > 0 ? l.amountCents : 0,
      creditCents: l.amountCents < 0 ? -l.amountCents : 0,
      balanceCents: running,
    };
  });
  return { openingCents: opening, rows, closingCents: running };
}

/** What a specific debtor (party) owes on a unit. */
export async function partyUnitBalance(unitId: string, partyIds: string[], tx: Tx = db) {
  const r = await tx.journalLine.aggregate({
    _sum: { amountCents: true },
    where: { unitId, partyId: { in: partyIds }, account: { subtype: "DEBTORS" } },
  });
  return r._sum.amountCents ?? 0;
}
