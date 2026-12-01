// Financial reports from the ledger. Exported for reuse by the monthly community report and
// the trustee portal. All amounts are integer cents in natural sign (see finance.ts).
import type { Prisma, PrismaClient } from "@prisma/client";
import { db } from "./db";
import { ageItems, type AgeBuckets } from "./ledger";
import {
  buildBalanceSheet,
  buildBudgetVsActual,
  buildIncomeStatement,
  financialYearBounds,
  financialYearOf,
  monthsElapsed,
  type BalanceSheet,
  type BudgetVsActual,
  type IncomeStatement,
} from "./finance";

type Tx = Prisma.TransactionClient | PrismaClient;

export type { BalanceSheet, BudgetVsActual, IncomeStatement };

async function movementByAccount(propertyId: string, from: Date | null, to: Date, tx: Tx) {
  const sums = await tx.journalLine.groupBy({
    by: ["accountId"],
    _sum: { amountCents: true },
    where: { account: { propertyId }, entry: { date: { ...(from ? { gte: from } : {}), lte: to } } },
  });
  return new Map(sums.map((s) => [s.accountId, s._sum.amountCents ?? 0]));
}

/** Income and expenses for a date range (inclusive). */
export async function incomeStatement(propertyId: string, from: Date, to: Date, tx: Tx = db): Promise<IncomeStatement> {
  const accounts = await tx.ledgerAccount.findMany({ where: { propertyId, type: { in: ["INCOME", "EXPENSE"] } } });
  const movement = await movementByAccount(propertyId, from, to, tx);
  return buildIncomeStatement(accounts, movement, from, to);
}

/** Assets, liabilities and funds at a date. Unclosed income less expenses shows as accumulated surplus. */
export async function balanceSheet(propertyId: string, asOf: Date, tx: Tx = db): Promise<BalanceSheet> {
  const accounts = await tx.ledgerAccount.findMany({ where: { propertyId } });
  const balances = await movementByAccount(propertyId, null, asOf, tx);
  return buildBalanceSheet(accounts, balances, asOf);
}

/** Current financial year label for a property. */
export async function currentFinancialYear(propertyId: string, asOf = new Date(), tx: Tx = db) {
  const p = await tx.property.findUniqueOrThrow({ where: { id: propertyId }, select: { financialYearEndMonth: true } });
  return financialYearOf(asOf, p.financialYearEndMonth);
}

/**
 * Budget against actual for financial year `year` (label = year it ends), up to `asOf`
 * (default today, capped at year-end). Budget to date is pro rata per started month.
 */
export async function budgetVsActual(propertyId: string, year: number, asOf: Date = new Date(), tx: Tx = db): Promise<BudgetVsActual> {
  const property = await tx.property.findUniqueOrThrow({ where: { id: propertyId }, select: { financialYearEndMonth: true } });
  const { from, to } = financialYearBounds(year, property.financialYearEndMonth);
  const until = asOf < to ? asOf : to;
  const [accounts, budget, movement] = await Promise.all([
    tx.ledgerAccount.findMany({ where: { propertyId, type: { in: ["INCOME", "EXPENSE"] } } }),
    tx.budget.findUnique({ where: { propertyId_year: { propertyId, year } }, include: { lines: true } }),
    until < from ? Promise.resolve(new Map<string, number>()) : movementByAccount(propertyId, from, until, tx),
  ]);
  const budgetMap = new Map<string, number>();
  for (const l of budget?.lines ?? []) budgetMap.set(l.accountId, (budgetMap.get(l.accountId) ?? 0) + l.annualCents);
  const elapsed = monthsElapsed(year, property.financialYearEndMonth, until);
  const rows = buildBudgetVsActual(accounts, budgetMap, movement, elapsed);
  const tot = (type: "INCOME" | "EXPENSE") => {
    const r = rows.filter((x) => x.type === type);
    return {
      annual: r.reduce((s, x) => s + x.annualBudgetCents, 0),
      toDate: r.reduce((s, x) => s + x.budgetToDateCents, 0),
      actual: r.reduce((s, x) => s + x.actualCents, 0),
    };
  };
  return { year, from, to, monthsElapsed: elapsed, status: budget?.status ?? null, rows, totals: { income: tot("INCOME"), expenses: tot("EXPENSE") } };
}

/**
 * Creditors (supplier) age analysis from the creditors control account, per supplier.
 * Invoices are credits, payments debits, so amounts are flipped before FIFO ageing.
 */
export async function creditorAgeAnalysis(propertyId: string, asOf: Date = new Date(), tx: Tx = db) {
  const lines = await tx.journalLine.findMany({
    where: { account: { propertyId, subtype: "CREDITORS" }, entry: { date: { lte: asOf } } },
    select: { partyId: true, amountCents: true, entry: { select: { date: true } } },
  });
  const byParty = new Map<string, { date: Date; amountCents: number }[]>();
  for (const l of lines) {
    const key = l.partyId ?? "";
    const arr = byParty.get(key) ?? [];
    arr.push({ date: l.entry.date, amountCents: -l.amountCents });
    byParty.set(key, arr);
  }
  const ids = [...byParty.keys()].filter(Boolean);
  const parties = await tx.party.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  const names = new Map(parties.map((p) => [p.id, p.name]));
  const rows: ({ partyId: string | null; name: string } & AgeBuckets)[] = [...byParty.entries()].map(([id, items]) => ({
    partyId: id || null,
    name: id ? (names.get(id) ?? "Unknown supplier") : "Unallocated",
    ...ageItems(items, asOf),
  }));
  return rows.filter((r) => r.total !== 0).sort((a, b) => b.total - a.total);
}

/** Sum of the current balance (debit +) of all accounts of a subtype. */
export async function subtypeBalance(propertyId: string, subtype: Prisma.LedgerAccountWhereInput["subtype"], asOf?: Date, tx: Tx = db) {
  const r = await tx.journalLine.aggregate({
    _sum: { amountCents: true },
    where: { account: { propertyId, subtype }, ...(asOf ? { entry: { date: { lte: asOf } } } : {}) },
  });
  return r._sum.amountCents ?? 0;
}
