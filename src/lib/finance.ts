// Pure finance helpers (no database access) shared by the finance pages and reports.
// Money is integer cents. Ledger convention: + debit, - credit.
import type { AccountType } from "@prisma/client";
import type { LineInput } from "./ledger";
import { allocateByWeights, parseToCents } from "./money";

/** Validation problem in user-entered finance data (safe to show to the user). */
export class FinanceError extends Error {}

// ---------- Periods and financial years ----------

/** "YYYY-MM" for a date (UTC). */
export function periodOf(date: Date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** First instant and last instant (UTC) of a "YYYY-MM" period. */
export function periodBounds(period: string) {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m) throw new Error(`Invalid period ${period}, expected YYYY-MM`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) throw new Error(`Invalid period ${period}, expected YYYY-MM`);
  return { from: new Date(Date.UTC(y, mo - 1, 1)), to: new Date(Date.UTC(y, mo, 0, 23, 59, 59, 999)) };
}

/** Financial-year label (the calendar year in which it ends) for a date. */
export function financialYearOf(date: Date, yearEndMonth: number) {
  const m = date.getUTCMonth() + 1;
  return m <= yearEndMonth ? date.getUTCFullYear() : date.getUTCFullYear() + 1;
}

/**
 * Start and end of financial year `year` (label = year it ends).
 * With the default February year-end (Rules r49), FY2027 runs 1 Mar 2026 to 28 Feb 2027.
 */
export function financialYearBounds(year: number, yearEndMonth: number) {
  const from = yearEndMonth === 12 ? new Date(Date.UTC(year, 0, 1)) : new Date(Date.UTC(year - 1, yearEndMonth, 1));
  const to = new Date(Date.UTC(year, yearEndMonth, 0, 23, 59, 59, 999));
  return { from, to };
}

/** Whole and part months of the financial year elapsed by `asOf` (0..12), counted per started month. */
export function monthsElapsed(year: number, yearEndMonth: number, asOf: Date) {
  const { from, to } = financialYearBounds(year, yearEndMonth);
  if (asOf < from) return 0;
  if (asOf > to) return 12;
  return (asOf.getUTCFullYear() - from.getUTCFullYear()) * 12 + (asOf.getUTCMonth() - from.getUTCMonth()) + 1;
}

/** Parse an HTML date input ("YYYY-MM-DD") as midday UTC so it shows the same day in Windhoek. */
export function parseDateInput(value: string | null | undefined, fallback?: Date): Date {
  if (!value) {
    if (fallback) return fallback;
    throw new Error("Date is required");
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) throw new Error(`Invalid date ${value}`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  if (d.getUTCMonth() !== Number(m[2]) - 1) throw new Error(`Invalid date ${value}`);
  return d;
}

/** Last instant of a "YYYY-MM-DD" day (UTC), for inclusive "to" filters. */
export function endOfDay(d: Date) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999));
}

export function startOfDay(d: Date) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function toDateInput(d: Date) {
  return d.toISOString().slice(0, 10);
}

// ---------- Statements built from account balances ----------

export type AccountLike = { id: string; code: string; name: string; type: AccountType; subtype: string };
export type AccountAmount = { accountId: string; code: string; name: string; subtype: string; amountCents: number };

const TYPE_ORDER: AccountType[] = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"];

/**
 * Natural-sign balance: assets and expenses are shown as debit balances (positive),
 * liabilities, equity and income as credit balances (positive).
 */
export function naturalBalance(type: AccountType, rawCents: number) {
  return type === "ASSET" || type === "EXPENSE" ? rawCents : -rawCents;
}

/** Group trial balance rows by account type with natural-sign totals. */
export function groupTrialBalance<T extends AccountLike & { balanceCents: number }>(rows: T[]) {
  const groups = TYPE_ORDER.map((type) => {
    const accounts = rows.filter((r) => r.type === type);
    return {
      type,
      accounts: accounts.map((a) => ({ ...a, naturalCents: naturalBalance(type, a.balanceCents) })),
      totalCents: accounts.reduce((s, a) => s + naturalBalance(type, a.balanceCents), 0),
    };
  });
  const debits = rows.reduce((s, r) => s + (r.balanceCents > 0 ? r.balanceCents : 0), 0);
  const credits = rows.reduce((s, r) => s + (r.balanceCents < 0 ? -r.balanceCents : 0), 0);
  return { groups, debitsCents: debits, creditsCents: credits, balanced: debits === credits };
}

export type IncomeStatement = {
  from: Date;
  to: Date;
  income: AccountAmount[];
  expenses: AccountAmount[];
  totalIncomeCents: number;
  totalExpensesCents: number;
  surplusCents: number; // income - expenses; negative = deficit
};

/** Build an income statement from accounts and the raw (debit +) movement per account in the period. */
export function buildIncomeStatement(accounts: AccountLike[], movement: Map<string, number>, from: Date, to: Date): IncomeStatement {
  const row = (a: AccountLike): AccountAmount => ({
    accountId: a.id,
    code: a.code,
    name: a.name,
    subtype: a.subtype,
    amountCents: naturalBalance(a.type, movement.get(a.id) ?? 0),
  });
  const sorted = [...accounts].sort((a, b) => a.code.localeCompare(b.code));
  const income = sorted.filter((a) => a.type === "INCOME").map(row).filter((r) => r.amountCents !== 0);
  const expenses = sorted.filter((a) => a.type === "EXPENSE").map(row).filter((r) => r.amountCents !== 0);
  const totalIncomeCents = income.reduce((s, r) => s + r.amountCents, 0);
  const totalExpensesCents = expenses.reduce((s, r) => s + r.amountCents, 0);
  return { from, to, income, expenses, totalIncomeCents, totalExpensesCents, surplusCents: totalIncomeCents - totalExpensesCents };
}

export type BalanceSheet = {
  asOf: Date;
  assets: AccountAmount[];
  liabilities: AccountAmount[];
  equity: AccountAmount[];
  /** Income less expenses not yet closed off to a fund (the ledger has no year-end closing entries). */
  accumulatedSurplusCents: number;
  totalAssetsCents: number;
  totalLiabilitiesCents: number;
  totalEquityCents: number; // includes accumulated surplus
  balanced: boolean;
};

/** Build a balance sheet from cumulative raw balances (debit +) per account up to asOf. */
export function buildBalanceSheet(accounts: AccountLike[], balances: Map<string, number>, asOf: Date): BalanceSheet {
  const sorted = [...accounts].sort((a, b) => a.code.localeCompare(b.code));
  const rows = (type: AccountType) =>
    sorted
      .filter((a) => a.type === type)
      .map((a) => ({ accountId: a.id, code: a.code, name: a.name, subtype: a.subtype, amountCents: naturalBalance(type, balances.get(a.id) ?? 0) }))
      .filter((r) => r.amountCents !== 0);
  const assets = rows("ASSET");
  const liabilities = rows("LIABILITY");
  const equity = rows("EQUITY");
  const sumType = (type: AccountType) => sorted.filter((a) => a.type === type).reduce((s, a) => s + (balances.get(a.id) ?? 0), 0);
  const accumulatedSurplusCents = -(sumType("INCOME") + sumType("EXPENSE"));
  const totalAssetsCents = assets.reduce((s, r) => s + r.amountCents, 0);
  const totalLiabilitiesCents = liabilities.reduce((s, r) => s + r.amountCents, 0);
  const totalEquityCents = equity.reduce((s, r) => s + r.amountCents, 0) + accumulatedSurplusCents;
  return {
    asOf,
    assets,
    liabilities,
    equity,
    accumulatedSurplusCents,
    totalAssetsCents,
    totalLiabilitiesCents,
    totalEquityCents,
    balanced: totalAssetsCents === totalLiabilitiesCents + totalEquityCents,
  };
}

export type BudgetVsActualRow = {
  accountId: string;
  code: string;
  name: string;
  type: "INCOME" | "EXPENSE";
  annualBudgetCents: number;
  budgetToDateCents: number;
  actualCents: number;
  /** Favourable variance positive: income above budget or expenses below budget. */
  varianceCents: number;
};

export type BudgetVsActual = {
  year: number;
  from: Date;
  to: Date;
  monthsElapsed: number;
  status: string | null;
  rows: BudgetVsActualRow[];
  totals: {
    income: { annual: number; toDate: number; actual: number };
    expenses: { annual: number; toDate: number; actual: number };
  };
};

/** Combine budget lines with actual movement. Budget to date is the annual figure pro rata per started month. */
export function buildBudgetVsActual(
  accounts: AccountLike[],
  budget: Map<string, number>,
  actualMovement: Map<string, number>,
  elapsed: number,
): BudgetVsActualRow[] {
  return [...accounts]
    .filter((a) => a.type === "INCOME" || a.type === "EXPENSE")
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((a) => {
      const type = a.type as "INCOME" | "EXPENSE";
      const annual = budget.get(a.id) ?? 0;
      const toDate = Math.round((annual * elapsed) / 12);
      const actual = naturalBalance(a.type, actualMovement.get(a.id) ?? 0);
      const variance = type === "INCOME" ? actual - toDate : toDate - actual;
      return { accountId: a.id, code: a.code, name: a.name, type, annualBudgetCents: annual, budgetToDateCents: toDate, actualCents: actual, varianceCents: variance };
    })
    .filter((r) => r.annualBudgetCents !== 0 || r.actualCents !== 0);
}

// ---------- Budgets and levies ----------

/** Copy budget lines with a percentage increase, rounded to whole Namibian dollars. */
export function increaseBudget(lines: { accountId: string; annualCents: number }[], percent: number) {
  if (!Number.isFinite(percent) || percent < -100) throw new Error("Invalid percentage");
  return lines.map((l) => ({ accountId: l.accountId, annualCents: Math.round((l.annualCents * (100 + percent)) / 100 / 100) * 100 }));
}

/**
 * Monthly levy per unit from levy-income budget lines, split by participation quota.
 * Mirrors runLevyBilling exactly: each line's annual amount / 12 (rounded) is split with
 * allocateByWeights, then the parts are summed per unit.
 */
export function levySchedule(levyLinesAnnualCents: number[], quotas: number[]) {
  if (quotas.length === 0) return { perUnit: [] as number[], perLine: [] as number[][], monthlyTotalCents: 0 };
  const usable = quotas.some((q) => q > 0);
  const perLine = levyLinesAnnualCents.map((annual) => (usable ? allocateByWeights(Math.round(annual / 12), quotas) : quotas.map(() => 0)));
  const perUnit = quotas.map((_, i) => perLine.reduce((s, parts) => s + parts[i], 0));
  return { perUnit, perLine, monthlyTotalCents: perUnit.reduce((s, x) => s + x, 0) };
}

// ---------- Manual journals ----------

export type JournalFormRow = { accountId?: string; debit?: string; credit?: string; memo?: string; unitId?: string };

/** Turn manual journal form rows into ledger lines. Blank rows are skipped; must balance. */
export function parseJournalRows(rows: JournalFormRow[]): LineInput[] {
  const lines: LineInput[] = [];
  rows.forEach((r, i) => {
    const debit = (r.debit ?? "").trim();
    const credit = (r.credit ?? "").trim();
    const accountId = (r.accountId ?? "").trim();
    if (!debit && !credit && !accountId) return;
    if (!accountId) throw new FinanceError(`Line ${i + 1}: choose an account`);
    if (debit && credit) throw new FinanceError(`Line ${i + 1}: enter either a debit or a credit, not both`);
    if (!debit && !credit) throw new FinanceError(`Line ${i + 1}: enter an amount`);
    let cents: number;
    try {
      cents = parseToCents(debit || credit);
    } catch {
      throw new FinanceError(`Line ${i + 1}: "${debit || credit}" is not a valid amount`);
    }
    if (cents <= 0) throw new FinanceError(`Line ${i + 1}: amounts must be positive; use the other column instead`);
    lines.push({
      accountId,
      amountCents: debit ? cents : -cents,
      memo: r.memo?.trim() || null,
      unitId: r.unitId?.trim() || null,
    });
  });
  const sum = lines.reduce((s, l) => s + l.amountCents, 0);
  if (lines.length < 2) throw new FinanceError("A journal needs at least two lines");
  if (sum !== 0) throw new FinanceError(`Debits and credits differ by ${(Math.abs(sum) / 100).toFixed(2)}`);
  return lines;
}

/** Read journal rows from a FormData with fields acc_<i>, dr_<i>, cr_<i>, memo_<i>, unit_<i>. */
export function journalRowsFromForm(get: (key: string) => string | null, maxRows = 50): JournalFormRow[] {
  const rows: JournalFormRow[] = [];
  for (let i = 0; i < maxRows; i++) {
    const accountId = get(`acc_${i}`);
    const debit = get(`dr_${i}`);
    const credit = get(`cr_${i}`);
    if (accountId === null && debit === null && credit === null) continue;
    rows.push({ accountId: accountId ?? "", debit: debit ?? "", credit: credit ?? "", memo: get(`memo_${i}`) ?? "", unitId: get(`unit_${i}`) ?? "" });
  }
  return rows;
}

// ---------- Rentals: landlord statement and payout ----------

export type LandlordPayoutInput = {
  collectedCents: number; // rent and other tenant receipts in the period
  managementFeeBp: number; // agent commission on collections
  expensesCents: number; // property expenses for the landlord's account in the period (excl. management fee)
  retainCents?: number; // float kept back for upcoming expenses
  availableCents: number; // trust cash free to pay out (bank less deposits, creditors and amounts already owed)
};

export function computeLandlordPayout(i: LandlordPayoutInput) {
  const feeCents = Math.round((Math.max(0, i.collectedCents) * i.managementFeeBp) / 10_000);
  const retain = Math.max(0, i.retainCents ?? 0);
  const netCents = i.collectedCents - feeCents - i.expensesCents - retain;
  const problems: string[] = [];
  if (netCents <= 0) problems.push("Nothing to pay out: expenses, fee and float use up all collections");
  // The fee leaves the trust account too, so both must be covered by free cash.
  if (netCents + feeCents > i.availableCents) problems.push("Not enough free trust money in the bank account for this payout");
  return { feeCents, retainCents: retain, netCents, problems };
}

/**
 * Double-entry treatment of a landlord payout (rentals).
 *
 * Throughout the month rent is billed (Dr Debtors / Cr Rent income), collected
 * (Dr Bank / Cr Debtors) and expenses are posted (Dr Expense / Cr Bank or Creditors).
 * The property ledger is the landlord's trust ledger, so its net income belongs to the
 * landlord and accumulates in the equity account "Retained funds".
 *
 * At payout we post two entries:
 *  1. Fee and distribution (accrual):
 *       Dr Management fees (expense)       fee      <- the agent's commission is an expense of the landlord
 *       Cr Bank                            fee      <- the agent draws its fee from the trust account
 *       Dr Retained funds (equity)         net      <- the landlord's share is distributed out of equity...
 *       Cr Owing to landlord (liability)   net      <- ...and becomes a debt to the landlord
 *  2. Payment:
 *       Dr Owing to landlord               net
 *       Cr Bank                            net
 *
 * Income stays on the income statement (rent is the landlord's income, not the agent's), the
 * fee is visible as an expense, and the liability account shows any declared-but-unpaid amount.
 * Tenant deposits never leave Deposits held in trust. If the agent is VAT registered, VAT on the
 * fee would need its own line; this is not modelled yet (confirm with the accountant).
 */
export function landlordPayoutLines(
  accounts: { bank: string; managementFees: string; retained: string; landlordPayable: string },
  amounts: { feeCents: number; netCents: number },
  landlordPartyId?: string | null,
) {
  if (amounts.netCents <= 0) throw new FinanceError("Payout must be positive");
  const accrual: LineInput[] = [
    { accountId: accounts.retained, amountCents: amounts.netCents, memo: "Distribution to landlord" },
    { accountId: accounts.landlordPayable, amountCents: -amounts.netCents, partyId: landlordPartyId ?? null, memo: "Owing to landlord" },
  ];
  if (amounts.feeCents > 0) {
    accrual.unshift(
      { accountId: accounts.managementFees, amountCents: amounts.feeCents, memo: "Management fee" },
      { accountId: accounts.bank, amountCents: -amounts.feeCents, memo: "Management fee drawn" },
    );
  }
  const payment: LineInput[] = [
    { accountId: accounts.landlordPayable, amountCents: amounts.netCents, partyId: landlordPartyId ?? null, memo: "Paid to landlord" },
    { accountId: accounts.bank, amountCents: -amounts.netCents, memo: "Paid to landlord" },
  ];
  return { accrual, payment };
}

// ---------- Payables ----------

/**
 * Rules r25 allows the managing agent to sign with one trustee. The agent may co-sign only
 * when exactly one trustee has already approved, nobody rejected, and the agent has not decided.
 */
export function agentMayCosign(args: {
  status: string;
  approvals: { userId: string; decision: string }[];
  trusteeUserIds: string[];
  staffUserId: string;
  approvalsRequired: number;
}) {
  if (args.status !== "PENDING_APPROVAL") return false;
  if (args.approvals.some((a) => a.decision === "REJECT")) return false;
  if (args.approvals.some((a) => a.userId === args.staffUserId)) return false;
  const trusteeApprovals = args.approvals.filter((a) => a.decision === "APPROVE" && args.trusteeUserIds.includes(a.userId));
  if (trusteeApprovals.length !== 1) return false;
  // The agent's signature must be the last one needed, so that it never replaces two trustees.
  const approvals = args.approvals.filter((a) => a.decision === "APPROVE").length;
  return approvals + 1 >= args.approvalsRequired && args.approvalsRequired <= 2;
}

/** Split an invoice total into VAT at a rate (basis points) for a VAT-inclusive amount. */
export function vatFromInclusive(amountInclCents: number, rateBp = 1500) {
  return Math.round((amountInclCents * rateBp) / (10_000 + rateBp));
}
