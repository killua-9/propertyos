import Link from "next/link";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import { FinanceError, endOfDay, financialYearBounds, financialYearOf, increaseBudget, levySchedule, parseDateInput, toDateInput } from "@/lib/finance";
import { budgetVsActual } from "@/lib/reports";
import { formString, runAction } from "@/lib/finance-actions";
import { Badge, Card, Field, inputClass, Money, Notice, Stat, Table, Td, fmtDate } from "@/components/ui";
import { FlashNotice, SubNav, sp, type SearchParams } from "@/components/finance-ui";
import { SubmitButton } from "@/components/finance-client";

function yearFrom(fd: FormData) {
  const y = Number(formString(fd, "year"));
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw new FinanceError("Invalid financial year");
  return y;
}

async function saveBudget(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const year = Number(formString(fd, "year"));
  await runAction(`/app/properties/${propertyId}/budget?year=${year}`, async () => {
    yearFrom(fd);
    const accounts = await db.ledgerAccount.findMany({ where: { propertyId, type: { in: ["INCOME", "EXPENSE"] } } });
    const lines: { accountId: string; annualCents: number }[] = [];
    for (const a of accounts) {
      const raw = formString(fd, `line_${a.id}`);
      if (!raw) continue;
      let cents: number;
      try {
        cents = parseToCents(raw);
      } catch {
        throw new FinanceError(`"${raw}" for ${a.name} is not a valid amount`);
      }
      if (cents < 0) throw new FinanceError(`${a.name}: enter amounts as positive numbers`);
      if (cents > 0) lines.push({ accountId: a.id, annualCents: cents });
    }
    await db.$transaction(async (tx) => {
      const existing = await tx.budget.findUnique({ where: { propertyId_year: { propertyId, year } } });
      if (existing?.status === "APPROVED") throw new FinanceError("This budget is approved. Reopen it as a draft before changing it.");
      const budget = existing ?? (await tx.budget.create({ data: { propertyId, year } }));
      await tx.budgetLine.deleteMany({ where: { budgetId: budget.id } });
      if (lines.length) await tx.budgetLine.createMany({ data: lines.map((l) => ({ ...l, budgetId: budget.id })) });
    });
    await audit(property.orgId, viewer.user.id, "budget.save", "Budget", undefined, { propertyId, year, lines: lines.length });
    return `Budget FY${year} saved.`;
  });
}

async function copyBudget(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const year = Number(formString(fd, "year"));
  await runAction(`/app/properties/${propertyId}/budget?year=${year}`, async () => {
    yearFrom(fd);
    const pct = Number(formString(fd, "percent").replace(",", ".") || "0");
    if (!Number.isFinite(pct) || pct < -50 || pct > 100) throw new FinanceError("Enter an increase between -50% and 100%");
    const prev = await db.budget.findUnique({ where: { propertyId_year: { propertyId, year: year - 1 } }, include: { lines: true } });
    if (!prev || prev.lines.length === 0) throw new FinanceError(`There is no FY${year - 1} budget to copy`);
    const lines = increaseBudget(prev.lines, pct);
    await db.$transaction(async (tx) => {
      const existing = await tx.budget.findUnique({ where: { propertyId_year: { propertyId, year } } });
      if (existing?.status === "APPROVED") throw new FinanceError("This budget is approved. Reopen it as a draft before replacing it.");
      const budget = existing ?? (await tx.budget.create({ data: { propertyId, year } }));
      await tx.budgetLine.deleteMany({ where: { budgetId: budget.id } });
      await tx.budgetLine.createMany({ data: lines.filter((l) => l.annualCents > 0).map((l) => ({ ...l, budgetId: budget.id })) });
    });
    await audit(property.orgId, viewer.user.id, "budget.copy", "Budget", undefined, { propertyId, year, fromYear: year - 1, percent: pct });
    return `Copied FY${year - 1} with a ${pct}% increase. Review the lines, then save.`;
  });
}

async function setStatus(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const year = Number(formString(fd, "year"));
  const op = formString(fd, "op");
  await runAction(`/app/properties/${propertyId}/budget?year=${year}`, async () => {
    yearFrom(fd);
    const budget = await db.budget.findUnique({ where: { propertyId_year: { propertyId, year } }, include: { _count: { select: { lines: true } } } });
    if (!budget) throw new FinanceError("Save the budget first");
    if (op === "approve") {
      if (budget._count.lines === 0) throw new FinanceError("The budget has no lines");
      let date: Date;
      try {
        date = parseDateInput(formString(fd, "approvedAt"));
      } catch {
        throw new FinanceError("Enter the date of the meeting that approved the budget");
      }
      await db.budget.update({ where: { id: budget.id }, data: { status: "APPROVED", approvedAt: date } });
      await audit(property.orgId, viewer.user.id, "budget.approve", "Budget", budget.id, { year, approvedAt: date.toISOString() });
      return `Budget FY${year} marked as approved on ${toDateInput(date)}. Levy runs now use it.`;
    }
    if (op === "reopen") {
      await db.budget.update({ where: { id: budget.id }, data: { status: "DRAFT", approvedAt: null } });
      await audit(property.orgId, viewer.user.id, "budget.reopen", "Budget", budget.id, { year });
      return `Budget FY${year} reopened as a draft. Levy billing is blocked until it is approved again.`;
    }
    throw new FinanceError("Unknown action");
  });
}

export default async function BudgetPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const query = await searchParams;
  const { property } = await staffProperty(id);
  const scheme = property.kind === "SECTIONAL_TITLE" || property.kind === "HOA";
  const now = new Date();
  const currentFy = financialYearOf(now, property.financialYearEndMonth);
  const yearParam = Number(sp(query, "year"));
  const year = Number.isInteger(yearParam) && yearParam > 2000 && yearParam < 2100 ? yearParam : currentFy;
  const base = `/app/properties/${id}/budget`;
  const { from, to } = financialYearBounds(year, property.financialYearEndMonth);

  const [budgets, budget, accounts, units, bva] = await Promise.all([
    db.budget.findMany({ where: { propertyId: id }, select: { year: true, status: true }, orderBy: { year: "desc" } }),
    db.budget.findUnique({ where: { propertyId_year: { propertyId: id, year } }, include: { lines: true } }),
    db.ledgerAccount.findMany({ where: { propertyId: id, type: { in: ["INCOME", "EXPENSE"] } }, orderBy: { code: "asc" } }),
    db.unit.findMany({ where: { propertyId: id }, orderBy: { label: "asc" }, include: { ownerships: { where: { endDate: null }, include: { party: { select: { name: true } } } } } }),
    budgetVsActual(id, year, endOfDay(now)),
  ]);
  const years = [...new Set([currentFy + 1, currentFy, currentFy - 1, ...budgets.map((b) => b.year)])].sort((a, b) => b - a);
  const amount = new Map((budget?.lines ?? []).map((l) => [l.accountId, l.annualCents]));
  const approved = budget?.status === "APPROVED";
  const income = accounts.filter((a) => a.type === "INCOME");
  const expenses = accounts.filter((a) => a.type === "EXPENSE");
  const totalIncome = income.reduce((s, a) => s + (amount.get(a.id) ?? 0), 0);
  const totalExpenses = expenses.reduce((s, a) => s + (amount.get(a.id) ?? 0), 0);
  const levyAccounts = income.filter((a) => a.subtype === "LEVY_INCOME" && (amount.get(a.id) ?? 0) > 0);
  const schedule = levySchedule(levyAccounts.map((a) => amount.get(a.id) ?? 0), units.map((u) => u.participationQuota));
  const pqTotal = units.reduce((s, u) => s + u.participationQuota, 0);
  const hasPrev = budgets.some((b) => b.year === year - 1);

  return (
    <div className="space-y-6">
      <FlashNotice params={query} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SubNav active={String(year)} items={years.map((y) => ({ key: String(y), label: `FY${y}${budgets.find((b) => b.year === y)?.status === "APPROVED" ? " ✓" : ""}`, href: `${base}?year=${y}` }))} />
        <div className="text-sm text-neutral-600">
          {fmtDate(from)} to {fmtDate(new Date(to.getTime() - 12 * 3_600_000))} ·{" "}
          {budget ? approved ? <Badge tone="green">approved {budget.approvedAt ? fmtDate(budget.approvedAt) : ""}</Badge> : <Badge tone="amber">draft</Badge> : <Badge>no budget yet</Badge>}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Budgeted income" value={<Money cents={totalIncome} />} />
        <Stat label="Budgeted expenses" value={<Money cents={totalExpenses} />} />
        <Stat label={totalIncome - totalExpenses >= 0 ? "Surplus" : "Deficit"} value={<Money cents={totalIncome - totalExpenses} />} tone={totalIncome - totalExpenses < 0 ? "bad" : "good"} />
        {scheme ? (
          <Stat label="Monthly levies (all units)" value={<Money cents={schedule.monthlyTotalCents} />} />
        ) : (
          <Stat label="Actual surplus to date" value={<Money cents={bva.totals.income.actual - bva.totals.expenses.actual} />} />
        )}
      </div>

      <div className="grid gap-6 xl:grid-cols-5">
        <Card title={`Budget lines FY${year}`} className="xl:col-span-3">
          {approved && <Notice tone="blue">Approved budgets are locked. Reopen as a draft to make changes (a changed budget normally needs owner approval again, confirm with lawyer).</Notice>}
          <form action={saveBudget} className="mt-3 space-y-4">
            <input type="hidden" name="propertyId" value={id} />
            <input type="hidden" name="year" value={year} />
            {[
              { title: "Income", list: income, total: totalIncome },
              { title: "Expenses", list: expenses, total: totalExpenses },
            ].map((g) => (
              <div key={g.title}>
                <h3 className="mb-2 text-sm font-semibold">{g.title}</h3>
                <div className="divide-y divide-neutral-100">
                  {g.list.map((a) => (
                    <div key={a.id} className="flex items-center justify-between gap-3 py-1.5">
                      <label htmlFor={`line_${a.id}`} className="text-sm">
                        <span className="font-mono text-xs text-neutral-500">{a.code}</span> {a.name}
                      </label>
                      <div className="flex items-center gap-3">
                        <span className="hidden text-xs text-neutral-500 sm:inline">{amount.get(a.id) ? `${((amount.get(a.id) ?? 0) / 1200).toFixed(2)}/month` : ""}</span>
                        <input
                          id={`line_${a.id}`}
                          name={`line_${a.id}`}
                          inputMode="decimal"
                          disabled={approved}
                          defaultValue={amount.get(a.id) ? ((amount.get(a.id) ?? 0) / 100).toFixed(2) : ""}
                          placeholder="0.00"
                          className={`${inputClass} w-36 text-right tabular`}
                          aria-label={`${a.name} annual amount`}
                        />
                      </div>
                    </div>
                  ))}
                </div>
                <div className="mt-1 flex justify-between border-t-2 border-neutral-300 pt-1 text-sm font-semibold">
                  <span>Total {g.title.toLowerCase()} (annual)</span>
                  <Money cents={g.total} />
                </div>
              </div>
            ))}
            {!approved && <SubmitButton>Save budget</SubmitButton>}
          </form>
        </Card>

        <div className="space-y-6 xl:col-span-2">
          {!approved && hasPrev && (
            <Card title="Copy from last year">
              <form action={copyBudget} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="propertyId" value={id} />
                <input type="hidden" name="year" value={year} />
                <Field label={`Increase on FY${year - 1} (%)`}>
                  <input name="percent" inputMode="decimal" defaultValue="8" className={`${inputClass} w-28`} />
                </Field>
                <SubmitButton variant="secondary" confirm="Replace this draft's lines with last year's plus the increase?">
                  Copy
                </SubmitButton>
              </form>
            </Card>
          )}
          {budget && (
            <Card title="Approval">
              {approved ? (
                <form action={setStatus} className="space-y-2">
                  <input type="hidden" name="propertyId" value={id} />
                  <input type="hidden" name="year" value={year} />
                  <input type="hidden" name="op" value="reopen" />
                  <p className="text-sm">Approved by the owners on {budget.approvedAt ? fmtDate(budget.approvedAt) : "an unknown date"}.</p>
                  <SubmitButton variant="secondary" confirm="Reopen the approved budget as a draft? Levy billing stops until it is approved again.">
                    Reopen as draft
                  </SubmitButton>
                </form>
              ) : (
                <form action={setStatus} className="space-y-3">
                  <input type="hidden" name="propertyId" value={id} />
                  <input type="hidden" name="year" value={year} />
                  <input type="hidden" name="op" value="approve" />
                  <Field label={scheme ? "Date of the AGM that approved it" : "Date approved by the landlord"} hint={scheme ? "Sectional Titles Act: owners approve the budget at the AGM (confirm with lawyer)." : undefined}>
                    <input type="date" name="approvedAt" required defaultValue={toDateInput(now)} className={inputClass} />
                  </Field>
                  <SubmitButton confirm="Mark this budget as approved? Levy runs will use it.">Mark as approved</SubmitButton>
                </form>
              )}
            </Card>
          )}
        </div>
      </div>

      {scheme && (
        <Card title="Monthly levy per unit">
          {levyAccounts.length === 0 ? (
            <p className="text-sm text-neutral-600">Add amounts on the levy income lines to see each unit&apos;s monthly levy.</p>
          ) : (
            <>
              {Math.abs(pqTotal - 100) > 0.01 && <p className="mb-2 text-sm text-amber-700">Participation quotas add up to {pqTotal.toFixed(4)}%, so levies are split pro rata.</p>}
              <Table head={["Unit", "Owner", "PQ %", ...levyAccounts.map((a) => a.name.replace(/^Levies: /, "")), "Monthly levy"]}>
                {[
                  ...units.map((u, i) => (
                    <tr key={u.id}>
                      <Td className="font-medium">
                        <Link href={`/app/properties/${id}/debtors/${u.id}`} className="text-brand-700 hover:underline">
                          {u.label}
                        </Link>
                      </Td>
                      <Td>{u.ownerships[0]?.party.name ?? ""}</Td>
                      <Td className="tabular">{u.participationQuota.toFixed(4)}</Td>
                      {schedule.perLine.map((parts, j) => (
                        <Td key={j} right>
                          <Money cents={parts[i]} />
                        </Td>
                      ))}
                      <Td right className="font-semibold">
                        <Money cents={schedule.perUnit[i]} />
                      </Td>
                    </tr>
                  )),
                  <tr key="t" className="border-t-2 border-neutral-300 bg-neutral-50 font-semibold">
                    <Td>Total</Td>
                    <Td />
                    <Td className="tabular">{pqTotal.toFixed(4)}</Td>
                    {schedule.perLine.map((parts, j) => (
                      <Td key={j} right>
                        <Money cents={parts.reduce((s, x) => s + x, 0)} />
                      </Td>
                    ))}
                    <Td right>
                      <Money cents={schedule.monthlyTotalCents} />
                    </Td>
                  </tr>,
                ]}
              </Table>
              <p className="mt-2 text-xs text-neutral-500">Annual levy income / 12, split by participation quota (Sectional Titles Act s37 and Rules, confirm with lawyer). These are the amounts the monthly levy run will bill.</p>
            </>
          )}
        </Card>
      )}

      <Card title={`Budget vs actual FY${year} (${bva.monthsElapsed} of 12 months)`}>
        <Table head={["Account", "Annual budget", "Budget to date", "Actual to date", "Variance"]} empty="No budget or activity for this year.">
          {bva.rows.length > 0 && [
            ...(["INCOME", "EXPENSE"] as const).flatMap((type) => [
              <tr key={type} className="bg-neutral-50">
                <Td className="font-semibold">{type === "INCOME" ? "Income" : "Expenses"}</Td>
                <Td />
                <Td />
                <Td />
                <Td />
              </tr>,
              ...bva.rows
                .filter((r) => r.type === type)
                .map((r) => (
                  <tr key={r.accountId}>
                    <Td>
                      <span className="font-mono text-xs text-neutral-500">{r.code}</span> {r.name}
                    </Td>
                    <Td right>
                      <Money cents={r.annualBudgetCents} />
                    </Td>
                    <Td right>
                      <Money cents={r.budgetToDateCents} />
                    </Td>
                    <Td right>
                      <Money cents={r.actualCents} />
                    </Td>
                    <Td right>
                      <Money cents={r.varianceCents} className={r.varianceCents >= 0 ? "text-emerald-700" : ""} />
                    </Td>
                  </tr>
                )),
            ]),
            <tr key="net" className="border-t-2 border-neutral-300 font-semibold">
              <Td>Surplus / (deficit)</Td>
              <Td right>
                <Money cents={bva.totals.income.annual - bva.totals.expenses.annual} />
              </Td>
              <Td right>
                <Money cents={bva.totals.income.toDate - bva.totals.expenses.toDate} />
              </Td>
              <Td right>
                <Money cents={bva.totals.income.actual - bva.totals.expenses.actual} />
              </Td>
              <Td right>
                <Money cents={bva.totals.income.actual - bva.totals.expenses.actual - (bva.totals.income.toDate - bva.totals.expenses.toDate)} />
              </Td>
            </tr>,
          ]}
        </Table>
        <p className="mt-2 text-xs text-neutral-500">Budget to date is the annual amount spread evenly per month. Positive variance is favourable (more income or less spending than budgeted).</p>
      </Card>
    </div>
  );
}
