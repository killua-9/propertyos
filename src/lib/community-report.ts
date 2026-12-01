/**
 * Monthly community report for a property (compliance, finances, operations, meetings).
 * Self-contained on purpose: only depends on the shared ledger, not on other report modules.
 */
import { db } from "./db";
import { debtorAgeAnalysis, trialBalance } from "./ledger";

// ---------- Pure helpers ----------

/** "2026-11" -> start (inclusive) and end (inclusive, last ms) of that month in UTC. */
export function monthRange(month: string) {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) throw new Error(`Invalid month: ${month}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) throw new Error(`Invalid month: ${month}`);
  const start = new Date(Date.UTC(y, mo - 1, 1));
  const end = new Date(Date.UTC(y, mo, 1) - 1);
  return { start, end, label: start.toLocaleDateString("en-NA", { month: "long", year: "numeric", timeZone: "UTC" }) };
}

export function currentMonth(d: Date = new Date()) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function previousMonth(month: string) {
  const { start } = monthRange(month);
  return currentMonth(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1)));
}

/** Financial year containing `date`: label (year it ends), start, and months elapsed (1-12) to `date`. */
export function financialYear(date: Date, yearEndMonth: number) {
  const m = date.getUTCMonth() + 1;
  const endYear = m <= yearEndMonth ? date.getUTCFullYear() : date.getUTCFullYear() + 1;
  const start = new Date(Date.UTC(endYear - 1, yearEndMonth, 1)); // first day after previous year-end
  const monthsElapsed = (date.getUTCFullYear() - start.getUTCFullYear()) * 12 + (date.getUTCMonth() - start.getUTCMonth()) + 1;
  return { year: endYear, start, monthsElapsed: Math.min(12, Math.max(1, monthsElapsed)) };
}

export type ComplianceLike = { status: string; dueDate: Date };

/**
 * Compliance score: % of items due on or before `asOf` that are DONE.
 * NOT_APPLICABLE items are excluded. Returns null when nothing is due yet.
 */
export function complianceScore(items: ComplianceLike[], asOf: Date = new Date()) {
  const due = items.filter((i) => i.status !== "NOT_APPLICABLE" && i.dueDate <= asOf);
  const done = due.filter((i) => i.status === "DONE").length;
  return { due: due.length, done, pct: due.length ? Math.round((done / due.length) * 100) : null };
}

/** Effective status of a compliance item at a date (UPCOMING items past due count as OVERDUE). */
export function effectiveStatus(item: ComplianceLike, asOf: Date = new Date()) {
  if (item.status === "UPCOMING" && item.dueDate < asOf) return "OVERDUE";
  return item.status;
}

// ---------- Report ----------

export async function buildCommunityReport(propertyId: string, month: string) {
  const { start, end, label } = monthRange(month);
  const property = await db.property.findUniqueOrThrow({ where: { id: propertyId }, include: { org: true } });
  const scheme = property.kind === "SECTIONAL_TITLE" || property.kind === "HOA";
  const fy = financialYear(end, property.financialYearEndMonth);
  const fyBefore = new Date(fy.start.getTime() - 1);

  const [tb, tbFyStart, ageRows, complianceItems, monthLines, budget, workOrdersOpen, woOpened, woCompleted, penaltiesMonth, transfers, meetings] = await Promise.all([
    trialBalance(propertyId, end),
    trialBalance(propertyId, fyBefore),
    debtorAgeAnalysis(propertyId, end),
    db.complianceItem.findMany({ where: { propertyId }, orderBy: { dueDate: "asc" } }),
    db.journalLine.findMany({
      where: { account: { propertyId, type: { in: ["INCOME", "EXPENSE"] } }, entry: { date: { gte: start, lte: end } } },
      select: { amountCents: true, account: { select: { type: true } } },
    }),
    db.budget.findUnique({ where: { propertyId_year: { propertyId, year: fy.year } }, include: { lines: { include: { account: true } } } }),
    db.workOrder.findMany({ where: { propertyId, status: { notIn: ["DONE", "CANCELLED"] }, createdAt: { lte: end } }, orderBy: { createdAt: "asc" } }),
    db.workOrder.count({ where: { propertyId, createdAt: { gte: start, lte: end } } }),
    db.workOrder.count({ where: { propertyId, completedAt: { gte: start, lte: end } } }),
    db.penalty.findMany({ where: { propertyId, issuedAt: { gte: start, lte: end } }, include: { unit: true } }),
    db.ownership.findMany({ where: { endDate: null, transferStatus: { not: null }, unit: { propertyId } }, include: { unit: true, party: true } }),
    db.meeting.findMany({ where: { propertyId }, orderBy: { scheduledAt: "asc" }, include: { resolutions: { orderBy: { order: "asc" } } } }),
  ]);

  const sum = (rows: typeof tb, subtype: string) => rows.filter((a) => a.subtype === subtype).reduce((s, a) => s + a.balanceCents, 0);

  // Compliance
  const asOf = end < new Date() ? end : new Date();
  const score = complianceScore(complianceItems, asOf);
  const compliance = {
    score,
    overdue: complianceItems.filter((c) => effectiveStatus(c, asOf) === "OVERDUE"),
    doneThisMonth: complianceItems.filter((c) => c.status === "DONE" && c.completedAt && c.completedAt >= start && c.completedAt <= end),
    upcoming: complianceItems.filter((c) => c.status === "UPCOMING" && c.dueDate >= asOf && c.dueDate.getTime() <= asOf.getTime() + 90 * 86_400_000),
  };

  // Finances
  const buckets = { current: 0, d30: 0, d60: 0, d90: 0, d120plus: 0, total: 0 };
  for (const r of ageRows) {
    buckets.current += r.current;
    buckets.d30 += r.d30;
    buckets.d60 += r.d60;
    buckets.d90 += r.d90;
    buckets.d120plus += r.d120plus;
    buckets.total += r.total;
  }
  const topArrears = ageRows
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, 5)
    .map((r) => ({ unit: r.unit.label, total: r.total, over90: r.d90 + r.d120plus }));
  const monthIncome = -monthLines.filter((l) => l.account.type === "INCOME").reduce((s, l) => s + l.amountCents, 0);
  const monthExpense = monthLines.filter((l) => l.account.type === "EXPENSE").reduce((s, l) => s + l.amountCents, 0);

  const fyStartById = new Map(tbFyStart.map((a) => [a.id, a.balanceCents]));
  const budgetLines = (budget?.lines ?? []).map((l) => {
    const balNow = tb.find((a) => a.id === l.accountId)?.balanceCents ?? 0;
    const ytdRaw = balNow - (fyStartById.get(l.accountId) ?? 0);
    const isIncome = l.account.type === "INCOME";
    const actual = isIncome ? -ytdRaw : ytdRaw;
    const budgetYtd = Math.round((l.annualCents * fy.monthsElapsed) / 12);
    return { account: `${l.account.code} ${l.account.name}`, isIncome, annual: l.annualCents, budgetYtd, actual, variance: isIncome ? actual - budgetYtd : budgetYtd - actual };
  });

  const finances = {
    bank: sum(tb, "BANK"),
    reserve: sum(tb, "RESERVE_BANK"),
    reserveFund: -sum(tb, "RESERVE_FUND"),
    debtors: sum(tb, "DEBTORS"),
    creditors: -sum(tb, "CREDITORS"),
    depositsHeld: -sum(tb, "DEPOSITS_HELD"),
    buckets,
    topArrears,
    unitsInArrears: ageRows.filter((r) => r.total > 0).length,
    monthIncome,
    monthExpense,
    budget: budget ? { year: budget.year, status: budget.status, monthsElapsed: fy.monthsElapsed, lines: budgetLines } : null,
  };

  // Operations
  const operations = {
    openWorkOrders: workOrdersOpen.length,
    urgentOpen: workOrdersOpen.filter((w) => w.priority === "URGENT" || w.priority === "HIGH").length,
    openedThisMonth: woOpened,
    completedThisMonth: woCompleted,
    oldestOpen: workOrdersOpen.slice(0, 5).map((w) => ({ title: w.title, status: w.status, createdAt: w.createdAt, priority: w.priority })),
    penalties: penaltiesMonth.map((p) => ({ unit: p.unit.label, rule: p.rule, amountCents: p.amountCents, status: p.status })),
    transfers: transfers.map((t) => ({ unit: t.unit.label, owner: t.party.name, status: t.transferStatus! })),
  };

  const now = new Date();
  const meetingsOut = {
    upcoming: meetings.filter((m) => m.status !== "CLOSED" && m.scheduledAt >= start).map((m) => ({ id: m.id, title: m.title, type: m.type, scheduledAt: m.scheduledAt, status: m.status, noticeSentAt: m.noticeSentAt })),
    recent: meetings
      .filter((m) => m.status === "CLOSED" && m.scheduledAt <= end)
      .slice(-3)
      .reverse()
      .map((m) => ({ id: m.id, title: m.title, scheduledAt: m.scheduledAt, minutesApproved: Boolean(m.minutesApprovedAt), resolutions: m.resolutions.map((r) => ({ title: r.title, status: r.status })) })),
  };

  return {
    property: { id: property.id, name: property.name, kind: property.kind, code: property.code, schemeNumber: property.schemeNumber, town: property.town, orgName: property.org.name },
    scheme,
    month,
    label,
    start,
    end,
    generatedAt: now,
    compliance,
    finances,
    operations,
    meetings: meetingsOut,
  };
}

export type CommunityReport = Awaited<ReturnType<typeof buildCommunityReport>>;
