// Bank statement parsing (pure, runs on server and in the browser for the import preview).
// Supports CSV exports from Namibian banks (Bank Windhoek, FNB Namibia, Standard Bank, Nedbank)
// with flexible column detection, and OFX/QFX files. Amounts are returned in integer cents,
// + money in, - money out.
import { parseToCents } from "./money";

export type ParsedBankLine = {
  date: Date;
  description: string;
  reference: string | null;
  amountCents: number;
  balanceCents?: number | null;
  /** Bank's own transaction id (OFX FITID), when present. */
  bankId?: string | null;
};

export type ColumnMapping = {
  date: number;
  description: number;
  reference: number | null;
  amount: number | null;
  debit: number | null;
  credit: number | null;
  balance: number | null;
  /** Optional "Dr"/"Cr" indicator column (some exports keep the sign separately). */
  drcr: number | null;
};

export type CsvParseResult = {
  format: "CSV";
  headerRow: number; // index into rows, -1 when there is no header
  headers: string[];
  mapping: ColumnMapping;
  lines: ParsedBankLine[];
  errors: { row: number; message: string }[];
  /** Closing balance from the balance column on the latest line, if the export has one. */
  closingBalanceCents: number | null;
  closingDate: Date | null;
};

export class BankImportError extends Error {}

// ---------- CSV tokenising ----------

/** Pick the delimiter that splits the first lines most consistently. */
export function detectDelimiter(text: string): string {
  const sample = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  let best = ",";
  let bestScore = -1;
  for (const d of [",", ";", "\t", "|"]) {
    const counts = sample.map((l) => splitCsvLine(l, d).length);
    const multi = counts.filter((c) => c > 1);
    if (multi.length === 0) continue;
    // most common column count, weighted by how many lines share it
    const freq = new Map<number, number>();
    for (const c of multi) freq.set(c, (freq.get(c) ?? 0) + 1);
    const [cols, n] = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
    const score = n * 100 + cols;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

function splitCsvLine(line: string, delimiter: string): string[] {
  return parseCsv(line, delimiter)[0] ?? [];
}

/** RFC 4180-ish CSV parser: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field.trim() === "") {
      field = "";
      quoted = true;
    } else if (c === delimiter) {
      row.push(field.trim());
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f !== ""));
}

// ---------- Values ----------

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  // Afrikaans / German abbreviations seen on some exports
  mrt: 3, mei: 5, okt: 10, des: 12, mär: 3, mai: 5, dez: 12,
};

function monthNumber(name: string) {
  const k = name.toLowerCase();
  return MONTHS[k] ?? MONTHS[k.slice(0, 3)] ?? null;
}

function mkDate(y: number, m: number, d: number): Date | null {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d, 12));
  if (date.getUTCMonth() !== m - 1) return null;
  return date;
}

/**
 * Parse the date formats banks export. Namibia writes day before month, so "03/11/2026"
 * is 3 November. Returns midday UTC so the date shows unchanged in Windhoek.
 */
export function parseBankDate(raw: string): Date | null {
  const s = raw.trim().replace(/^'+/, "");
  if (!s) return null;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/.exec(s); // 2026-11-03, 2026/11/03
  if (m) return mkDate(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:[ T].*)?$/.exec(s); // 03/11/2026, 3-11-26
  if (m) {
    let d = +m[1];
    let mo = +m[2];
    if (mo > 12 && d <= 12) [d, mo] = [mo, d]; // clearly mm/dd
    return mkDate(+m[3], mo, d);
  }
  m = /^(\d{1,2})[\s-]+([A-Za-zä]{3,9})\.?[\s-]+(\d{2,4})$/.exec(s); // 03 Nov 2026, 3-Nov-26
  if (m) {
    const mo = monthNumber(m[2]);
    return mo ? mkDate(+m[3], mo, +m[1]) : null;
  }
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(s); // Nov 3, 2026
  if (m) {
    const mo = monthNumber(m[1]);
    return mo ? mkDate(+m[3], mo, +m[2]) : null;
  }
  m = /^(\d{4})(\d{2})(\d{2})/.exec(s); // 20261103 (OFX, some FNB exports)
  if (m) return mkDate(+m[1], +m[2], +m[3]);
  return null;
}

/** Parse a bank amount: "1 234.56", "-50.00", "(18.75)", "1,234.56 CR", "500.00 Dr", "N$ 1 000,00". */
export function parseBankAmount(raw: string): number | null {
  let s = raw.trim();
  if (!s || s === "-") return null;
  let sign = 1;
  const suffix = /\s*(CR|DR|C|D)\.?$/i.exec(s);
  if (suffix && /\d/.test(s.slice(0, suffix.index))) {
    if (/^d/i.test(suffix[1])) sign = -1;
    s = s.slice(0, suffix.index);
  }
  s = s.replace(/^\+/, "");
  try {
    const cents = parseToCents(s);
    return cents * sign;
  } catch {
    return null;
  }
}

// ---------- Column detection ----------

const HEADER_PATTERNS: Record<keyof Omit<ColumnMapping, "drcr">, RegExp> & { drcr: RegExp } = {
  date: /^(transaction |trans\.? |posting |post |value |effective )?date$|^datum$|^date posted$|^txn date$/i,
  description: /description|narrative|details|particulars|transaction$|^transaction description|beskrywing|^memo$|^payee$|^name$/i,
  reference: /reference|^ref\.?$|ref(erence)? ?(no|number)|cheque|their ref|your ref|statement ref|verwysing/i,
  amount: /^amount|^bedrag|transaction amount|^value$|^amount \(n\$\)|^amount \(nad\)/i,
  debit: /^debits?( amount)?$|withdrawal|money out|paid out|^dr$|debit \(|^debiet/i,
  credit: /^credits?( amount)?$|deposit|money in|paid in|^cr$|credit \(|^krediet/i,
  balance: /balance|saldo/i,
  drcr: /^(dr\/cr|cr\/dr|d\/c|c\/d|type|debit\/credit|dc)$/i,
};

function looksLikeHeader(row: string[]) {
  const date = row.some((c) => HEADER_PATTERNS.date.test(c) || /date/i.test(c));
  const money = row.some((c) => HEADER_PATTERNS.amount.test(c) || HEADER_PATTERNS.debit.test(c) || HEADER_PATTERNS.credit.test(c));
  return date && money;
}

/** Find the column mapping from header names. Returns null fields when a column is absent. */
export function mappingFromHeaders(headers: string[]): Partial<ColumnMapping> {
  const used = new Set<number>();
  const find = (key: keyof ColumnMapping, extra?: (h: string) => boolean) => {
    const idx = headers.findIndex((h, i) => !used.has(i) && HEADER_PATTERNS[key].test(h.trim()) && (!extra || extra(h)));
    if (idx >= 0) used.add(idx);
    return idx >= 0 ? idx : null;
  };
  // order matters: balance before amount (so "Balance amount" is not taken as amount),
  // debit/credit before description ("Credit transaction" is not a description)
  const balance = find("balance");
  const date = find("date") ?? (() => {
    const i = headers.findIndex((h, j) => !used.has(j) && /date/i.test(h));
    if (i >= 0) used.add(i);
    return i >= 0 ? i : null;
  })();
  const drcr = find("drcr");
  const amount = find("amount");
  const debit = find("debit");
  const credit = find("credit");
  const reference = find("reference");
  const description = find("description");
  return { date: date ?? undefined, description: description ?? undefined, reference, amount, debit, credit, balance, drcr };
}

/** Guess columns from cell contents when there is no header row. */
export function mappingFromContent(rows: string[][]): Partial<ColumnMapping> {
  const width = Math.max(...rows.map((r) => r.length));
  const stats = Array.from({ length: width }, (_, c) => {
    const cells = rows.map((r) => r[c] ?? "").filter((x) => x !== "");
    return {
      c,
      dates: cells.filter((x) => parseBankDate(x)).length / Math.max(1, cells.length),
      numbers: cells.filter((x) => /\d/.test(x) && parseBankAmount(x) !== null).length / Math.max(1, cells.length),
      avgLen: cells.reduce((s, x) => s + x.length, 0) / Math.max(1, cells.length),
      filled: cells.length / Math.max(1, rows.length),
    };
  });
  const date = stats.find((s) => s.dates > 0.8)?.c;
  const numeric = stats.filter((s) => s.c !== date && s.numbers > 0.8 && s.dates < 0.5);
  const text = stats.filter((s) => s.c !== date && !numeric.includes(s)).sort((a, b) => b.avgLen - a.avgLen);
  // with two numeric columns, assume amount then running balance (most common export layout)
  const amount = numeric[0]?.c ?? null;
  const balance = numeric.length >= 2 ? numeric[numeric.length - 1].c : null;
  return { date, description: text[0]?.c, reference: text[1]?.c ?? null, amount, debit: null, credit: null, balance, drcr: null };
}

function completeMapping(m: Partial<ColumnMapping>): ColumnMapping | null {
  if (m.date === undefined || m.date === null) return null;
  if (m.description === undefined || m.description === null) return null;
  const hasAmount = m.amount !== null && m.amount !== undefined;
  const hasDrCr = (m.debit ?? null) !== null || (m.credit ?? null) !== null;
  if (!hasAmount && !hasDrCr) return null;
  return {
    date: m.date,
    description: m.description,
    reference: m.reference ?? null,
    amount: hasAmount ? m.amount! : null,
    debit: hasAmount ? null : (m.debit ?? null),
    credit: hasAmount ? null : (m.credit ?? null),
    balance: m.balance ?? null,
    drcr: m.drcr ?? null,
  };
}

/** Find header row and column mapping. `override` lets staff pick columns by hand. */
export function detectCsvLayout(rows: string[][], override?: Partial<ColumnMapping>) {
  const headerRow = rows.slice(0, 30).findIndex(looksLikeHeader);
  const headers = headerRow >= 0 ? rows[headerRow] : [];
  const body = headerRow >= 0 ? rows.slice(headerRow + 1) : rows;
  const detected = headerRow >= 0 ? mappingFromHeaders(headers) : mappingFromContent(body.slice(0, 50));
  // fall back to content sniffing for anything the headers did not reveal
  const sniffed = headerRow >= 0 && (detected.date === undefined || detected.description === undefined) ? mappingFromContent(body.slice(0, 50)) : {};
  const merged: Partial<ColumnMapping> = { ...sniffed, ...stripUndefined(detected), ...stripUndefined(override ?? {}) };
  return { headerRow, headers, mapping: completeMapping(merged), partial: merged };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Parse a CSV bank statement. Rows that are not transactions (totals, blank, opening balance) are skipped. */
export function parseCsvStatement(text: string, override?: Partial<ColumnMapping>): CsvParseResult {
  const delimiter = detectDelimiter(text);
  const rows = parseCsv(text, delimiter);
  if (rows.length === 0) throw new BankImportError("The file is empty");
  const layout = detectCsvLayout(rows, override);
  if (!layout.mapping) {
    throw new BankImportError(
      "Could not find the date, description and amount columns. Choose the columns by hand." +
        (layout.headers.length ? ` Columns found: ${layout.headers.join(", ")}` : ""),
    );
  }
  const m = layout.mapping;
  const lines: ParsedBankLine[] = [];
  const errors: { row: number; message: string }[] = [];
  const start = layout.headerRow + 1;
  for (let r = start; r < rows.length; r++) {
    const row = rows[r];
    const cell = (i: number | null) => (i === null ? "" : (row[i] ?? "").trim());
    const rawDate = cell(m.date);
    const date = parseBankDate(rawDate);
    if (!date) {
      // footers like "Closing balance" or blank separators: skip quietly unless it looks like a transaction
      if (rawDate && /\d/.test(rawDate) && row.length >= 3) errors.push({ row: r + 1, message: `Unreadable date "${rawDate}"` });
      continue;
    }
    const description = cell(m.description).replace(/\s+/g, " ");
    if (/^(opening|closing|brought forward|carried forward|balance b\/f|balance c\/f)\b/i.test(description)) continue;
    let amount: number | null;
    if (m.amount !== null) {
      amount = parseBankAmount(cell(m.amount));
      if (amount !== null && m.drcr !== null) {
        const flag = cell(m.drcr).toUpperCase();
        if (flag.startsWith("D")) amount = -Math.abs(amount);
        else if (flag.startsWith("C")) amount = Math.abs(amount);
      }
    } else {
      const dr = m.debit !== null ? parseBankAmount(cell(m.debit)) : null;
      const cr = m.credit !== null ? parseBankAmount(cell(m.credit)) : null;
      amount = dr === null && cr === null ? null : Math.abs(cr ?? 0) - Math.abs(dr ?? 0);
    }
    if (amount === null || amount === 0) {
      if (cell(m.amount ?? m.debit ?? m.credit ?? null) !== "") errors.push({ row: r + 1, message: "Unreadable amount" });
      continue;
    }
    const reference = cell(m.reference) || null;
    const balance = m.balance !== null ? parseBankAmount(cell(m.balance)) : null;
    lines.push({ date, description: description || reference || "(no description)", reference, amountCents: amount, balanceCents: balance });
  }
  // closing balance: the last row of the latest date with a balance (exports run either direction)
  let closingBalanceCents: number | null = null;
  let closingDate: Date | null = null;
  const withBal = lines.filter((l) => l.balanceCents !== null && l.balanceCents !== undefined);
  if (withBal.length) {
    const ascending = withBal[0].date <= withBal[withBal.length - 1].date;
    const last = ascending ? withBal[withBal.length - 1] : withBal[0];
    closingBalanceCents = last.balanceCents ?? null;
    closingDate = last.date;
  }
  return { format: "CSV", headerRow: layout.headerRow, headers: layout.headers, mapping: m, lines, errors, closingBalanceCents, closingDate };
}

// ---------- OFX ----------

export type OfxParseResult = {
  format: "OFX";
  lines: ParsedBankLine[];
  errors: { row: number; message: string }[];
  closingBalanceCents: number | null;
  closingDate: Date | null;
};

function ofxTag(block: string, tag: string): string | null {
  // works for SGML (<TAG>value) and XML (<TAG>value</TAG>)
  const m = new RegExp(`<${tag}>([^<\\r\\n]*)`, "i").exec(block);
  return m ? m[1].trim() : null;
}

function decodeEntities(s: string) {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

export function parseOfx(text: string): OfxParseResult {
  if (!/<OFX>/i.test(text)) throw new BankImportError("This does not look like an OFX file");
  const blocks = text.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>/i)[0]);
  const lines: ParsedBankLine[] = [];
  const errors: { row: number; message: string }[] = [];
  blocks.forEach((b, i) => {
    const date = parseBankDate(ofxTag(b, "DTPOSTED") ?? "");
    const amt = ofxTag(b, "TRNAMT");
    const amount = amt ? parseBankAmount(amt) : null;
    if (!date || amount === null) {
      errors.push({ row: i + 1, message: "Transaction without date or amount" });
      return;
    }
    if (amount === 0) return;
    const name = decodeEntities(ofxTag(b, "NAME") ?? "");
    const memo = decodeEntities(ofxTag(b, "MEMO") ?? "");
    const description = [name, memo && memo !== name ? memo : ""].filter(Boolean).join(" ").replace(/\s+/g, " ") || "(no description)";
    const reference = ofxTag(b, "REFNUM") || ofxTag(b, "CHECKNUM") || null;
    lines.push({ date, description, reference, amountCents: amount, bankId: ofxTag(b, "FITID") });
  });
  const ledger = /<LEDGERBAL>([\s\S]*?)(<\/LEDGERBAL>|<AVAILBAL>|<\/STMTRS>|$)/i.exec(text);
  const balAmt = ledger ? ofxTag(ledger[1], "BALAMT") : null;
  const balDate = ledger ? ofxTag(ledger[1], "DTASOF") : null;
  return {
    format: "OFX",
    lines,
    errors,
    closingBalanceCents: balAmt ? parseBankAmount(balAmt) : null,
    closingDate: balDate ? parseBankDate(balDate) : null,
  };
}

// ---------- Entry point and dedupe ----------

export function isOfx(fileName: string, text: string) {
  return /\.(ofx|qfx)$/i.test(fileName) || /^\s*(OFXHEADER|<\?xml[^>]*>\s*<\?OFX|<OFX>)/i.test(text);
}

export function parseStatement(fileName: string, text: string, override?: Partial<ColumnMapping>): CsvParseResult | OfxParseResult {
  return isOfx(fileName, text) ? parseOfx(text) : parseCsvStatement(text, override);
}

/** 32-bit FNV-1a hash as 8 hex chars (deterministic, no crypto dependency). */
function fnv1a(s: string, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function normaliseText(s: string | null | undefined) {
  return (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Dedupe key per line. Identical lines on the same day (two N$500 deposits) are told apart by
 * their occurrence number in the file, so re-importing the same or an overlapping statement
 * does not create duplicates but genuine repeats are kept. OFX lines use the bank's FITID.
 */
export function fingerprintLines(lines: ParsedBankLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    if (l.bankId) return `ofx:${l.bankId}`;
    const base = [l.date.toISOString().slice(0, 10), l.amountCents, normaliseText(l.description), normaliseText(l.reference)].join("|");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return `csv:${fnv1a(base)}${fnv1a(base, 0x01234567)}:${n}`;
  });
}
