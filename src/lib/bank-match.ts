// Bank line auto-matching (pure). Decides which unit a money-in line belongs to, and suggests
// an expense account for money-out lines. Nothing is posted here: staff confirm suggestions.

export type MatchUnit = {
  id: string;
  label: string; // "Unit 7", "Flat 2", "Erf 4401"
  paymentReference: string; // "KWV007"
  /** Names of the current owner(s) or tenant(s). */
  partyNames: string[];
  openBalanceCents: number; // what the unit owes now (positive)
  lastChargeCents: number | null; // latest charge (levy / rent) billed to the unit
};

export type MatchLine = { description: string; reference: string | null; amountCents: number };

export type MatchResult =
  | { status: "SUGGESTED"; unitId: string; confidence: number; reason: string }
  | { status: "UNMATCHED"; unitId: null; confidence: null; reason: string; hintUnitId?: string | null };

export const HIGH_CONFIDENCE = 0.95;

type RefParts = { prefix: string; number: number };

/** Split a payment reference like "KWV009" into prefix and number. */
export function splitReference(ref: string): RefParts | null {
  const m = /^([A-Z]+)[\s-]*0*(\d+)$/.exec(ref.toUpperCase().replace(/\s+/g, ""));
  return m ? { prefix: m[1], number: Number(m[2]) } : null;
}

/**
 * All reference-shaped tokens in free text: letters followed by digits, tolerant of case,
 * spaces, dashes and leading zeros ("kwv 009", "KWV-9", "KWV009LEVY").
 */
export function referenceTokens(text: string): RefParts[] {
  const out: RefParts[] = [];
  const re = /(?<![A-Z])([A-Z]{2,8})[\s\-/#]*0*(\d{1,5})(?!\d)/g;
  const upper = text.toUpperCase();
  let m: RegExpExecArray | null;
  while ((m = re.exec(upper))) out.push({ prefix: m[1], number: Number(m[2]) });
  // also try the text with every space removed, catching "K W V 0 0 9"
  const squashed = upper.replace(/[^A-Z0-9]/g, " ").replace(/(?<=[A-Z0-9]) (?=[A-Z0-9])/g, "");
  if (squashed !== upper) {
    const re2 = /([A-Z]{2,8})0*(\d{1,5})(?!\d)/g;
    while ((m = re2.exec(squashed))) out.push({ prefix: m[1], number: Number(m[2]) });
  }
  return out;
}

function haystack(line: MatchLine) {
  return `${line.description} ${line.reference ?? ""}`;
}

/** Units whose payment reference appears in the line. */
export function unitsByReference(line: MatchLine, units: MatchUnit[]) {
  const tokens = referenceTokens(haystack(line));
  return units.filter((u) => {
    const ref = splitReference(u.paymentReference);
    if (!ref) return false;
    return tokens.some((t) => t.number === ref.number && (t.prefix === ref.prefix || t.prefix.endsWith(ref.prefix)));
  });
}

const WORD = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();

/** Unit label ("Unit 7", "Flat 2") as separate words in the text, e.g. "UNIT 7", "UNIT7", "Unit-07". */
export function labelMentioned(text: string, label: string) {
  const m = /^([A-Za-z]+)\s*0*(\d+)$/.exec(label.trim());
  const t = ` ${WORD(text)} `;
  if (m) {
    const re = new RegExp(`(?:^|\\s)${m[1].toUpperCase()}\\s?0*${m[2]}(?=\\s|$)`);
    return re.test(t);
  }
  return t.includes(` ${WORD(label)} `);
}

const NAME_STOPWORDS = new Set(["VAN", "DER", "DEN", "DE", "DU", "LE", "MR", "MRS", "MS", "DR", "PTY", "LTD", "CC", "THE", "AND", "INC", "TRUST", "CO"]);

/** Surname (last meaningful word, 3+ letters) of a person's name. */
export function surnameOf(name: string) {
  const words = WORD(name).split(" ").filter((w) => w.length >= 3 && !NAME_STOPWORDS.has(w) && !/\d/.test(w));
  return words.length ? words[words.length - 1] : null;
}

export function surnameMentioned(text: string, names: string[]) {
  const t = ` ${WORD(text)} `;
  return names.some((n) => {
    const s = surnameOf(n);
    return s !== null && t.includes(` ${s} `);
  });
}

/**
 * Match one money-in bank line to a unit.
 * 1. Exact payment reference (case/space-insensitive) on exactly one unit: high confidence.
 * 2. Unit label or owner/tenant surname, AND amount equals the open balance or the last charge: suggested.
 * 3. Otherwise unmatched (a single unit named in the text is returned as a hint for manual allocation).
 */
export function matchLine(line: MatchLine, units: MatchUnit[]): MatchResult {
  if (line.amountCents <= 0) return { status: "UNMATCHED", unitId: null, confidence: null, reason: "Money out" };
  const byRef = unitsByReference(line, units);
  if (byRef.length === 1) {
    return { status: "SUGGESTED", unitId: byRef[0].id, confidence: 0.99, reason: `Payment reference ${byRef[0].paymentReference}` };
  }
  if (byRef.length > 1) {
    return { status: "UNMATCHED", unitId: null, confidence: null, reason: `Several references found (${byRef.map((u) => u.paymentReference).join(", ")})` };
  }
  const text = haystack(line);
  const amountFits = (u: MatchUnit) => line.amountCents === u.openBalanceCents || (u.lastChargeCents !== null && line.amountCents === u.lastChargeCents);
  const byLabel = units.filter((u) => labelMentioned(text, u.label));
  const labelHits = byLabel.filter(amountFits);
  if (labelHits.length === 1) {
    const u = labelHits[0];
    return { status: "SUGGESTED", unitId: u.id, confidence: 0.8, reason: `${u.label} named and amount equals ${line.amountCents === u.openBalanceCents ? "the balance owing" : "the last charge"}` };
  }
  const bySurname = units.filter((u) => surnameMentioned(text, u.partyNames));
  const nameHits = bySurname.filter(amountFits);
  if (nameHits.length === 1) {
    const u = nameHits[0];
    return { status: "SUGGESTED", unitId: u.id, confidence: 0.7, reason: `Surname of ${u.label}'s account holder and amount match` };
  }
  const hint = byLabel.length === 1 ? byLabel[0] : bySurname.length === 1 ? bySurname[0] : null;
  return {
    status: "UNMATCHED",
    unitId: null,
    confidence: null,
    reason: hint ? `${hint.label} mentioned but the amount does not match what is owed` : "No reference found",
    hintUnitId: hint?.id ?? null,
  };
}

/** Keywords that suggest an expense account (by account name) for money-out lines. */
const EXPENSE_HINTS: { re: RegExp; account: RegExp }[] = [
  { re: /\b(BANK )?(CHARGES?|FEES?|SERVICE FEE|ADMIN FEE|CASH DEP(OSIT)? FEE|SMS NOTIFY|MONTHLY FEE)\b/i, account: /bank charges/i },
  { re: /\b(CITY OF WINDHOEK|MUNICIPAL|MUNICIPALITY|RATES|REFUSE)\b/i, account: /municipal|rates/i },
  { re: /\b(NAMPOWER|CENORED|ERONGO RED|ELECTRICITY|WATER)\b/i, account: /electricity|water/i },
  { re: /\b(INSURANCE|INSURE|SANTAM|HOLLARD|OLD MUTUAL)\b/i, account: /insurance/i },
  { re: /\b(SECURITY|GUARD|ALARM|ARMED RESPONSE)\b/i, account: /security/i },
  { re: /\b(GARDEN|CLEANING|CLEANERS)\b/i, account: /garden|cleaning/i },
  { re: /\b(PLUMB|ELECTRIC(AL)?|REPAIR|MAINTENANCE|ROOF)\w*/i, account: /repairs|maintenance/i },
  { re: /\b(AUDIT|ACCOUNTING)\w*/i, account: /audit|accounting/i },
];

export function suggestExpenseAccount<T extends { id: string; name: string }>(description: string, accounts: T[]): T | null {
  for (const h of EXPENSE_HINTS) {
    if (h.re.test(description)) {
      const acc = accounts.find((a) => h.account.test(a.name));
      if (acc) return acc;
    }
  }
  return null;
}

/**
 * Bank reconciliation summary.
 * Statement balance less bank lines not yet posted to the ledger should equal the ledger bank
 * balance; anything left is a timing difference (ledger items not yet on the statement) or an error.
 */
export function reconcile(args: { statementBalanceCents: number | null; ledgerBalanceCents: number; unpostedCents: number }) {
  if (args.statementBalanceCents === null) return null;
  const adjusted = args.statementBalanceCents - args.unpostedCents;
  return { adjustedStatementCents: adjusted, differenceCents: adjusted - args.ledgerBalanceCents, reconciled: adjusted === args.ledgerBalanceCents };
}
