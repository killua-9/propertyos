import { describe, expect, it } from "vitest";
import {
  agentMayCosign,
  buildBalanceSheet,
  buildBudgetVsActual,
  buildIncomeStatement,
  computeLandlordPayout,
  FinanceError,
  financialYearBounds,
  financialYearOf,
  groupTrialBalance,
  increaseBudget,
  journalRowsFromForm,
  landlordPayoutLines,
  levySchedule,
  monthsElapsed,
  naturalBalance,
  parseDateInput,
  parseJournalRows,
  periodBounds,
  periodOf,
  vatFromInclusive,
} from "../finance";
import { validateLines } from "../ledger";
import { allocateByWeights } from "../money";

const acc = (id: string, code: string, type: "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE", subtype = "OTHER") => ({ id, code, name: id, type, subtype });

describe("periods and financial years", () => {
  it("formats and bounds a period", () => {
    expect(periodOf(new Date("2026-12-01T10:00:00Z"))).toBe("2026-12");
    const b = periodBounds("2026-02");
    expect(b.from.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(b.to.toISOString()).toBe("2026-02-28T23:59:59.999Z");
    expect(() => periodBounds("2026-13")).toThrow();
    expect(() => periodBounds("26-1")).toThrow();
  });
  it("uses the February year-end by default (Rules r49)", () => {
    const fy = financialYearBounds(2027, 2);
    expect(fy.from.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(fy.to.toISOString()).toBe("2027-02-28T23:59:59.999Z");
    expect(financialYearOf(new Date("2026-12-01T00:00:00Z"), 2)).toBe(2027);
    expect(financialYearOf(new Date("2027-02-28T00:00:00Z"), 2)).toBe(2027);
  });
  it("handles a December year-end and leap years", () => {
    const fy = financialYearBounds(2026, 12);
    expect(fy.from.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(fy.to.toISOString()).toBe("2026-12-31T23:59:59.999Z");
    expect(financialYearBounds(2028, 2).to.toISOString()).toBe("2028-02-29T23:59:59.999Z");
  });
  it("counts started months elapsed", () => {
    expect(monthsElapsed(2027, 2, new Date("2026-03-01T00:00:00Z"))).toBe(1);
    expect(monthsElapsed(2027, 2, new Date("2026-12-01T00:00:00Z"))).toBe(10);
    expect(monthsElapsed(2027, 2, new Date("2025-12-01T00:00:00Z"))).toBe(0);
    expect(monthsElapsed(2027, 2, new Date("2027-06-01T00:00:00Z"))).toBe(12);
  });
  it("parses date inputs at midday UTC and rejects bad dates", () => {
    expect(parseDateInput("2026-11-30").toISOString()).toBe("2026-11-30T12:00:00.000Z");
    expect(() => parseDateInput("2026-02-30")).toThrow();
    expect(() => parseDateInput("")).toThrow();
    const fb = new Date("2026-01-01T00:00:00Z");
    expect(parseDateInput("", fb)).toBe(fb);
  });
});

describe("statements", () => {
  const accounts = [
    acc("bank", "1000", "ASSET", "BANK"),
    acc("debtors", "1100", "ASSET", "DEBTORS"),
    acc("creditors", "2000", "LIABILITY", "CREDITORS"),
    acc("fund", "3000", "EQUITY", "ACCUMULATED_FUND"),
    acc("levy", "4000", "INCOME", "LEVY_INCOME"),
    acc("interest", "4500", "INCOME", "INTEREST_INCOME"),
    acc("repairs", "6100", "EXPENSE", "EXPENSE"),
    acc("security", "6400", "EXPENSE", "EXPENSE"),
  ];
  // opening: bank 1000 / fund 1000; levies 500 billed, 400 paid; repairs 150 on credit; security 100 paid
  const balances = new Map([
    ["bank", 100_000 + 40_000 - 10_000],
    ["debtors", 50_000 - 40_000],
    ["creditors", -15_000],
    ["fund", -100_000],
    ["levy", -50_000],
    ["repairs", 15_000],
    ["security", 10_000],
  ]);

  it("natural sign shows credit balances as positive for liabilities, equity and income", () => {
    expect(naturalBalance("ASSET", 100)).toBe(100);
    expect(naturalBalance("INCOME", -100)).toBe(100);
    expect(naturalBalance("EXPENSE", 100)).toBe(100);
    expect(naturalBalance("LIABILITY", -100)).toBe(100);
  });

  it("groups the trial balance and checks it balances", () => {
    const tb = groupTrialBalance(accounts.map((a) => ({ ...a, balanceCents: balances.get(a.id) ?? 0 })));
    expect(tb.groups.map((g) => g.type)).toEqual(["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"]);
    expect(tb.groups[0].totalCents).toBe(140_000);
    expect(tb.groups[3].totalCents).toBe(50_000);
    expect(tb.debitsCents).toBe(tb.creditsCents);
    expect(tb.balanced).toBe(true);
  });

  it("builds an income statement with surplus", () => {
    const is = buildIncomeStatement(accounts, balances, new Date(), new Date());
    expect(is.income.map((r) => r.code)).toEqual(["4000"]); // zero rows dropped
    expect(is.totalIncomeCents).toBe(50_000);
    expect(is.totalExpensesCents).toBe(25_000);
    expect(is.surplusCents).toBe(25_000);
  });

  it("builds a balanced balance sheet including the unclosed surplus", () => {
    const bs = buildBalanceSheet(accounts, balances, new Date());
    expect(bs.totalAssetsCents).toBe(140_000);
    expect(bs.totalLiabilitiesCents).toBe(15_000);
    expect(bs.accumulatedSurplusCents).toBe(25_000);
    expect(bs.totalEquityCents).toBe(125_000);
    expect(bs.balanced).toBe(true);
  });

  it("flags an out-of-balance balance sheet", () => {
    const broken = new Map(balances);
    broken.set("bank", 1);
    expect(buildBalanceSheet(accounts, broken, new Date()).balanced).toBe(false);
  });

  it("compares budget to actual pro rata with favourable variances positive", () => {
    const budget = new Map([
      ["levy", 120_000],
      ["repairs", 24_000],
      ["security", 12_000],
    ]);
    const rows = buildBudgetVsActual(accounts, budget, balances, 6);
    const levy = rows.find((r) => r.code === "4000")!;
    expect(levy.budgetToDateCents).toBe(60_000);
    expect(levy.actualCents).toBe(50_000);
    expect(levy.varianceCents).toBe(-10_000); // income short
    const repairs = rows.find((r) => r.code === "6100")!;
    expect(repairs.budgetToDateCents).toBe(12_000);
    expect(repairs.varianceCents).toBe(-3_000); // overspent
    const security = rows.find((r) => r.code === "6400")!;
    expect(security.varianceCents).toBe(-4_000);
    expect(rows.find((r) => r.code === "4500")).toBeUndefined(); // no budget and no actual
  });
});

describe("budgets and levies", () => {
  it("increases a budget by a percentage rounded to whole dollars", () => {
    expect(increaseBudget([{ accountId: "a", annualCents: 54_000_000 }], 8)).toEqual([{ accountId: "a", annualCents: 58_320_000 }]);
    expect(increaseBudget([{ accountId: "a", annualCents: 123_456 }], 7.5)[0].annualCents).toBe(132_700);
    expect(increaseBudget([{ accountId: "a", annualCents: 100_000 }], 0)[0].annualCents).toBe(100_000);
    expect(() => increaseBudget([], Number.NaN)).toThrow();
  });

  it("computes monthly levies per unit exactly like the levy run", () => {
    const pq = [7.8, 7.8, 9.1, 9.1, 8.2, 8.2, 8.2, 8.2, 7.4, 7.4, 9.3, 9.3];
    const s = levySchedule([54_000_000, 6_000_000], pq);
    const admin = allocateByWeights(4_500_000, pq);
    const reserve = allocateByWeights(500_000, pq);
    expect(s.perUnit).toEqual(admin.map((a, i) => a + reserve[i]));
    expect(s.monthlyTotalCents).toBe(5_000_000);
    expect(s.perUnit[2]).toBeGreaterThan(s.perUnit[0]);
  });

  it("returns zeros when no unit has a quota", () => {
    expect(levySchedule([1200], [0, 0]).perUnit).toEqual([0, 0]);
    expect(levySchedule([1200], []).perUnit).toEqual([]);
  });
});

describe("manual journals", () => {
  it("parses debit and credit rows into balanced ledger lines", () => {
    const lines = parseJournalRows([
      { accountId: "repairs", debit: "1 150.00", memo: " Gate " },
      { accountId: "bank", credit: "1150" },
      { accountId: "", debit: "", credit: "" },
    ]);
    expect(lines).toEqual([
      { accountId: "repairs", amountCents: 115_000, memo: "Gate", unitId: null },
      { accountId: "bank", amountCents: -115_000, memo: null, unitId: null },
    ]);
    expect(() => validateLines(lines)).not.toThrow();
  });

  it("rejects unbalanced, one-sided and malformed journals", () => {
    expect(() => parseJournalRows([{ accountId: "a", debit: "10" }, { accountId: "b", credit: "9.99" }])).toThrow(/differ by 0.01/);
    expect(() => parseJournalRows([{ accountId: "a", debit: "10" }])).toThrow(FinanceError);
    expect(() => parseJournalRows([{ accountId: "a", debit: "10", credit: "10" }, { accountId: "b", credit: "10" }])).toThrow(/not both/);
    expect(() => parseJournalRows([{ accountId: "", debit: "10" }, { accountId: "b", credit: "10" }])).toThrow(/choose an account/);
    expect(() => parseJournalRows([{ accountId: "a", debit: "ten" }, { accountId: "b", credit: "10" }])).toThrow(/not a valid amount/);
    expect(() => parseJournalRows([{ accountId: "a", debit: "-10" }, { accountId: "b", debit: "10" }])).toThrow(/positive/);
  });

  it("reads rows from form fields", () => {
    const f = new Map([
      ["acc_0", "a"],
      ["dr_0", "5"],
      ["acc_2", "b"],
      ["cr_2", "5"],
      ["unit_2", "u1"],
    ]);
    const rows = journalRowsFromForm((k) => f.get(k) ?? null, 5);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ accountId: "b", credit: "5", unitId: "u1" });
    expect(parseJournalRows(rows)[1]).toMatchObject({ amountCents: -500, unitId: "u1" });
  });
});

describe("landlord payout", () => {
  it("deducts the management fee, expenses and float from collections", () => {
    const p = computeLandlordPayout({ collectedCents: 3_500_000, managementFeeBp: 1000, expensesCents: 250_000, retainCents: 100_000, availableCents: 10_000_000 });
    expect(p.feeCents).toBe(350_000);
    expect(p.netCents).toBe(3_500_000 - 350_000 - 250_000 - 100_000);
    expect(p.problems).toEqual([]);
  });

  it("refuses payouts that are not positive or exceed free trust money", () => {
    expect(computeLandlordPayout({ collectedCents: 100_000, managementFeeBp: 1000, expensesCents: 200_000, availableCents: 1e9 }).problems[0]).toMatch(/Nothing to pay out/);
    const p = computeLandlordPayout({ collectedCents: 1_000_000, managementFeeBp: 1000, expensesCents: 0, availableCents: 950_000 });
    expect(p.problems.join()).toMatch(/Not enough free trust money/);
  });

  it("posts balanced entries: fee to expense, distribution out of equity, payable cleared by bank", () => {
    const accounts = { bank: "bank", managementFees: "fees", retained: "retained", landlordPayable: "payable" };
    const { accrual, payment } = landlordPayoutLines(accounts, { feeCents: 350_000, netCents: 2_800_000 }, "landlord");
    expect(() => validateLines(accrual)).not.toThrow();
    expect(() => validateLines(payment)).not.toThrow();
    const net = (lines: typeof accrual, id: string) => lines.filter((l) => l.accountId === id).reduce((s, l) => s + l.amountCents, 0);
    const all = [...accrual, ...payment];
    expect(net(all, "fees")).toBe(350_000); // expense debited
    expect(net(all, "retained")).toBe(2_800_000); // equity reduced (debit)
    expect(net(all, "payable")).toBe(0); // declared and paid in full
    expect(net(all, "bank")).toBe(-3_150_000); // fee + net leave the trust account
    expect(payment.find((l) => l.accountId === "payable")?.partyId).toBe("landlord");
  });

  it("omits fee lines when there is no fee and rejects a non-positive payout", () => {
    const accounts = { bank: "bank", managementFees: "fees", retained: "retained", landlordPayable: "payable" };
    expect(landlordPayoutLines(accounts, { feeCents: 0, netCents: 100 }).accrual).toHaveLength(2);
    expect(() => landlordPayoutLines(accounts, { feeCents: 10, netCents: 0 })).toThrow(FinanceError);
  });
});

describe("payables", () => {
  const base = { status: "PENDING_APPROVAL", trusteeUserIds: ["t1", "t2"], staffUserId: "agent", approvalsRequired: 2 };
  it("lets the agent co-sign only after exactly one trustee approved", () => {
    expect(agentMayCosign({ ...base, approvals: [] })).toBe(false);
    expect(agentMayCosign({ ...base, approvals: [{ userId: "t1", decision: "APPROVE" }] })).toBe(true);
    expect(agentMayCosign({ ...base, approvals: [{ userId: "t1", decision: "APPROVE" }, { userId: "agent", decision: "APPROVE" }] })).toBe(false);
    expect(agentMayCosign({ ...base, approvals: [{ userId: "x", decision: "APPROVE" }] })).toBe(false); // not a trustee
    expect(agentMayCosign({ ...base, approvals: [{ userId: "t1", decision: "APPROVE" }, { userId: "t2", decision: "REJECT" }] })).toBe(false);
    expect(agentMayCosign({ ...base, status: "APPROVED", approvals: [{ userId: "t1", decision: "APPROVE" }] })).toBe(false);
    expect(agentMayCosign({ ...base, approvalsRequired: 3, approvals: [{ userId: "t1", decision: "APPROVE" }] })).toBe(false);
  });
  it("extracts 15% VAT from a VAT-inclusive amount", () => {
    expect(vatFromInclusive(4_830_000)).toBe(630_000);
    expect(vatFromInclusive(368_000)).toBe(48_000);
  });
});
