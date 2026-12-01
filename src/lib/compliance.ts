import { db } from "./db";

/**
 * Statutory and good-practice compliance items for a Namibian body corporate,
 * based on the Sectional Titles Act 2 of 2009 and the Sectional Titles Rules (GN 224/2014).
 * Offsets are relative to the financial year-end (default: last day of February, r49).
 * Legal references should be confirmed by a Namibian property lawyer before go-live.
 */
export type ComplianceTemplate = {
  code: string;
  title: string;
  description: string;
  legalRef: string;
  /** months after financial year-end the item falls due (negative = before) */
  monthsAfterYearEnd: number;
  appliesTo: ("SECTIONAL_TITLE" | "HOA")[];
};

export const COMPLIANCE_TEMPLATES: ComplianceTemplate[] = [
  {
    code: "BUDGET_DRAFT",
    title: "Draft budget (estimate of income and expenditure)",
    description: "Trustees prepare the estimate for the new year, including a reasonable provision for contingencies, for the AGM.",
    legalRef: "Rules r34(2)",
    monthsAfterYearEnd: 1,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "FIN_STATEMENTS",
    title: "Annual financial statements prepared and audited",
    description: "Statements prepared in accordance with GAAP and audited (or reviewed by an accounting officer if fewer than 10 sections).",
    legalRef: "Rules r37-r38",
    monthsAfterYearEnd: 3,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "AGM_NOTICE",
    title: "AGM notice sent to all owners (14 days)",
    description: "Written notice with agenda, budget, financial statements and proxy form, at least 14 days before the AGM.",
    legalRef: "Rules r52",
    monthsAfterYearEnd: 3,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "AGM_HELD",
    title: "Annual general meeting held",
    description: "Within 4 months of financial year-end: approve budget, appoint auditor, elect trustees, consider insurance.",
    legalRef: "Rules r49, r54",
    monthsAfterYearEnd: 4,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "AUDITOR_APPOINTED",
    title: "Auditor appointed at AGM",
    description: "Appoint an auditor for the year (accounting officer allowed for schemes under 10 sections).",
    legalRef: "Rules r38",
    monthsAfterYearEnd: 4,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "MINUTES_CIRCULATED",
    title: "AGM minutes circulated and filed in minute book",
    description: "Minutes recorded, signed by the chairperson and kept in the minute book.",
    legalRef: "Rules r32",
    monthsAfterYearEnd: 5,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "INSURANCE_REVIEW",
    title: "Insurance renewal and replacement value review",
    description: "Buildings insured at full replacement value, public liability at least N$200,000, fidelity cover as set by members.",
    legalRef: "Rules r27",
    monthsAfterYearEnd: 6,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "TRUST_RECON_REVIEW",
    title: "Mid-year bank and trust reconciliation review",
    description: "Trustees review reconciled bank, reserve and debtor balances; managing agent confirms trust records are balanced monthly.",
    legalRef: "Rules r35-r36; Property Practitioners Act 11 of 2024 s59",
    monthsAfterYearEnd: 6,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "MAINT_PLAN_REVIEW",
    title: "Maintenance plan and reserve fund review",
    description: "Review common-property maintenance needs and reserve fund adequacy (good practice; no statutory minimum in Namibia).",
    legalRef: "Act s39(1); good practice",
    monthsAfterYearEnd: 9,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
  {
    code: "MANAGING_AGENT_RENEWAL",
    title: "Managing agent appointment renewal window",
    description: "Agent appointment renews automatically unless 3 months' notice is given.",
    legalRef: "Rules r44-r47",
    monthsAfterYearEnd: 9,
    appliesTo: ["SECTIONAL_TITLE"],
  },
  {
    code: "YEAR_END",
    title: "Financial year-end close",
    description: "Close the books, reconcile all bank accounts, and prepare the audit pack.",
    legalRef: "Rules r37",
    monthsAfterYearEnd: 12,
    appliesTo: ["SECTIONAL_TITLE", "HOA"],
  },
];

function lastDayOfMonth(year: number, month1: number) {
  return new Date(Date.UTC(year, month1, 0, 12));
}

function addMonthsEnd(d: Date, months: number) {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1 + months; // 1-based
  const yy = y + Math.floor((m - 1) / 12);
  const mm = ((m - 1) % 12 + 12) % 12 + 1;
  return lastDayOfMonth(yy, mm);
}

/** Most recent financial year-end on or before `from`. */
export function lastYearEnd(from: Date, yearEndMonth: number) {
  let y = from.getUTCFullYear();
  let ye = lastDayOfMonth(y, yearEndMonth);
  if (ye > from) {
    y -= 1;
    ye = lastDayOfMonth(y, yearEndMonth);
  }
  return ye;
}

/**
 * Create the compliance calendar for the 12 months from the most recent year-end (idempotent).
 * Items already past their due date are marked OVERDUE.
 */
export async function generateComplianceCalendar(propertyId: string, from: Date = new Date()) {
  const property = await db.property.findUniqueOrThrow({ where: { id: propertyId } });
  if (property.kind !== "SECTIONAL_TITLE" && property.kind !== "HOA") return 0;
  const ye = lastYearEnd(from, property.financialYearEndMonth);
  let created = 0;
  for (const t of COMPLIANCE_TEMPLATES) {
    if (!t.appliesTo.includes(property.kind)) continue;
    const dueDate = addMonthsEnd(ye, t.monthsAfterYearEnd);
    const exists = await db.complianceItem.findUnique({
      where: { propertyId_code_dueDate: { propertyId, code: t.code, dueDate } },
    });
    if (exists) continue;
    await db.complianceItem.create({
      data: {
        propertyId,
        code: t.code,
        title: t.title,
        description: t.description,
        legalRef: t.legalRef,
        dueDate,
        status: dueDate < from ? "OVERDUE" : "UPCOMING",
      },
    });
    created++;
  }
  return created;
}

/** Mark items whose due date has passed as OVERDUE. */
export async function refreshOverdue(propertyId?: string) {
  await db.complianceItem.updateMany({
    where: { status: "UPCOMING", dueDate: { lt: new Date() }, ...(propertyId ? { propertyId } : {}) },
    data: { status: "OVERDUE" },
  });
}
