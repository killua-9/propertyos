import Link from "next/link";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { postEntry, reverseEntry, trialBalance } from "@/lib/ledger";
import { BillingError, runInterest, runLevyBilling, runRentBilling, runSpecialLevy } from "@/lib/billing";
import { parseToCents } from "@/lib/money";
import { balanceSheet, incomeStatement } from "@/lib/reports";
import {
  FinanceError,
  endOfDay,
  financialYearBounds,
  financialYearOf,
  groupTrialBalance,
  journalRowsFromForm,
  parseDateInput,
  parseJournalRows,
  periodBounds,
  periodOf,
  toDateInput,
} from "@/lib/finance";
import { landlordStatement, postLandlordPayout } from "@/lib/finance-landlord";
import { formString, runAction } from "@/lib/finance-actions";
import { Card, Field, inputClass, Money, Notice, Stat, Table, Td, fmtDate, Badge } from "@/components/ui";
import { AmountRows, FlashNotice, SubNav, sourceLabel, sp, type SearchParams } from "@/components/finance-ui";
import { JournalForm, SubmitButton } from "@/components/finance-client";

const TYPE_LABEL: Record<string, string> = { ASSET: "Assets", LIABILITY: "Liabilities", EQUITY: "Equity and funds", INCOME: "Income", EXPENSE: "Expenses" };

function isScheme(kind: string) {
  return kind === "SECTIONAL_TITLE" || kind === "HOA";
}

function validPeriod(p: string) {
  periodBounds(p); // throws on bad input
  return p;
}

// ---------- Server actions ----------

async function runBilling(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const kind = formString(fd, "kind");
  await runAction(`/app/properties/${propertyId}/finance`, async () => {
    let period: string;
    try {
      period = validPeriod(formString(fd, "period"));
    } catch {
      throw new BillingError("Choose a billing month");
    }
    if (kind === "levy") {
      const run = await runLevyBilling(propertyId, period, viewer.user.id);
      await audit(property.orgId, viewer.user.id, "billing.levy", "BillingRun", run.id, { period, totalCents: run.totalCents });
      return `Levies for ${period} billed: ${(run.totalCents / 100).toFixed(2)} across all units.`;
    }
    if (kind === "special") {
      if (!isScheme(property.kind)) throw new BillingError("Special levies apply to schemes and HOAs only");
      let total: number;
      try {
        total = parseToCents(formString(fd, "total"));
      } catch {
        throw new BillingError("Enter the special levy total in N$");
      }
      const reason = formString(fd, "reason");
      if (total <= 0) throw new BillingError("The special levy total must be more than zero");
      if (reason.length < 3) throw new BillingError("Give a reason for the special levy (it appears on every statement)");
      const existing = await db.billingRun.findUnique({ where: { propertyId_kind_period: { propertyId, kind: "SPECIAL_LEVY", period } } });
      if (existing) throw new BillingError(`A special levy was already raised for ${period}. Use a different month or reverse the first one.`);
      const units = await db.unit.count({ where: { propertyId, participationQuota: { gt: 0 } } });
      if (units === 0) throw new BillingError("Every unit needs a participation quota before a special levy can be raised");
      const run = await runSpecialLevy(propertyId, period, total, reason, viewer.user.id);
      await audit(property.orgId, viewer.user.id, "billing.special_levy", "BillingRun", run.id, { period, totalCents: total, reason });
      return `Special levy of ${(total / 100).toFixed(2)} raised for ${period} and split by participation quota.`;
    }
    if (kind === "rent") {
      const run = await runRentBilling(propertyId, period, viewer.user.id);
      await audit(property.orgId, viewer.user.id, "billing.rent", "BillingRun", run.id, { period, totalCents: run.totalCents });
      return `Rent for ${period} billed: ${(run.totalCents / 100).toFixed(2)}.`;
    }
    if (kind === "interest") {
      const run = await runInterest(propertyId, period, viewer.user.id);
      await audit(property.orgId, viewer.user.id, "billing.interest", "BillingRun", run.id, { period, totalCents: run.totalCents });
      return run.totalCents > 0 ? `Interest on arrears for ${period} charged: ${(run.totalCents / 100).toFixed(2)}.` : `No units were in arrears for ${period}; no interest charged.`;
    }
    throw new BillingError("Unknown billing action");
  });
}

async function postJournal(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  await runAction(`/app/properties/${propertyId}/finance?view=journals`, async () => {
    const description = formString(fd, "description");
    if (!description) throw new FinanceError("Add a description");
    let date: Date;
    try {
      date = parseDateInput(formString(fd, "date"));
    } catch {
      throw new FinanceError("Enter a valid date");
    }
    const lines = parseJournalRows(journalRowsFromForm((k) => (fd.get(k) === null ? null : String(fd.get(k)))));
    const unitIds = [...new Set(lines.map((l) => l.unitId).filter((u): u is string => !!u))];
    if (unitIds.length) {
      const n = await db.unit.count({ where: { id: { in: unitIds }, propertyId } });
      if (n !== unitIds.length) throw new FinanceError("A unit on this journal does not belong to the property");
    }
    const entry = await postEntry({ propertyId, date, description, source: "MANUAL", createdById: viewer.user.id, lines });
    await audit(property.orgId, viewer.user.id, "journal.post", "JournalEntry", entry.id, { description, lines: lines.length });
    return { message: "Journal posted.", params: { view: "journals", entry: entry.id } };
  });
}

async function reverseJournal(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const entryId = formString(fd, "entryId");
  await runAction(`/app/properties/${propertyId}/finance?view=journals&entry=${encodeURIComponent(entryId)}`, async () => {
    const reason = formString(fd, "reason");
    if (reason.length < 3) throw new FinanceError("Give a reason for the reversal");
    const entry = await db.journalEntry.findFirst({
      where: { id: entryId, propertyId },
      include: { bankTransaction: true, supplierInvoice: true, supplierPayment: true, penalty: true },
    });
    if (!entry) throw new FinanceError("Entry not found");
    if (entry.bankTransaction) throw new FinanceError("This entry came from a bank line. Use Undo on the Bank page so the bank line is reopened too.");
    if (entry.supplierInvoice || entry.supplierPayment) throw new FinanceError("This entry belongs to a supplier invoice; it cannot be reversed here without leaving the invoice out of step.");
    if (entry.penalty) throw new FinanceError("This entry belongs to a fine. Withdraw the fine on the Rules and fines page instead.");
    const rev = await reverseEntry(entry.id, reason, viewer.user.id);
    await audit(property.orgId, viewer.user.id, "journal.reverse", "JournalEntry", entry.id, { reversalId: rev.id, reason });
    return { message: "Entry reversed.", params: { view: "journals", entry: rev.id } };
  });
}

async function payLandlord(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const period = formString(fd, "period");
  await runAction(`/app/properties/${propertyId}/finance?view=landlord&lp=${encodeURIComponent(period)}`, async () => {
    validPeriod(period);
    let retainCents = 0;
    const retain = formString(fd, "retain");
    if (retain) {
      try {
        retainCents = parseToCents(retain);
      } catch {
        throw new FinanceError("Enter a valid float amount");
      }
    }
    const date = parseDateInput(formString(fd, "date"), new Date());
    const r = await postLandlordPayout({ propertyId, period, retainCents, date, userId: viewer.user.id });
    await audit(property.orgId, viewer.user.id, "landlord.payout", "JournalEntry", r.paymentId, { period, ...r });
    return `Landlord paid ${(r.netCents / 100).toFixed(2)} for ${period} (management fee ${(r.feeCents / 100).toFixed(2)}). Make the EFT from the trust account to match.`;
  });
}

// ---------- Page ----------

export default async function FinancePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const query = await searchParams;
  const { property } = await staffProperty(id);
  const scheme = isScheme(property.kind);
  const view = sp(query, "view") ?? "overview";
  const base = `/app/properties/${id}/finance`;
  const now = new Date();

  const views = [
    { key: "overview", label: "Overview and billing", href: base },
    { key: "ledger", label: "Trial balance and balance sheet", href: `${base}?view=ledger` },
    { key: "journals", label: "Journals", href: `${base}?view=journals` },
    ...(!scheme ? [{ key: "landlord", label: "Landlord statement", href: `${base}?view=landlord` }] : []),
  ];

  return (
    <div className="space-y-6">
      <FlashNotice params={query} />
      <SubNav items={views} active={view} />
      {view === "ledger" ? (
        <LedgerView propertyId={id} />
      ) : view === "journals" ? (
        <JournalsView propertyId={id} entryId={sp(query, "entry")} source={sp(query, "source")} />
      ) : view === "landlord" && !scheme ? (
        <LandlordView propertyId={id} period={sp(query, "lp") ?? periodOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)))} retain={sp(query, "retain")} />
      ) : (
        <OverviewView propertyId={id} kind={property.kind} yearEndMonth={property.financialYearEndMonth} rateBp={property.arrearsInterestRateBp} />
      )}
    </div>
  );
}

async function OverviewView({ propertyId, kind, yearEndMonth, rateBp }: { propertyId: string; kind: string; yearEndMonth: number; rateBp: number }) {
  const scheme = isScheme(kind);
  const now = new Date();
  const fy = financialYearOf(now, yearEndMonth);
  const { from } = financialYearBounds(fy, yearEndMonth);
  const [tb, is, runs] = await Promise.all([
    trialBalance(propertyId),
    incomeStatement(propertyId, from, endOfDay(now)),
    db.billingRun.findMany({ where: { propertyId }, orderBy: [{ period: "desc" }, { createdAt: "desc" }], take: 24, include: { _count: { select: { entries: true } } } }),
  ]);
  const sum = (subtype: string) => tb.filter((a) => a.subtype === subtype).reduce((s, a) => s + a.balanceCents, 0);
  const period = periodOf(now);
  const billed = new Set(runs.map((r) => `${r.kind}:${r.period}`));

  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Bank balance" value={<Money cents={sum("BANK")} />} />
        <Stat label="Owed by owners / tenants" value={<Money cents={sum("DEBTORS")} />} tone={sum("DEBTORS") > 0 ? "warn" : "good"} />
        <Stat label="Owed to suppliers" value={<Money cents={-sum("CREDITORS")} />} />
        <Stat label={`Surplus FY${fy} to date`} value={<Money cents={is.surplusCents} />} tone={is.surplusCents < 0 ? "bad" : "good"} />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Billing">
          <div className="space-y-5">
            {scheme ? (
              <form action={runBilling} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="propertyId" value={propertyId} />
                <input type="hidden" name="kind" value="levy" />
                <Field label="Monthly levies for">
                  <input type="month" name="period" defaultValue={period} required className={inputClass} />
                </Field>
                <SubmitButton confirm="Bill levies for every unit for this month?">Run levy billing</SubmitButton>
                {billed.has(`LEVY:${period}`) && <Badge tone="green">{period} already billed</Badge>}
              </form>
            ) : (
              <form action={runBilling} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="propertyId" value={propertyId} />
                <input type="hidden" name="kind" value="rent" />
                <Field label="Rent for">
                  <input type="month" name="period" defaultValue={period} required className={inputClass} />
                </Field>
                <SubmitButton confirm="Bill rent on every active lease for this month?">Run rent billing</SubmitButton>
                {billed.has(`RENT:${period}`) && <Badge tone="green">{period} already billed</Badge>}
              </form>
            )}
            <form action={runBilling} className="flex flex-wrap items-end gap-3 border-t border-neutral-100 pt-4">
              <input type="hidden" name="propertyId" value={propertyId} />
              <input type="hidden" name="kind" value="interest" />
              <Field label="Interest on arrears for" hint={`${(rateBp / 100).toFixed(2)}% a year on balances owed before the month and still unpaid at month end.${scheme ? " Rules r29(6): rate set by trustees (confirm with lawyer)." : " Must be allowed by the lease."}`}>
                <input type="month" name="period" defaultValue={period} required className={inputClass} />
              </Field>
              <SubmitButton variant="secondary" confirm="Charge interest on arrears for this month?">
                Charge interest
              </SubmitButton>
            </form>
            {scheme && (
              <form action={runBilling} className="grid gap-3 border-t border-neutral-100 pt-4 sm:grid-cols-2">
                <input type="hidden" name="propertyId" value={propertyId} />
                <input type="hidden" name="kind" value="special" />
                <Field label="Special levy total (N$)" hint="Split across units by participation quota.">
                  <input name="total" inputMode="decimal" required placeholder="48 300.00" className={inputClass} />
                </Field>
                <Field label="Month">
                  <input type="month" name="period" defaultValue={period} required className={inputClass} />
                </Field>
                <div className="sm:col-span-2">
                  <Field label="Reason" hint="Shown on owners' statements. A special levy normally needs a resolution of owners (confirm with lawyer).">
                    <input name="reason" required placeholder="Roof waterproofing Block B" className={inputClass} />
                  </Field>
                </div>
                <div>
                  <SubmitButton variant="secondary" confirm="Raise this special levy on every unit?">
                    Raise special levy
                  </SubmitButton>
                </div>
              </form>
            )}
          </div>
        </Card>

        <Card title={`Income statement FY${fy} to date`}>
          <p className="mb-3 text-xs text-neutral-500">
            {fmtDate(is.from)} to {fmtDate(now)}
          </p>
          <h3 className="text-sm font-semibold">Income</h3>
          <AmountRows rows={is.income.map((r) => ({ key: r.accountId, label: `${r.code} ${r.name}`, cents: r.amountCents }))} totalLabel="Total income" totalCents={is.totalIncomeCents} />
          <h3 className="mt-4 text-sm font-semibold">Expenses</h3>
          <AmountRows rows={is.expenses.map((r) => ({ key: r.accountId, label: `${r.code} ${r.name}`, cents: r.amountCents }))} totalLabel="Total expenses" totalCents={is.totalExpensesCents} />
          <div className="mt-4 flex justify-between rounded-lg bg-neutral-50 px-3 py-2 font-semibold">
            <span>{is.surplusCents >= 0 ? "Surplus" : "Deficit"}</span>
            <Money cents={is.surplusCents} />
          </div>
        </Card>
      </div>

      <Card title="Billing runs">
        <Table head={["Month", "Type", "Entries", "Total", "Run on"]} empty="No billing runs yet.">
          {runs.map((r) => (
            <tr key={r.id}>
              <Td className="font-medium">{r.period}</Td>
              <Td>{{ LEVY: "Levies", SPECIAL_LEVY: "Special levy", RENT: "Rent", INTEREST: "Interest on arrears" }[r.kind] ?? r.kind}</Td>
              <Td>
                <Link className="text-brand-700 hover:underline" href={`/app/properties/${propertyId}/finance?view=journals&source=${r.kind === "INTEREST" ? "INTEREST" : r.kind === "RENT" ? "RENT_RUN" : "LEVY_RUN"}`}>
                  {r._count.entries}
                </Link>
              </Td>
              <Td right>
                <Money cents={r.totalCents} />
              </Td>
              <Td>{fmtDate(r.createdAt)}</Td>
            </tr>
          ))}
        </Table>
      </Card>
    </>
  );
}

async function LedgerView({ propertyId }: { propertyId: string }) {
  const now = new Date();
  const [tb, bs] = await Promise.all([trialBalance(propertyId, endOfDay(now)), balanceSheet(propertyId, endOfDay(now))]);
  const g = groupTrialBalance(tb);
  return (
    <div className="grid gap-6 xl:grid-cols-5">
      <Card title={`Trial balance at ${fmtDate(now)}`} className="xl:col-span-3">
        {!g.balanced && <Notice tone="red">The trial balance does not balance. Contact support.</Notice>}
        <Table head={["Account", "Debit", "Credit"]}>
          {g.groups.flatMap((grp) => [
            <tr key={grp.type} className="bg-neutral-50">
              <Td className="font-semibold">
                {TYPE_LABEL[grp.type]}{" "}
                <span className="ml-1 text-xs font-normal text-neutral-500">
                  total <Money cents={grp.totalCents} />
                </span>
              </Td>
              <Td />
              <Td />
            </tr>,
            ...grp.accounts
              .filter((a) => a.balanceCents !== 0 || a.isSystem === false)
              .map((a) => (
                <tr key={a.id}>
                  <Td>
                    <span className="font-mono text-xs text-neutral-500">{a.code}</span> {a.name}
                  </Td>
                  <Td right>{a.balanceCents > 0 ? <Money cents={a.balanceCents} /> : ""}</Td>
                  <Td right>{a.balanceCents < 0 ? <Money cents={-a.balanceCents} /> : ""}</Td>
                </tr>
              )),
          ])}
          <tr className="border-t-2 border-neutral-300 font-semibold">
            <Td>Totals</Td>
            <Td right>
              <Money cents={g.debitsCents} />
            </Td>
            <Td right>
              <Money cents={g.creditsCents} />
            </Td>
          </tr>
        </Table>
        <p className="mt-2 text-xs text-neutral-500">Accounts with a nil balance are hidden.</p>
      </Card>

      <Card title={`Balance sheet at ${fmtDate(now)}`} className="xl:col-span-2">
        <h3 className="text-sm font-semibold">Assets</h3>
        <AmountRows rows={bs.assets.map((r) => ({ key: r.accountId, label: r.name, cents: r.amountCents }))} totalLabel="Total assets" totalCents={bs.totalAssetsCents} />
        <h3 className="mt-4 text-sm font-semibold">Liabilities</h3>
        <AmountRows rows={bs.liabilities.map((r) => ({ key: r.accountId, label: r.name, cents: r.amountCents }))} totalLabel="Total liabilities" totalCents={bs.totalLiabilitiesCents} empty="No liabilities." />
        <h3 className="mt-4 text-sm font-semibold">Funds</h3>
        <AmountRows
          rows={[...bs.equity.map((r) => ({ key: r.accountId, label: r.name, cents: r.amountCents })), { key: "surplus", label: "Accumulated surplus (not yet closed off)", cents: bs.accumulatedSurplusCents }]}
          totalLabel="Total funds"
          totalCents={bs.totalEquityCents}
        />
        <p className={`mt-3 text-xs ${bs.balanced ? "text-emerald-700" : "text-red-700"}`}>{bs.balanced ? "Assets equal liabilities plus funds." : "Out of balance."}</p>
      </Card>
    </div>
  );
}

async function JournalsView({ propertyId, entryId, source }: { propertyId: string; entryId?: string; source?: string }) {
  const validSource = source && source in sourceLabel ? source : undefined;
  const [entries, accounts, units, entry] = await Promise.all([
    db.journalEntry.findMany({
      where: { propertyId, ...(validSource ? { source: validSource as never } : {}) },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      take: 40,
      include: { lines: { select: { amountCents: true } }, reversedBy: { select: { id: true } } },
    }),
    db.ledgerAccount.findMany({ where: { propertyId }, orderBy: { code: "asc" } }),
    db.unit.findMany({ where: { propertyId }, orderBy: { label: "asc" }, select: { id: true, label: true } }),
    entryId
      ? db.journalEntry.findFirst({
          where: { id: entryId, propertyId },
          include: {
            lines: { include: { account: true, unit: true, party: true } },
            createdBy: { select: { name: true } },
            reversedBy: { select: { id: true } },
            reverses: { select: { id: true, description: true } },
            billingRun: true,
          },
        })
      : null,
  ]);
  const base = `/app/properties/${propertyId}/finance?view=journals`;

  return (
    <div className="grid gap-6 xl:grid-cols-5">
      <div className="space-y-6 xl:col-span-3">
        {entry && (
          <Card title="Entry detail" actions={<Link href={base} className="text-sm text-brand-700 hover:underline">Close</Link>}>
            <div className="mb-3 space-y-1 text-sm">
              <div className="font-medium">{entry.description}</div>
              <div className="text-neutral-600">
                {fmtDate(entry.date)} · {sourceLabel[entry.source]}
                {entry.reference ? ` · ref ${entry.reference}` : ""}
                {entry.billingRun ? ` · ${entry.billingRun.kind.toLowerCase().replace("_", " ")} run ${entry.billingRun.period}` : ""}
                {entry.createdBy ? ` · by ${entry.createdBy.name}` : ""}
              </div>
              {entry.reverses && (
                <div>
                  Reverses{" "}
                  <Link className="text-brand-700 hover:underline" href={`${base}&entry=${entry.reverses.id}`}>
                    {entry.reverses.description}
                  </Link>
                </div>
              )}
              {entry.reversedBy && (
                <div>
                  <Badge tone="amber">Reversed</Badge>{" "}
                  <Link className="text-brand-700 hover:underline" href={`${base}&entry=${entry.reversedBy.id}`}>
                    see reversal
                  </Link>
                </div>
              )}
            </div>
            <Table head={["Account", "Unit / party", "Memo", "Debit", "Credit"]}>
              {entry.lines.map((l) => (
                <tr key={l.id}>
                  <Td>
                    <span className="font-mono text-xs text-neutral-500">{l.account.code}</span> {l.account.name}
                  </Td>
                  <Td>
                    {l.unit ? (
                      <Link className="text-brand-700 hover:underline" href={`/app/properties/${propertyId}/debtors/${l.unit.id}`}>
                        {l.unit.label}
                      </Link>
                    ) : null}
                    {l.party ? <div className="text-xs text-neutral-500">{l.party.name}</div> : null}
                  </Td>
                  <Td className="text-neutral-600">{l.memo}</Td>
                  <Td right>{l.amountCents > 0 ? <Money cents={l.amountCents} /> : ""}</Td>
                  <Td right>{l.amountCents < 0 ? <Money cents={-l.amountCents} /> : ""}</Td>
                </tr>
              ))}
            </Table>
            {!entry.reversedBy && entry.source !== "REVERSAL" && (
              <form action={reverseJournal} className="mt-4 flex flex-wrap items-end gap-3 border-t border-neutral-100 pt-4">
                <input type="hidden" name="propertyId" value={propertyId} />
                <input type="hidden" name="entryId" value={entry.id} />
                <div className="min-w-48 flex-1">
                  <Field label="Reason for reversal">
                    <input name="reason" required className={inputClass} placeholder="Captured on the wrong account" />
                  </Field>
                </div>
                <SubmitButton variant="danger" confirm="Post a reversing entry dated today?">
                  Reverse entry
                </SubmitButton>
              </form>
            )}
          </Card>
        )}

        <Card
          title="Recent journal entries"
          actions={
            <form className="flex items-center gap-2" action={`/app/properties/${propertyId}/finance`}>
              <input type="hidden" name="view" value="journals" />
              <select name="source" defaultValue={validSource ?? ""} className={`${inputClass} py-1`} aria-label="Filter by type">
                <option value="">All types</option>
                {Object.entries(sourceLabel).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
              <button className="text-sm text-brand-700 hover:underline">Filter</button>
            </form>
          }
        >
          <Table head={["Date", "Description", "Type", "Amount"]} empty="No entries yet.">
            {entries.map((e) => {
              const total = e.lines.reduce((s, l) => s + (l.amountCents > 0 ? l.amountCents : 0), 0);
              return (
                <tr key={e.id} className={e.id === entryId ? "bg-brand-50" : ""}>
                  <Td className="whitespace-nowrap">{fmtDate(e.date)}</Td>
                  <Td>
                    <Link className="text-brand-700 hover:underline" href={`${base}${validSource ? `&source=${validSource}` : ""}&entry=${e.id}`}>
                      {e.description}
                    </Link>
                    {e.reference && <span className="ml-2 font-mono text-xs text-neutral-500">{e.reference}</span>}
                    {e.reversedBy && (
                      <span className="ml-2">
                        <Badge tone="amber">reversed</Badge>
                      </span>
                    )}
                  </Td>
                  <Td className="text-neutral-600">{sourceLabel[e.source]}</Td>
                  <Td right>
                    <Money cents={total} />
                  </Td>
                </tr>
              );
            })}
          </Table>
          <p className="mt-2 text-xs text-neutral-500">Showing the latest 40 entries.</p>
        </Card>
      </div>

      <Card title="Manual journal" className="xl:col-span-2">
        <JournalForm
          action={postJournal}
          propertyId={propertyId}
          accounts={accounts.map((a) => ({ id: a.id, label: `${a.code} ${a.name}` }))}
          units={units.map((u) => ({ id: u.id, label: u.label }))}
          defaultDate={toDateInput(new Date())}
        />
      </Card>
    </div>
  );
}

async function LandlordView({ propertyId, period, retain }: { propertyId: string; period: string; retain?: string }) {
  let safePeriod = period;
  try {
    periodBounds(period);
  } catch {
    safePeriod = periodOf(new Date());
  }
  let retainCents = 0;
  try {
    retainCents = retain ? Math.max(0, parseToCents(retain)) : 0;
  } catch {
    retainCents = 0;
  }
  const st = await landlordStatement(propertyId, safePeriod, retainCents);
  const base = `/app/properties/${propertyId}/finance`;
  return (
    <div className="grid gap-6 xl:grid-cols-3">
      <Card title={`Landlord statement ${safePeriod}`} className="xl:col-span-2">
        <form action={base} className="mb-4 flex flex-wrap items-end gap-3 print:hidden">
          <input type="hidden" name="view" value="landlord" />
          <Field label="Month">
            <input type="month" name="lp" defaultValue={safePeriod} className={inputClass} />
          </Field>
          <Field label="Keep a float (N$)" hint="Held back for upcoming expenses">
            <input name="retain" defaultValue={retain ?? ""} inputMode="decimal" className={inputClass} />
          </Field>
          <button className="mb-0.5 text-sm text-brand-700 hover:underline">Show</button>
        </form>
        <div className="mb-4 text-sm text-neutral-700">
          Landlord: <span className="font-medium">{st.landlord?.name ?? "not set"}</span>
          {st.landlord?.bankName && (
            <span className="text-neutral-500">
              {" "}
              · {st.landlord.bankName} {st.landlord.bankAccount}
            </span>
          )}
        </div>
        <h3 className="text-sm font-semibold">Collections</h3>
        <AmountRows rows={st.receipts.map((r) => ({ key: r.id, label: `${fmtDate(r.date)} · ${r.unit} · ${r.description}`, cents: r.amountCents }))} totalLabel="Rent collected" totalCents={st.collectedCents} empty="No rent collected this month." />
        <h3 className="mt-4 text-sm font-semibold">Expenses</h3>
        <AmountRows rows={st.expenses.map((r) => ({ key: r.id, label: `${fmtDate(r.date)} · ${r.account} · ${r.description}`, cents: r.amountCents }))} totalLabel="Total expenses" totalCents={st.expensesCents} empty="No expenses this month." />
        <div className="mt-4 space-y-1 rounded-lg bg-neutral-50 p-3 text-sm">
          <div className="flex justify-between">
            <span>Rent collected</span>
            <Money cents={st.collectedCents} />
          </div>
          <div className="flex justify-between">
            <span>Less management fee ({(st.property.managementFeeBp / 100).toFixed(2)}%)</span>
            <Money cents={-st.payout.feeCents} />
          </div>
          <div className="flex justify-between">
            <span>Less expenses</span>
            <Money cents={-st.expensesCents} />
          </div>
          {st.payout.retainCents > 0 && (
            <div className="flex justify-between">
              <span>Less float kept</span>
              <Money cents={-st.payout.retainCents} />
            </div>
          )}
          <div className="flex justify-between border-t border-neutral-200 pt-1 font-semibold">
            <span>Due to landlord</span>
            <Money cents={st.payout.netCents} />
          </div>
        </div>
      </Card>

      <div className="space-y-6">
        <Card title="Trust money">
          <ul className="space-y-1 text-sm">
            <li className="flex justify-between">
              <span>Bank balance</span>
              <Money cents={st.bankCents} />
            </li>
            <li className="flex justify-between">
              <span>Less tenant deposits held</span>
              <Money cents={-st.depositsCents} />
            </li>
            <li className="flex justify-between">
              <span>Less unpaid suppliers</span>
              <Money cents={-st.creditorsCents} />
            </li>
            <li className="flex justify-between">
              <span>Less already owed to landlord</span>
              <Money cents={-st.owedToLandlordCents} />
            </li>
            <li className="flex justify-between border-t border-neutral-200 pt-1 font-semibold">
              <span>Free to pay out</span>
              <Money cents={st.availableCents} />
            </li>
          </ul>
          <p className="mt-2 text-xs text-neutral-500">Deposits stay in trust until the lease ends (confirm deposit rules with lawyer).</p>
        </Card>
        <Card title="Pay the landlord">
          {st.alreadyPaid ? (
            <Notice tone="green">The landlord has been paid for {safePeriod} (reference {st.reference}).</Notice>
          ) : st.payout.problems.length ? (
            <Notice tone="amber">{st.payout.problems.join(". ")}.</Notice>
          ) : (
            <form action={payLandlord} className="space-y-3">
              <input type="hidden" name="propertyId" value={propertyId} />
              <input type="hidden" name="period" value={safePeriod} />
              <input type="hidden" name="retain" value={retainCents ? (retainCents / 100).toFixed(2) : ""} />
              <Field label="Payment date">
                <input type="date" name="date" defaultValue={toDateInput(new Date())} className={inputClass} />
              </Field>
              <p className="text-sm text-neutral-600">
                Posts the management fee of <Money cents={st.payout.feeCents} /> and a payment of <Money cents={st.payout.netCents} /> to the landlord.
              </p>
              <SubmitButton confirm="Post the landlord payout? Make the matching EFT from the trust account.">Post payout</SubmitButton>
            </form>
          )}
        </Card>
      </div>
    </div>
  );
}
