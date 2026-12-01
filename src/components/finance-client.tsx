"use client";
// Small interactive pieces for the finance module. Data still flows through server actions.
import { useMemo, useState } from "react";
import { useFormStatus } from "react-dom";
import { parseStatement, type ColumnMapping } from "@/lib/bank-import";
import { formatNAD, parseToCents } from "@/lib/money";
import { Button, Field, inputClass } from "@/components/ui";

/** Submit button that disables itself while the action runs, with an optional confirm prompt. */
export function SubmitButton({ children, confirm, variant = "primary", className }: { children: React.ReactNode; confirm?: string; variant?: "primary" | "secondary" | "danger"; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant={variant}
      className={className}
      disabled={pending}
      onClick={(e) => {
        if (confirm && !window.confirm(confirm)) e.preventDefault();
      }}
    >
      {pending ? "Working..." : children}
    </Button>
  );
}

export function PrintButton({ label = "Print / save as PDF" }: { label?: string }) {
  return (
    <Button type="button" variant="secondary" onClick={() => window.print()} className="print:hidden">
      {label}
    </Button>
  );
}

type Opt = { id: string; label: string };

function cents(v: string) {
  if (!v.trim()) return 0;
  try {
    return parseToCents(v);
  } catch {
    return NaN;
  }
}

/** Multi-line journal entry with live debit/credit totals. Field names match journalRowsFromForm. */
export function JournalForm({
  action,
  propertyId,
  accounts,
  units,
  defaultDate,
}: {
  action: (fd: FormData) => Promise<void>;
  propertyId: string;
  accounts: Opt[];
  units: Opt[];
  defaultDate: string;
}) {
  const [rows, setRows] = useState(() => [0, 1].map((k) => ({ k, dr: "", cr: "" })));
  const [nextKey, setNextKey] = useState(2);
  const dr = rows.reduce((s, r) => s + cents(r.dr), 0);
  const cr = rows.reduce((s, r) => s + cents(r.cr), 0);
  const invalid = Number.isNaN(dr) || Number.isNaN(cr);
  const diff = dr - cr;
  const update = (k: number, field: "dr" | "cr", v: string) => setRows((rs) => rs.map((r) => (r.k === k ? { ...r, [field]: v } : r)));
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="propertyId" value={propertyId} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Date">
          <input type="date" name="date" defaultValue={defaultDate} required className={inputClass} />
        </Field>
        <div className="sm:col-span-2">
          <Field label="Description">
            <input name="description" required placeholder="e.g. Transfer to reserve fund investment" className={inputClass} />
          </Field>
        </div>
      </div>
      <div className="space-y-2">
        {rows.map((r, i) => (
          <div key={r.k} className="grid grid-cols-2 gap-2 rounded-lg border border-neutral-200 p-2 sm:grid-cols-12 sm:border-0 sm:p-0">
            <select name={`acc_${i}`} className={`${inputClass} col-span-2 sm:col-span-4`} defaultValue="" aria-label="Account">
              <option value="">Account...</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
            <input name={`dr_${i}`} inputMode="decimal" placeholder="Debit" aria-label="Debit" className={`${inputClass} sm:col-span-2`} value={r.dr} onChange={(e) => update(r.k, "dr", e.target.value)} />
            <input name={`cr_${i}`} inputMode="decimal" placeholder="Credit" aria-label="Credit" className={`${inputClass} sm:col-span-2`} value={r.cr} onChange={(e) => update(r.k, "cr", e.target.value)} />
            <select name={`unit_${i}`} className={`${inputClass} sm:col-span-2`} defaultValue="" aria-label="Unit">
              <option value="">No unit</option>
              {units.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.label}
                </option>
              ))}
            </select>
            <input name={`memo_${i}`} placeholder="Memo" aria-label="Memo" className={`${inputClass} sm:col-span-2`} />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <button
          type="button"
          className="text-brand-700 hover:underline"
          onClick={() => {
            setRows((rs) => [...rs, { k: nextKey, dr: "", cr: "" }]);
            setNextKey((k) => k + 1);
          }}
        >
          + Add line
        </button>
        <div className="tabular">
          Debits {invalid ? "?" : formatNAD(dr)} · Credits {invalid ? "?" : formatNAD(cr)} ·{" "}
          {invalid ? (
            <span className="text-red-700">check amounts</span>
          ) : diff === 0 && dr > 0 ? (
            <span className="text-emerald-700">balanced</span>
          ) : (
            <span className="text-amber-700">difference {formatNAD(diff)}</span>
          )}
        </div>
      </div>
      <p className="text-xs text-neutral-500">Tag a debtors-control line with a unit so it shows on that unit&apos;s statement. Entries cannot be edited later, only reversed.</p>
      <SubmitButton>Post journal</SubmitButton>
    </form>
  );
}

const MAP_FIELDS: { key: keyof ColumnMapping; label: string }[] = [
  { key: "date", label: "Date" },
  { key: "description", label: "Description" },
  { key: "reference", label: "Reference" },
  { key: "amount", label: "Amount (signed)" },
  { key: "debit", label: "Debit / money out" },
  { key: "credit", label: "Credit / money in" },
  { key: "balance", label: "Balance" },
  { key: "drcr", label: "Dr/Cr flag" },
];

const MAX_BYTES = 900_000;

/** File picker that parses the statement in the browser to preview it and lets staff fix the column mapping. */
export function BankImportForm({ action, propertyId }: { action: (fd: FormData) => Promise<void>; propertyId: string }) {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [override, setOverride] = useState<Partial<ColumnMapping>>({});
  const [readError, setReadError] = useState<string | null>(null);

  const preview = useMemo(() => {
    if (!file) return null;
    try {
      return { ok: true as const, result: parseStatement(file.name, file.text, override) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  }, [file, override]);

  const columns = useMemo(() => {
    if (!file || !preview || (preview.ok && preview.result.format === "OFX")) return [] as string[];
    const headers = preview.ok && preview.result.format === "CSV" ? preview.result.headers : [];
    const firstLine = file.text.split(/\r?\n/).find((l) => l.trim()) ?? "";
    const guessCount = Math.max(headers.length, firstLine.split(/[,;\t|]/).length);
    return Array.from({ length: guessCount }, (_, i) => headers[i] || `Column ${i + 1}`);
  }, [file, preview]);

  const mapping = preview?.ok && preview.result.format === "CSV" ? preview.result.mapping : null;

  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="propertyId" value={propertyId} />
      <Field label="Statement file" hint="CSV export (Bank Windhoek, FNB, Standard Bank, Nedbank) or OFX/QFX. Lines already imported are skipped.">
        <input
          type="file"
          accept=".csv,.txt,.ofx,.qfx,text/csv"
          className={inputClass}
          onChange={async (e) => {
            setReadError(null);
            setOverride({});
            const f = e.target.files?.[0];
            if (!f) return setFile(null);
            if (f.size > MAX_BYTES) {
              setFile(null);
              return setReadError("File is too large (max 900 KB). Export a shorter date range.");
            }
            setFile({ name: f.name, text: await f.text() });
          }}
        />
      </Field>
      {readError && <p className="text-sm text-red-700">{readError}</p>}
      {file && (
        <>
          <input type="hidden" name="fileName" value={file.name} />
          <input type="hidden" name="content" value={file.text} />
          <input type="hidden" name="mapping" value={JSON.stringify(override)} />
        </>
      )}
      {preview && !preview.ok && <p className="text-sm text-red-700">{preview.error}</p>}
      {file && columns.length > 0 && (
        <details open={!mapping} className="rounded-lg border border-neutral-200 p-3">
          <summary className="cursor-pointer text-sm font-medium">Column mapping {mapping ? "(detected automatically)" : "(please choose)"}</summary>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {MAP_FIELDS.map((f) => {
              const current = override[f.key] !== undefined ? override[f.key] : (mapping?.[f.key] ?? null);
              return (
                <Field key={f.key} label={f.label}>
                  <select
                    className={inputClass}
                    value={current === null || current === undefined ? "" : String(current)}
                    onChange={(e) => setOverride((o) => ({ ...o, [f.key]: e.target.value === "" ? null : Number(e.target.value) }))}
                  >
                    <option value="">(none)</option>
                    {columns.map((c, i) => (
                      <option key={i} value={i}>
                        {c}
                      </option>
                    ))}
                  </select>
                </Field>
              );
            })}
          </div>
          <p className="mt-2 text-xs text-neutral-500">Use either a signed Amount column, or Debit and Credit columns.</p>
        </details>
      )}
      {preview?.ok && (
        <div className="space-y-2">
          <p className="text-sm text-neutral-700">
            {preview.result.lines.length} transactions found ({preview.result.format})
            {preview.result.closingBalanceCents !== null && <> · closing balance {formatNAD(preview.result.closingBalanceCents)}</>}
            {preview.result.errors.length > 0 && <span className="text-amber-700"> · {preview.result.errors.length} rows skipped</span>}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <tbody className="divide-y divide-neutral-100">
                {preview.result.lines.slice(0, 6).map((l, i) => (
                  <tr key={i}>
                    <td className="py-1 pr-2 whitespace-nowrap">{l.date.toISOString().slice(0, 10)}</td>
                    <td className="py-1 pr-2">{l.description}</td>
                    <td className="py-1 pr-2 text-neutral-500">{l.reference}</td>
                    <td className={`py-1 text-right tabular whitespace-nowrap ${l.amountCents < 0 ? "text-red-700" : ""}`}>{formatNAD(l.amountCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.result.errors.length > 0 && (
            <ul className="text-xs text-amber-700">
              {preview.result.errors.slice(0, 5).map((e) => (
                <li key={e.row}>
                  Row {e.row}: {e.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <SubmitButton>Import statement</SubmitButton>
    </form>
  );
}
