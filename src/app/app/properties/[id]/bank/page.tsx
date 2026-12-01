import Link from "next/link";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { parseToCents } from "@/lib/money";
import { BankImportError, parseStatement, type ColumnMapping } from "@/lib/bank-import";
import { HIGH_CONFIDENCE, matchLine, reconcile, suggestExpenseAccount } from "@/lib/bank-match";
import {
  allocateToAccount,
  autoMatch,
  confirmToUnit,
  existingEntryCandidates,
  ignoreLine,
  importBankLines,
  latestStatementBalance,
  linkToExistingEntry,
  matchUnitsFor,
  rejectSuggestion,
  undoLine,
} from "@/lib/finance-bank";
import { FinanceError, endOfDay, parseDateInput, toDateInput } from "@/lib/finance";
import { subtypeBalance } from "@/lib/reports";
import { formString, runAction } from "@/lib/finance-actions";
import { Badge, Card, Field, inputClass, Money, Stat, StatusBadge, fmtDate } from "@/components/ui";
import { FlashNotice, SubNav, sp, type SearchParams } from "@/components/finance-ui";
import { BankImportForm, SubmitButton } from "@/components/finance-client";

const MAPPING_KEYS: (keyof ColumnMapping)[] = ["date", "description", "reference", "amount", "debit", "credit", "balance", "drcr"];

function readMapping(raw: string): Partial<ColumnMapping> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<ColumnMapping> = {};
    for (const k of MAPPING_KEYS) {
      const v = obj[k];
      if (v === null) (out as Record<string, number | null>)[k] = null;
      else if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 100) (out as Record<string, number | null>)[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

async function importStatement(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  await runAction(`/app/properties/${propertyId}/bank`, async () => {
    const content = typeof fd.get("content") === "string" ? String(fd.get("content")) : "";
    const fileName = formString(fd, "fileName") || "statement.csv";
    if (!content.trim()) throw new BankImportError("Choose a statement file first");
    const parsed = parseStatement(fileName, content, readMapping(formString(fd, "mapping")));
    const r = await importBankLines({ propertyId, fileName, format: parsed.format, lines: parsed.lines });
    await audit(property.orgId, viewer.user.id, "bank.import", "BankStatementImport", r.importId, {
      propertyId,
      fileName,
      format: parsed.format,
      imported: r.imported,
      duplicates: r.duplicates,
      skippedRows: parsed.errors.length,
      closingBalanceCents: parsed.closingBalanceCents,
      closingDate: parsed.closingDate?.toISOString() ?? null,
    });
    const parts = [`${r.imported} new lines imported`];
    if (r.duplicates) parts.push(`${r.duplicates} already imported and skipped`);
    if (parsed.errors.length) parts.push(`${parsed.errors.length} unreadable rows skipped`);
    parts.push(`${r.suggested} matched automatically, please confirm`);
    return parts.join(", ") + ".";
  });
}

async function bankAction(fd: FormData) {
  "use server";
  const propertyId = formString(fd, "propertyId");
  const { viewer, property } = await staffProperty(propertyId);
  const op = formString(fd, "op");
  const txId = formString(fd, "txId");
  const back = formString(fd, "back") || `/app/properties/${propertyId}/bank`;
  const path = back.startsWith(`/app/properties/${propertyId}/bank`) ? back : `/app/properties/${propertyId}/bank`;
  await runAction(path, async () => {
    const log = (action: string, data?: object) => audit(property.orgId, viewer.user.id, action, "BankTransaction", txId || undefined, { propertyId, ...data });
    switch (op) {
      case "confirm": {
        const line = await db.bankTransaction.findFirst({ where: { id: txId, propertyId } });
        if (!line?.unitId) throw new FinanceError("This line has no suggested unit");
        const e = await confirmToUnit({ propertyId, txId, unitId: line.unitId, userId: viewer.user.id });
        await log("bank.confirm", { unitId: line.unitId, journalEntryId: e.id });
        return "Payment receipted to the unit.";
      }
      case "unit": {
        const unitId = formString(fd, "unitId");
        if (!unitId) throw new FinanceError("Choose a unit");
        const e = await confirmToUnit({ propertyId, txId, unitId, userId: viewer.user.id });
        await log("bank.allocate_unit", { unitId, journalEntryId: e.id });
        return "Payment allocated to the unit.";
      }
      case "account": {
        const accountId = formString(fd, "accountId");
        if (!accountId) throw new FinanceError("Choose an account");
        const e = await allocateToAccount({ propertyId, txId, accountId, userId: viewer.user.id, memo: formString(fd, "memo") });
        await log("bank.allocate_account", { accountId, journalEntryId: e.id });
        return "Bank line posted.";
      }
      case "link": {
        const entryId = formString(fd, "entryId");
        await linkToExistingEntry({ propertyId, txId, entryId });
        await log("bank.link_existing", { journalEntryId: entryId });
        return "Bank line linked to the existing ledger entry.";
      }
      case "ignore":
        await ignoreLine(propertyId, txId);
        await log("bank.ignore");
        return "Line ignored. It will not be posted.";
      case "reject":
        await rejectSuggestion(propertyId, txId);
        await log("bank.reject_suggestion");
        return "Suggestion removed.";
      case "undo":
        await undoLine({ propertyId, txId, userId: viewer.user.id });
        await log("bank.undo");
        return "Match undone. Any receipt or posting made from the line has been reversed.";
      case "confirm-high": {
        const lines = await db.bankTransaction.findMany({ where: { propertyId, status: "SUGGESTED", journalEntryId: null, unitId: { not: null }, confidence: { gte: HIGH_CONFIDENCE } } });
        let n = 0;
        for (const l of lines) {
          await confirmToUnit({ propertyId, txId: l.id, unitId: l.unitId!, userId: viewer.user.id });
          n++;
        }
        await audit(property.orgId, viewer.user.id, "bank.confirm_bulk", "Property", propertyId, { propertyId, count: n });
        return n ? `${n} payments with exact references receipted.` : "No high-confidence suggestions to confirm.";
      }
      case "rematch": {
        const n = await autoMatch(propertyId);
        return n ? `${n} new suggestions found.` : "No new matches found.";
      }
      case "balance": {
        let cents: number;
        try {
          cents = parseToCents(formString(fd, "balance"));
        } catch {
          throw new FinanceError("Enter the closing balance shown on the bank statement");
        }
        const date = parseDateInput(formString(fd, "date"), new Date());
        await audit(property.orgId, viewer.user.id, "bank.statement_balance", "Property", propertyId, { propertyId, closingBalanceCents: cents, closingDate: date.toISOString() });
        return "Statement balance saved.";
      }
      default:
        throw new FinanceError("Unknown action");
    }
  });
}

export default async function BankPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const query = await searchParams;
  const { property, viewer } = await staffProperty(id);
  const show = (["open", "matched", "ignored", "all"] as const).find((s) => s === sp(query, "show")) ?? "open";
  const base = `/app/properties/${id}/bank`;
  const back = `${base}?show=${show}`;

  const statusFilter = show === "open" ? { in: ["UNMATCHED", "SUGGESTED"] } : show === "matched" ? { equals: "MATCHED" } : show === "ignored" ? { equals: "IGNORED" } : undefined;
  const [lines, counts, units, accounts, stmt, imports] = await Promise.all([
    db.bankTransaction.findMany({
      where: { propertyId: id, ...(statusFilter ? { status: statusFilter } : {}) },
      orderBy: [{ date: "desc" }, { id: "asc" }],
      take: 150,
      include: { unit: true, journalEntry: { select: { id: true, description: true } } },
    }),
    db.bankTransaction.groupBy({ by: ["status"], where: { propertyId: id }, _count: true, _sum: { amountCents: true } }),
    matchUnitsFor(id),
    db.ledgerAccount.findMany({ where: { propertyId: id, subtype: { notIn: ["BANK", "DEBTORS", "CREDITORS"] } }, orderBy: { code: "asc" } }),
    latestStatementBalance(viewer.staff.orgId, id),
    db.bankStatementImport.findMany({ where: { propertyId: id }, orderBy: { importedAt: "desc" }, take: 5 }),
  ]);
  const count = (s: string) => counts.find((c) => c.status === s)?._count ?? 0;
  const openCount = count("UNMATCHED") + count("SUGGESTED");
  const highCount = await db.bankTransaction.count({ where: { propertyId: id, status: "SUGGESTED", confidence: { gte: HIGH_CONFIDENCE }, journalEntryId: null } });

  // Reconciliation at the statement date (or today when no statement balance is known).
  const recDate = stmt ? endOfDay(stmt.closingDate) : new Date();
  const [ledgerBank, unposted, ignored] = await Promise.all([
    subtypeBalance(id, "BANK", recDate),
    db.bankTransaction.aggregate({ _sum: { amountCents: true }, where: { propertyId: id, status: { in: ["UNMATCHED", "SUGGESTED"] }, date: { lte: recDate } } }),
    db.bankTransaction.aggregate({ _sum: { amountCents: true }, where: { propertyId: id, status: "IGNORED", date: { lte: recDate } } }),
  ]);
  const unpostedCents = unposted._sum.amountCents ?? 0;
  const rec = reconcile({ statementBalanceCents: stmt?.closingBalanceCents ?? null, ledgerBalanceCents: ledgerBank, unpostedCents });

  const openLines = lines.filter((l) => l.status === "UNMATCHED" || l.status === "SUGGESTED");
  const candidates = new Map(await Promise.all(openLines.map(async (l) => [l.id, await existingEntryCandidates(id, l)] as const)));
  const unitLabel = new Map(units.map((u) => [u.id, `${u.label} (${u.paymentReference})`]));

  return (
    <div className="space-y-6">
      <FlashNotice params={query} />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Ledger bank balance" value={<Money cents={ledgerBank} />} hint={stmt ? `at ${fmtDate(stmt.closingDate)}` : "today"} />
        <Stat label="Statement balance" value={stmt ? <Money cents={stmt.closingBalanceCents} /> : "Not entered"} hint={stmt ? `at ${fmtDate(stmt.closingDate)}` : "Import a statement or enter it below"} />
        <Stat label="Lines to process" value={openCount} hint={<Money cents={unpostedCents} />} tone={openCount ? "warn" : "good"} />
        <Stat
          label="Unreconciled difference"
          value={rec ? <Money cents={rec.differenceCents} /> : "–"}
          tone={rec ? (rec.reconciled ? "good" : "bad") : undefined}
          hint={rec ? (rec.reconciled ? "Reconciled" : "Ledger items not yet on the statement, or errors") : undefined}
        />
      </div>

      <div className="grid gap-6 xl:grid-cols-3">
        <Card title="Import a bank statement" className="xl:col-span-2">
          <BankImportForm action={importStatement} propertyId={id} />
          {imports.length > 0 && (
            <div className="mt-4 border-t border-neutral-100 pt-3 text-xs text-neutral-500">
              Recent imports:{" "}
              {imports.map((i, n) => (
                <span key={i.id}>
                  {n > 0 && " · "}
                  {i.fileName} ({i.lineCount} new, {fmtDate(i.importedAt)})
                </span>
              ))}
            </div>
          )}
        </Card>
        <Card title="Reconciliation">
          {rec && stmt ? (
            <ul className="space-y-1 text-sm">
              <li className="flex justify-between">
                <span>Statement balance {fmtDate(stmt.closingDate)}</span>
                <Money cents={stmt.closingBalanceCents} />
              </li>
              <li className="flex justify-between">
                <span>Less lines not yet posted</span>
                <Money cents={-unpostedCents} />
              </li>
              <li className="flex justify-between border-t border-neutral-200 pt-1 font-medium">
                <span>Adjusted statement balance</span>
                <Money cents={rec.adjustedStatementCents} />
              </li>
              <li className="flex justify-between">
                <span>Ledger bank balance</span>
                <Money cents={ledgerBank} />
              </li>
              <li className={`flex justify-between border-t border-neutral-200 pt-1 font-semibold ${rec.reconciled ? "text-emerald-700" : "text-red-700"}`}>
                <span>Difference</span>
                <Money cents={rec.differenceCents} />
              </li>
              {(ignored._sum.amountCents ?? 0) !== 0 && (
                <li className="text-xs text-neutral-500">
                  Ignored lines total <Money cents={ignored._sum.amountCents ?? 0} />; they are part of the difference if they really happened.
                </li>
              )}
            </ul>
          ) : (
            <p className="text-sm text-neutral-600">Enter the closing balance from the bank statement to reconcile. Trust accounts should be reconciled monthly (confirm requirements with lawyer).</p>
          )}
          <form action={bankAction} className="mt-4 grid grid-cols-2 gap-2 border-t border-neutral-100 pt-3">
            <input type="hidden" name="propertyId" value={id} />
            <input type="hidden" name="op" value="balance" />
            <input type="hidden" name="back" value={back} />
            <Field label="Statement balance N$">
              <input name="balance" required inputMode="decimal" className={inputClass} />
            </Field>
            <Field label="At date">
              <input type="date" name="date" required defaultValue={toDateInput(new Date())} className={inputClass} />
            </Field>
            <div className="col-span-2">
              <SubmitButton variant="secondary">Save balance</SubmitButton>
            </div>
          </form>
        </Card>
      </div>

      <Card
        title="Bank lines"
        actions={
          <div className="flex flex-wrap gap-2">
            <form action={bankAction}>
              <input type="hidden" name="propertyId" value={id} />
              <input type="hidden" name="op" value="rematch" />
              <input type="hidden" name="back" value={back} />
              <SubmitButton variant="secondary">Re-run matching</SubmitButton>
            </form>
            {highCount > 0 && (
              <form action={bankAction}>
                <input type="hidden" name="propertyId" value={id} />
                <input type="hidden" name="op" value="confirm-high" />
                <input type="hidden" name="back" value={back} />
                <SubmitButton confirm={`Receipt ${highCount} payments that quote an exact payment reference?`}>Confirm {highCount} exact matches</SubmitButton>
              </form>
            )}
          </div>
        }
      >
        <SubNav
          active={show}
          items={[
            { key: "open", label: `To process (${openCount})`, href: `${base}?show=open` },
            { key: "matched", label: `Posted (${count("MATCHED")})`, href: `${base}?show=matched` },
            { key: "ignored", label: `Ignored (${count("IGNORED")})`, href: `${base}?show=ignored` },
            { key: "all", label: "All", href: `${base}?show=all` },
          ]}
        />
        {lines.length === 0 ? (
          <p className="py-6 text-center text-sm text-neutral-500">{show === "open" ? "All bank lines are processed. Nice work." : "No bank lines here."}</p>
        ) : (
          <ul className="divide-y divide-neutral-100">
            {lines.map((l) => {
              const open = l.status === "UNMATCHED" || l.status === "SUGGESTED";
              const hint = open && l.amountCents > 0 && l.status === "UNMATCHED" ? matchLine(l, units) : null;
              const preselectUnit = l.unitId ?? (hint ? (hint.status === "UNMATCHED" ? hint.hintUnitId : hint.unitId) : null) ?? "";
              const suggestedAccount = open ? suggestExpenseAccount(l.description, accounts) : null;
              const cands = candidates.get(l.id) ?? [];
              const hidden = (op: string) => (
                <>
                  <input type="hidden" name="propertyId" value={id} />
                  <input type="hidden" name="txId" value={l.id} />
                  <input type="hidden" name="op" value={op} />
                  <input type="hidden" name="back" value={back} />
                </>
              );
              return (
                <li key={l.id} className="py-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{l.description}</div>
                      <div className="text-xs text-neutral-500">
                        {fmtDate(l.date)}
                        {l.reference ? ` · ref ${l.reference}` : ""}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusBadge status={l.status} />
                      <Money cents={l.amountCents} className="text-base font-semibold" />
                    </div>
                  </div>

                  {l.status === "SUGGESTED" && l.unitId && (
                    <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm">
                      <span>
                        Looks like <span className="font-medium">{unitLabel.get(l.unitId)}</span>
                        {l.confidence !== null && (
                          <span className="ml-1">
                            <Badge tone={l.confidence >= HIGH_CONFIDENCE ? "green" : "amber"}>{l.confidence >= HIGH_CONFIDENCE ? "exact reference" : `${Math.round(l.confidence * 100)}% sure`}</Badge>
                          </span>
                        )}
                      </span>
                      <form action={bankAction}>
                        {hidden("confirm")}
                        <SubmitButton>Confirm</SubmitButton>
                      </form>
                      <form action={bankAction}>
                        {hidden("reject")}
                        <SubmitButton variant="secondary">Not this unit</SubmitButton>
                      </form>
                    </div>
                  )}
                  {hint && hint.status === "UNMATCHED" && hint.reason !== "No reference found" && <p className="mt-1 text-xs text-amber-700">{hint.reason}</p>}
                  {hint && hint.status === "SUGGESTED" && <p className="mt-1 text-xs text-amber-700">Possible match: {hint.reason}. Re-run matching or allocate below.</p>}

                  {open && (
                    <div className="mt-2 grid gap-2 lg:grid-cols-3">
                      {l.amountCents > 0 && (
                        <form action={bankAction} className="flex gap-2">
                          {hidden("unit")}
                          <select name="unitId" defaultValue={preselectUnit} className={inputClass} aria-label="Unit">
                            <option value="">Allocate to unit...</option>
                            {units.map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.label} · {u.paymentReference} · owes {(u.openBalanceCents / 100).toFixed(2)}
                              </option>
                            ))}
                          </select>
                          <SubmitButton variant="secondary">Allocate</SubmitButton>
                        </form>
                      )}
                      <form action={bankAction} className="flex gap-2">
                        {hidden("account")}
                        <select name="accountId" defaultValue={suggestedAccount?.id ?? ""} className={inputClass} aria-label="Account">
                          <option value="">{l.amountCents < 0 ? "Post to expense..." : "Post to account..."}</option>
                          {accounts
                            .filter((a) => (l.amountCents < 0 ? a.type === "EXPENSE" || a.type === "LIABILITY" || a.type === "ASSET" : a.type !== "EXPENSE"))
                            .map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.code} {a.name}
                              </option>
                            ))}
                        </select>
                        <SubmitButton variant="secondary">Post</SubmitButton>
                      </form>
                      <div className="flex flex-wrap items-center gap-2">
                        {cands.map((c) => (
                          <form key={c.id} action={bankAction}>
                            {hidden("link")}
                            <input type="hidden" name="entryId" value={c.id} />
                            <SubmitButton variant="secondary">Already in ledger: {c.description.slice(0, 40)} ({fmtDate(c.date)})</SubmitButton>
                          </form>
                        ))}
                        <form action={bankAction}>
                          {hidden("ignore")}
                          <SubmitButton variant="secondary" confirm="Ignore this line? It will not be posted to the ledger.">
                            Ignore
                          </SubmitButton>
                        </form>
                      </div>
                    </div>
                  )}

                  {!open && (
                    <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-neutral-600">
                      {l.unit && <span>Unit: {l.unit.label}</span>}
                      {l.journalEntry && (
                        <Link className="text-brand-700 hover:underline" href={`/app/properties/${id}/finance?view=journals&entry=${l.journalEntry.id}`}>
                          {l.journalEntry.description}
                        </Link>
                      )}
                      <form action={bankAction}>
                        {hidden("undo")}
                        <SubmitButton variant="secondary" className="px-2 py-1 text-xs" confirm={l.status === "MATCHED" ? "Undo this match? A posting made from this line will be reversed." : "Reopen this line?"}>
                          {l.status === "MATCHED" ? "Undo" : "Reopen"}
                        </SubmitButton>
                      </form>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {lines.length === 150 && <p className="mt-2 text-xs text-neutral-500">Showing the latest 150 lines.</p>}
      </Card>
    </div>
  );
}
