import type { Prisma, PrismaClient } from "@prisma/client";
import { db } from "./db";
import { accountBySubtype, currentDebtor, postEntry, unitBalance } from "./ledger";
import { allocateByWeights } from "./money";

type Tx = Prisma.TransactionClient | PrismaClient;

export class BillingError extends Error {}

function periodDate(period: string, day = 1) {
  const [y, m] = period.split("-").map(Number);
  if (!y || !m || m < 1 || m > 12) throw new BillingError(`Invalid period ${period}, expected YYYY-MM`);
  return new Date(Date.UTC(y, m - 1, Math.min(day, 28)));
}

function monthEnd(period: string) {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0, 23, 59, 59));
}

/** Financial-year label (year it ends) for a date, given the year-end month. */
export function financialYearFor(date: Date, yearEndMonth: number) {
  const m = date.getUTCMonth() + 1;
  return m <= yearEndMonth ? date.getUTCFullYear() : date.getUTCFullYear() + 1;
}

/**
 * Monthly levy run for a sectional title scheme or HOA.
 * Each LEVY_INCOME budget line (annual) is divided by 12 and split across units by
 * participation quota (Sectional Titles Rules r28). One entry per unit.
 */
export async function runLevyBilling(propertyId: string, period: string, userId?: string) {
  return db.$transaction(async (tx) => {
    const property = await tx.property.findUniqueOrThrow({ where: { id: propertyId } });
    if (property.kind !== "SECTIONAL_TITLE" && property.kind !== "HOA") {
      throw new BillingError("Levy billing applies to schemes and HOAs only");
    }
    const existing = await tx.billingRun.findUnique({
      where: { propertyId_kind_period: { propertyId, kind: "LEVY", period } },
    });
    if (existing) throw new BillingError(`Levies for ${period} have already been billed`);

    const date = periodDate(period);
    const fy = financialYearFor(date, property.financialYearEndMonth);
    const budget = await tx.budget.findUnique({
      where: { propertyId_year: { propertyId, year: fy } },
      include: { lines: { include: { account: true } } },
    });
    if (!budget || budget.status !== "APPROVED") {
      throw new BillingError(`No approved budget for financial year ${fy}`);
    }
    const levyLines = budget.lines.filter((l) => l.account.subtype === "LEVY_INCOME" && l.annualCents > 0);
    if (levyLines.length === 0) throw new BillingError("Approved budget has no levy income lines");

    const units = await tx.unit.findMany({ where: { propertyId }, orderBy: { label: "asc" } });
    if (units.some((u) => u.participationQuota <= 0)) {
      throw new BillingError("Every unit needs a participation quota before levies can be billed");
    }
    const debtors = await accountBySubtype(propertyId, "DEBTORS", tx);
    const weights = units.map((u) => u.participationQuota);

    // per levy line, split monthly amount across units
    const splits = levyLines.map((l) => ({
      line: l,
      parts: allocateByWeights(Math.round(l.annualCents / 12), weights),
    }));

    const run = await tx.billingRun.create({ data: { propertyId, kind: "LEVY", period } });
    let total = 0;
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      const debtor = await currentDebtor(unit.id, tx);
      const credits = splits
        .map((s) => ({ accountId: s.line.accountId, amountCents: -s.parts[i], memo: s.line.account.name }))
        .filter((c) => c.amountCents !== 0);
      const unitTotal = -credits.reduce((s, c) => s + c.amountCents, 0);
      if (unitTotal === 0) continue;
      total += unitTotal;
      await postEntry(
        {
          propertyId,
          date,
          description: `Levy ${period}`,
          source: "LEVY_RUN",
          reference: unit.paymentReference,
          billingRunId: run.id,
          createdById: userId,
          lines: [
            {
              accountId: debtors.id,
              amountCents: unitTotal,
              unitId: unit.id,
              partyId: debtor?.party.id,
              memo: `Levy ${period}`,
            },
            ...credits,
          ],
        },
        tx,
      );
    }
    return tx.billingRun.update({ where: { id: run.id }, data: { totalCents: total } });
  });
}

/** Special levy: a once-off total split by participation quota. */
export async function runSpecialLevy(propertyId: string, period: string, totalCents: number, reason: string, userId?: string) {
  return db.$transaction(async (tx) => {
    const units = await tx.unit.findMany({ where: { propertyId }, orderBy: { label: "asc" } });
    const debtors = await accountBySubtype(propertyId, "DEBTORS", tx);
    const income = await accountBySubtype(propertyId, "SPECIAL_LEVY_INCOME", tx);
    const parts = allocateByWeights(totalCents, units.map((u) => u.participationQuota));
    const run = await tx.billingRun.create({ data: { propertyId, kind: "SPECIAL_LEVY", period, totalCents } });
    for (let i = 0; i < units.length; i++) {
      if (parts[i] === 0) continue;
      const debtor = await currentDebtor(units[i].id, tx);
      await postEntry(
        {
          propertyId,
          date: periodDate(period),
          description: `Special levy: ${reason}`,
          source: "LEVY_RUN",
          reference: units[i].paymentReference,
          billingRunId: run.id,
          createdById: userId,
          lines: [
            { accountId: debtors.id, amountCents: parts[i], unitId: units[i].id, partyId: debtor?.party.id },
            { accountId: income.id, amountCents: -parts[i] },
          ],
        },
        tx,
      );
    }
    return run;
  });
}

/** Rent with annual escalation applied on each lease anniversary. */
export function escalatedRent(rentCents: number, escalationBp: number, startDate: Date, onDate: Date) {
  let years = onDate.getUTCFullYear() - startDate.getUTCFullYear();
  const anniversaryPassed =
    onDate.getUTCMonth() > startDate.getUTCMonth() ||
    (onDate.getUTCMonth() === startDate.getUTCMonth() && onDate.getUTCDate() >= startDate.getUTCDate());
  if (!anniversaryPassed) years -= 1;
  let rent = rentCents;
  for (let i = 0; i < Math.max(0, years); i++) rent = Math.round((rent * (10_000 + escalationBp)) / 10_000);
  return rent;
}

/** Monthly rent run for a rental property: bills every active lease. */
export async function runRentBilling(propertyId: string, period: string, userId?: string) {
  return db.$transaction(async (tx) => {
    const property = await tx.property.findUniqueOrThrow({ where: { id: propertyId } });
    if (property.kind !== "RENTAL_RESIDENTIAL" && property.kind !== "RENTAL_COMMERCIAL") {
      throw new BillingError("Rent billing applies to rental properties only");
    }
    const existing = await tx.billingRun.findUnique({
      where: { propertyId_kind_period: { propertyId, kind: "RENT", period } },
    });
    if (existing) throw new BillingError(`Rent for ${period} has already been billed`);
    const start = periodDate(period);
    const end = monthEnd(period);
    const leases = await tx.lease.findMany({
      where: {
        unit: { propertyId },
        status: { in: ["ACTIVE", "NOTICE"] },
        startDate: { lte: end },
        OR: [{ endDate: null }, { endDate: { gte: start } }],
      },
      include: { unit: true },
    });
    const debtors = await accountBySubtype(propertyId, "DEBTORS", tx);
    const income = await accountBySubtype(propertyId, "RENT_INCOME", tx);
    const run = await tx.billingRun.create({ data: { propertyId, kind: "RENT", period } });
    let total = 0;
    for (const lease of leases) {
      const date = periodDate(period, lease.dueDay);
      const rent = escalatedRent(lease.rentCents, lease.escalationBp, lease.startDate, date);
      total += rent;
      await postEntry(
        {
          propertyId,
          date,
          description: `Rent ${period}`,
          source: "RENT_RUN",
          reference: lease.unit.paymentReference,
          billingRunId: run.id,
          createdById: userId,
          lines: [
            { accountId: debtors.id, amountCents: rent, unitId: lease.unitId, partyId: lease.tenantPartyId, leaseId: lease.id, memo: `Rent ${period}` },
            { accountId: income.id, amountCents: -rent, leaseId: lease.id },
          ],
        },
        tx,
      );
    }
    return tx.billingRun.update({ where: { id: run.id }, data: { totalCents: total } });
  });
}

/**
 * Interest on arrears at month end: balance owing before this period's charges
 * x annual rate / 12. Only charged on positive balances older than the current period.
 */
export async function runInterest(propertyId: string, period: string, userId?: string) {
  return db.$transaction(async (tx) => {
    const property = await tx.property.findUniqueOrThrow({ where: { id: propertyId } });
    const existing = await tx.billingRun.findUnique({
      where: { propertyId_kind_period: { propertyId, kind: "INTEREST", period } },
    });
    if (existing) throw new BillingError(`Interest for ${period} has already been charged`);
    const beforePeriod = new Date(periodDate(period).getTime() - 1);
    const end = monthEnd(period);
    const units = await tx.unit.findMany({ where: { propertyId } });
    const debtors = await accountBySubtype(propertyId, "DEBTORS", tx);
    const income = await accountBySubtype(propertyId, "INTEREST_INCOME", tx);
    const run = await tx.billingRun.create({ data: { propertyId, kind: "INTEREST", period } });
    let total = 0;
    for (const u of units) {
      // arrears = what was owed before the period, less anything paid during it
      const owedBefore = await unitBalance(u.id, beforePeriod, tx);
      const owedNow = await unitBalance(u.id, end, tx);
      const arrears = Math.min(owedBefore, owedNow);
      if (arrears <= 0) continue;
      const interest = Math.round((arrears * property.arrearsInterestRateBp) / 10_000 / 12);
      if (interest <= 0) continue;
      const debtor = await currentDebtor(u.id, tx);
      total += interest;
      await postEntry(
        {
          propertyId,
          date: new Date(end.getTime() - 12 * 3600_000), // noon on the last day, so it shows as month-end in Windhoek time
          description: `Interest on arrears ${period}`,
          source: "INTEREST",
          reference: u.paymentReference,
          billingRunId: run.id,
          createdById: userId,
          lines: [
            { accountId: debtors.id, amountCents: interest, unitId: u.id, partyId: debtor?.party.id, memo: `Interest on arrears of ${(arrears / 100).toFixed(2)}` },
            { accountId: income.id, amountCents: -interest },
          ],
        },
        tx,
      );
    }
    return tx.billingRun.update({ where: { id: run.id }, data: { totalCents: total } });
  });
}

/** Receipt a payment from a unit into the bank account. */
export async function receiptPayment(
  args: { propertyId: string; unitId: string; amountCents: number; date: Date; reference?: string; description?: string; userId?: string },
  tx: Tx = db,
) {
  if (args.amountCents <= 0) throw new BillingError("Payment must be positive");
  const bank = await accountBySubtype(args.propertyId, "BANK", tx);
  const debtors = await accountBySubtype(args.propertyId, "DEBTORS", tx);
  const debtor = await currentDebtor(args.unitId, tx);
  return postEntry(
    {
      propertyId: args.propertyId,
      date: args.date,
      description: args.description ?? "Payment received",
      source: "PAYMENT",
      reference: args.reference,
      createdById: args.userId,
      lines: [
        { accountId: bank.id, amountCents: args.amountCents },
        {
          accountId: debtors.id,
          amountCents: -args.amountCents,
          unitId: args.unitId,
          partyId: debtor?.party.id,
          leaseId: debtor?.lease?.id,
          memo: args.description ?? "Payment received, thank you",
        },
      ],
    },
    tx,
  );
}
