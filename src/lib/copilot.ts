// AI copilot for staff: plain-language questions about the portfolio.
// Read-only by design: the model only receives a JSON snapshot and returns text. It has no tools,
// so it cannot write to the database. Without ANTHROPIC_API_KEY a rule-based fallback answers the
// common questions (arrears, balances, pending invoices, overdue compliance, letters).
import { formatNAD } from "./money";
import { portfolioSnapshot, type PortfolioSnapshot, type SnapshotProperty, type SnapshotUnit } from "./portfolio-snapshot";

export type CopilotTurn = { role: "user" | "assistant"; content: string };
export type CopilotAnswer = { answer: string; mode: "ai" | "fallback"; note?: string };

export type Intent =
  | { kind: "ARREARS"; minDays: number }
  | { kind: "BANK" }
  | { kind: "PENDING_INVOICES" }
  | { kind: "COMPLIANCE" }
  | { kind: "WORK_ORDERS" }
  | { kind: "LEASES" }
  | { kind: "LETTER" }
  | { kind: "SUMMARY" };

// ---------- Intent detection (pure) ----------

export function detectIntent(question: string): Intent {
  const q = question.toLowerCase();
  if (/\b(letter|draft|write|reminder|email to|sms to)\b/.test(q)) return { kind: "LETTER" };
  if (/\b(arrears?|owe|owing|debtors?|outstanding|behind|in debt|defaulters?|late pay|overdue (levies|levy|rent|accounts?))/.test(q)) {
    const m = q.match(/(\d{2,3})\s*\+?\s*days?/);
    const n = m ? Number(m[1]) : 0;
    return { kind: "ARREARS", minDays: n >= 120 ? 120 : n >= 90 ? 90 : n >= 60 ? 60 : n >= 30 ? 30 : 0 };
  }
  if (/\binvoices?\b|\bapprov|\bsuppliers?\b|\bpayables?\b|\bcreditors?\b/.test(q)) return { kind: "PENDING_INVOICES" };
  if (/\bcomplian|\bdeadline|\bstatutory|\boverdue\b|\bagm\b|\baudit/.test(q)) return { kind: "COMPLIANCE" };
  if (/\bwork orders?\b|\bmaintenance\b|\brepairs?\b|\bcontractors?\b|\burgent\b|\bfix/.test(q)) return { kind: "WORK_ORDERS" };
  if (/\bleases?\b|\bexpir|\brenewals?\b/.test(q)) return { kind: "LEASES" };
  if (/\bbank\b|\bcash\b|\breserve|\bbalance\b|\bfunds?\b/.test(q)) return { kind: "BANK" };
  return { kind: "SUMMARY" };
}

const GENERIC_WORDS = new Set(["the", "estate", "hoa", "flats", "villas", "corner", "shops", "park", "body", "corporate", "of"]);

/** Find which property a question refers to, by code ("KWV") or a distinctive word of its name ("Eros"). */
export function matchProperty<P extends { name: string; code: string }>(question: string, properties: P[]): P | null {
  const q = question.toLowerCase();
  for (const p of properties) if (q.includes(p.name.toLowerCase())) return p;
  for (const p of properties) if (new RegExp(`\\b${p.code.toLowerCase()}\\b`).test(q)) return p;
  for (const p of properties) {
    const words = p.name.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w));
    if (words.some((w) => new RegExp(`\\b${w}\\b`).test(q))) return p;
  }
  return null;
}

/** Find a unit mentioned as "Unit 7", "flat 2", "shop 3", "erf 4405" or by payment reference. */
export function matchUnit(question: string, properties: SnapshotProperty[], preferred: SnapshotProperty | null): { property: SnapshotProperty; unit: SnapshotUnit } | null {
  const m = question.match(/\b(unit|flat|shop|erf|section)\s*#?\s*(\d+)\b/i);
  const ref = question.match(/\b([A-Z]{2,5}\d{3})\b/i)?.[1]?.toUpperCase();
  const pool = preferred ? [preferred, ...properties.filter((p) => p.id !== preferred.id)] : properties;
  for (const p of pool) {
    for (const u of p.units) {
      if (ref && u.paymentReference.toUpperCase() === ref) return { property: p, unit: u };
      if (m) {
        const word = m[1].toLowerCase() === "section" ? "unit" : m[1].toLowerCase();
        if (u.label.toLowerCase() === `${word} ${m[2]}`) return { property: p, unit: u };
      }
    }
  }
  return null;
}

function overdueAmount(u: SnapshotUnit, minDays: number) {
  if (minDays >= 120) return u.d120plus;
  if (minDays >= 90) return u.d90 + u.d120plus;
  if (minDays >= 60) return u.d60 + u.d90 + u.d120plus;
  if (minDays >= 30) return u.d30 + u.d60 + u.d90 + u.d120plus;
  return Math.max(0, u.balanceCents);
}

function fmtDay(d: Date) {
  return d.toLocaleDateString("en-NA", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Windhoek" });
}

function oldestBucket(u: SnapshotUnit) {
  return u.d120plus ? "120+ days" : u.d90 ? "90 days" : u.d60 ? "60 days" : u.d30 ? "30 days" : "current";
}

// ---------- Rule-based fallback (pure) ----------

export function fallbackAnswer(question: string, snap: PortfolioSnapshot): string {
  const intent = detectIntent(question);
  const prop = matchProperty(question, snap.properties);
  const scope = prop ? [prop] : snap.properties;
  const where = prop ? ` at ${prop.name}` : " across the portfolio";
  const inScope = <T extends { propertyId: string }>(rows: T[]) => (prop ? rows.filter((r) => r.propertyId === prop.id) : rows);

  switch (intent.kind) {
    case "ARREARS": {
      const rows = scope.flatMap((p) => p.units.map((u) => ({ p, u, amt: overdueAmount(u, intent.minDays) }))).filter((r) => r.amt > 0);
      rows.sort((a, b) => b.amt - a.amt);
      const label = intent.minDays ? `more than ${intent.minDays} days in arrears` : "owing money";
      if (rows.length === 0) return `No units are ${label}${where}.`;
      const total = rows.reduce((s, r) => s + r.amt, 0);
      const lines = rows.map(
        (r) => `- ${r.u.label}${prop ? "" : ` (${r.p.code})`}, ${r.u.occupant ?? "no occupant on record"}: ${formatNAD(r.amt)} (total balance ${formatNAD(r.u.balanceCents)}, oldest ${oldestBucket(r.u)}, ref ${r.u.paymentReference})`,
      );
      return `${rows.length} ${rows.length === 1 ? "unit is" : "units are"} ${label}${where}, ${formatNAD(total)} in total:\n${lines.join("\n")}`;
    }
    case "BANK": {
      const lines = scope.map(
        (p) => `- ${p.name}: bank ${formatNAD(p.bankCents)}${p.reserveCents ? `, reserve fund ${formatNAD(p.reserveCents)}` : ""}${p.bankName ? ` (${p.bankName} ${p.bankAccount ?? ""})`.trimEnd() : ""}`,
      );
      const total = scope.reduce((s, p) => s + p.bankCents + p.reserveCents, 0);
      return `Ledger bank balances${where} as at ${fmtDay(snap.asOf)}:\n${lines.join("\n")}${scope.length > 1 ? `\nTotal including reserves: ${formatNAD(total)}` : ""}\nThese are ledger balances; unallocated bank lines may not be included yet.`;
    }
    case "PENDING_INVOICES": {
      const pending = inScope(snap.pendingInvoices);
      const approved = inScope(snap.approvedUnpaid);
      const out: string[] = [];
      out.push(
        pending.length
          ? `${pending.length} supplier ${pending.length === 1 ? "invoice is" : "invoices are"} waiting for trustee approval${where}:\n` +
              pending.map((i) => `- ${i.propertyName}: ${i.supplier} ${i.number}, ${formatNAD(i.amountCents)} (${i.approvals} of ${i.approvalsRequired} approvals${i.dueDate ? `, due ${fmtDay(i.dueDate)}` : ""})`).join("\n")
          : `No invoices are waiting for approval${where}.`,
      );
      if (approved.length)
        out.push(`${approved.length} approved but not yet paid:\n` + approved.map((i) => `- ${i.propertyName}: ${i.supplier} ${i.number}, ${formatNAD(i.amountCents)}${i.dueDate ? `, due ${fmtDay(i.dueDate)}` : ""}`).join("\n"));
      return out.join("\n\n");
    }
    case "COMPLIANCE": {
      const items = inScope(snap.compliance);
      const overdue = items.filter((c) => c.overdue);
      const soon = items.filter((c) => !c.overdue);
      const out: string[] = [];
      out.push(overdue.length ? `Overdue compliance items${where}:\n` + overdue.map((c) => `- ${c.propertyName}: ${c.title}, due ${fmtDay(c.dueDate)}${c.legalRef ? ` (${c.legalRef})` : ""}`).join("\n") : `No overdue compliance items${where}.`);
      if (soon.length) out.push(`Due in the next 60 days:\n` + soon.map((c) => `- ${c.propertyName}: ${c.title}, due ${fmtDay(c.dueDate)}`).join("\n"));
      return out.join("\n\n");
    }
    case "WORK_ORDERS": {
      const wos = inScope(snap.workOrders);
      if (!wos.length) return `No open work orders${where}.`;
      const rank: Record<string, number> = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 };
      wos.sort((a, b) => (rank[a.priority] ?? 9) - (rank[b.priority] ?? 9));
      return `${wos.length} open work orders${where}:\n` + wos.map((w) => `- [${w.priority.toLowerCase()}] ${w.propertyName}${w.unit ? `, ${w.unit}` : ""}: ${w.title} (${w.status.replace(/_/g, " ").toLowerCase()})`).join("\n");
    }
    case "LEASES": {
      const ls = inScope(snap.expiringLeases);
      if (!ls.length) return `No leases expire in the next 60 days${where}.`;
      return `Leases expiring in the next 60 days${where}:\n` + ls.map((l) => `- ${l.propertyName}, ${l.unit}: ${l.tenant}, ends ${fmtDay(l.endDate)}, rent ${formatNAD(l.rentCents)}`).join("\n");
    }
    case "LETTER": {
      const hit = matchUnit(question, snap.properties, prop);
      if (!hit) return "Which unit should the letter be for? Mention it like \"Unit 7 at KWV\" or by its payment reference (e.g. KWV007).";
      return arrearsLetter(hit.property, hit.unit, snap.asOf);
    }
    case "SUMMARY": {
      const units = snap.properties.reduce((s, p) => s + p.units.length, 0);
      const owing = snap.properties.flatMap((p) => p.units).reduce((s, u) => s + Math.max(0, u.balanceCents), 0);
      const bank = snap.properties.reduce((s, p) => s + p.bankCents + p.reserveCents, 0);
      return [
        `Portfolio as at ${fmtDay(snap.asOf)}: ${snap.properties.length} properties, ${units} units.`,
        `- Debtors owing: ${formatNAD(owing)}`,
        `- Bank and reserves: ${formatNAD(bank)}`,
        `- Invoices awaiting approval: ${snap.pendingInvoices.length}`,
        `- Overdue compliance items: ${snap.compliance.filter((c) => c.overdue).length}`,
        `- Open work orders: ${snap.workOrders.length}`,
        "",
        "Try: \"which units at KWV are more than 60 days in arrears?\", \"what is the bank balance of Eros Park?\", \"which invoices need approval?\", \"draft a friendly arrears letter for Unit 7\".",
      ].join("\n");
    }
  }
}

/** A friendly, factual arrears reminder. Staff review and send it themselves. */
export function arrearsLetter(p: SnapshotProperty, u: SnapshotUnit, asOf: Date): string {
  const name = u.occupant ?? "Owner";
  const rental = p.kind === "RENTAL_RESIDENTIAL" || p.kind === "RENTAL_COMMERCIAL";
  if (u.balanceCents <= 0) {
    return `${u.label} at ${p.name} has no arrears (balance ${formatNAD(u.balanceCents)}), so no arrears letter is needed.`;
  }
  const payee = p.kind === "SECTIONAL_TITLE" ? `Body Corporate ${p.name}` : p.name;
  const overdue = u.d30 + u.d60 + u.d90 + u.d120plus;
  return [
    `Subject: Friendly reminder: ${rental ? "rent" : "levy"} account for ${u.label}, ${p.name}`,
    "",
    `Dear ${name},`,
    "",
    `We hope you are well. According to our records, the ${rental ? "rent" : "levy"} account for ${u.label} at ${p.name} shows a balance of ${formatNAD(u.balanceCents)} as at ${fmtDay(asOf)}${overdue > 0 ? `, of which ${formatNAD(overdue)} is overdue (the oldest amount is ${oldestBucket(u)} old)` : ""}.`,
    "",
    `We understand that things can slip through the cracks. Please pay the outstanding amount within 14 days to:`,
    `  Account name: ${payee}`,
    p.bankName ? `  Bank: ${p.bankName}` : null,
    p.bankAccount ? `  Account number: ${p.bankAccount}` : null,
    `  Reference: ${u.paymentReference}`,
    "",
    `If you have already paid, thank you, and please send us the proof of payment so we can allocate it. If you are having difficulty, please contact us so we can discuss a payment arrangement${rental ? "" : " with the trustees"}.`,
    "",
    rental
      ? "Please note that interest may be charged on overdue amounts as set out in your lease."
      : "Please note that interest may be charged on overdue levies at the rate set by the trustees (Sectional Titles Rules; confirm with your lawyer before taking further steps).",
    "",
    "Kind regards,",
    "The managing agent",
  ]
    .filter((l) => l !== null)
    .join("\n");
}

// ---------- Context for the model ----------

/** Compact JSON context: amounts as N$ strings, only units with a balance listed individually. */
export function buildContext(snap: PortfolioSnapshot, orgName: string) {
  return {
    organisation: orgName,
    asOf: snap.asOf.toISOString().slice(0, 10),
    currency: "NAD",
    properties: snap.properties.map((p) => {
      const withBalance = p.units.filter((u) => u.balanceCents !== 0);
      return {
        name: p.name,
        code: p.code,
        kind: p.kind,
        town: p.town,
        bank: { name: p.bankName, account: p.bankAccount, balance: formatNAD(p.bankCents) },
        reserveFund: p.reserveCents ? formatNAD(p.reserveCents) : undefined,
        unitCount: p.units.length,
        unitsWithZeroBalance: p.units.length - withBalance.length,
        unitBalances: withBalance.map((u) => ({
          unit: u.label,
          ref: u.paymentReference,
          [u.occupantRole === "TENANT" ? "tenant" : "owner"]: u.occupant,
          balance: formatNAD(u.balanceCents),
          aging: { current: formatNAD(u.current), d30: formatNAD(u.d30), d60: formatNAD(u.d60), d90: formatNAD(u.d90), d120plus: formatNAD(u.d120plus) },
        })),
      };
    }),
    invoicesAwaitingApproval: snap.pendingInvoices.map((i) => ({
      property: i.propertyName,
      supplier: i.supplier,
      number: i.number,
      amount: formatNAD(i.amountCents),
      approvals: `${i.approvals}/${i.approvalsRequired}`,
      due: i.dueDate?.toISOString().slice(0, 10),
      description: i.description,
    })),
    invoicesApprovedUnpaid: snap.approvedUnpaid.map((i) => ({ property: i.propertyName, supplier: i.supplier, number: i.number, amount: formatNAD(i.amountCents) })),
    complianceDueOrOverdue: snap.compliance.map((c) => ({ property: c.propertyName, title: c.title, due: c.dueDate.toISOString().slice(0, 10), overdue: c.overdue, legalRef: c.legalRef })),
    openWorkOrders: snap.workOrders.map((w) => ({ property: w.propertyName, unit: w.unit, title: w.title, priority: w.priority, status: w.status })),
    leasesExpiringIn60Days: snap.expiringLeases.map((l) => ({ property: l.propertyName, unit: l.unit, tenant: l.tenant, ends: l.endDate.toISOString().slice(0, 10), rent: formatNAD(l.rentCents) })),
  };
}

const SYSTEM_PROMPT = `You are the PropertyOS copilot for staff of a Namibian managing agent (sectional title bodies corporate, HOAs and rentals; currency N$).
Answer using only the JSON portfolio snapshot provided. If the snapshot does not contain the answer, say so plainly and suggest where in PropertyOS to look.
Be concise and practical. Use short lists for units or items. Quote amounts exactly as given (N$ with space thousand separators).
Aging buckets: d30 means 30-59 days old, d60 means 60-89, d90 means 90-119, d120plus means 120 days or older. "More than 60 days in arrears" means d60 + d90 + d120plus > 0.
You are read-only: you cannot change records, send messages or post transactions. When asked to draft a letter or message, write it for staff to review and send themselves, in a friendly, respectful tone, including the payment reference and bank details from the snapshot.
When referring to Namibian law (Sectional Titles Act 2 of 2009, Rules GN 224/2014, Rent Ordinance), keep it general and add "confirm with a lawyer".`;

// Models that accept server-side refusal fallbacks ("default" routing).
const FALLBACK_MODELS = new Set(["claude-sonnet-5-5", "claude-opus-5-5", "claude-opus-5", "claude-fable-5-1", "claude-fable-5-2"]);

/** Keep only well-formed, recent turns from client-supplied history. */
export function sanitizeHistory(raw: unknown): CopilotTurn[] {
  if (!Array.isArray(raw)) return [];
  const turns = raw
    .filter((t): t is CopilotTurn => !!t && typeof t === "object" && (t.role === "user" || t.role === "assistant") && typeof t.content === "string" && t.content.trim().length > 0)
    .map((t) => ({ role: t.role, content: t.content.slice(0, 4000) }))
    .slice(-6);
  // The API needs the conversation to start with a user turn.
  while (turns.length && turns[0].role !== "user") turns.shift();
  return turns;
}

async function callClaude(question: string, history: CopilotTurn[], context: unknown, apiKey: string): Promise<string> {
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
  const body: Record<string, unknown> = {
    model,
    max_tokens: 4000,
    system: [
      { type: "text", text: SYSTEM_PROMPT },
      { type: "text", text: `Portfolio snapshot (JSON):\n${JSON.stringify(context)}`, cache_control: { type: "ephemeral" } },
    ],
    messages: [...history, { role: "user", content: question }],
  };
  const headers: Record<string, string> = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  if (FALLBACK_MODELS.has(model)) {
    headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
    body.fallbacks = "default";
  }
  const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Anthropic API error ${res.status}: ${text.slice(0, 200)}`);
  }
  const data = (await res.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] };
  if (data.stop_reason === "refusal") return "The AI declined to answer this question. Try rephrasing it.";
  const text = (data.content ?? [])
    .filter((b) => b.type === "text" && b.text)
    .map((b) => b.text)
    .join("\n")
    .trim();
  return text || "The AI returned an empty answer. Please try again.";
}

/** Answer a staff question about their organisation's portfolio. Read-only. */
export async function askCopilot(args: { orgId: string; orgName: string; question: string; history?: CopilotTurn[] }): Promise<CopilotAnswer> {
  const question = args.question.trim().slice(0, 2000);
  if (!question) return { answer: "Please type a question.", mode: "fallback" };
  const snap = await portfolioSnapshot(args.orgId);
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    return { answer: fallbackAnswer(question, snap), mode: "fallback", note: "Basic mode: full AI answers need an ANTHROPIC_API_KEY on the server." };
  }
  try {
    const answer = await callClaude(question, args.history ?? [], buildContext(snap, args.orgName), key);
    return { answer, mode: "ai" };
  } catch (e) {
    console.error("[copilot] AI call failed, using fallback:", e instanceof Error ? e.message : e);
    return { answer: fallbackAnswer(question, snap), mode: "fallback", note: "The AI service could not be reached, so this is a basic answer." };
  }
}
