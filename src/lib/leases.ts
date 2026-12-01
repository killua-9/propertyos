// Leases for rental properties: deposits, expiry warnings, inspections, refunds on exit.
// Pure helpers first (unit tested), then the ledger-posting functions.
import type { AccountSubtype, Prisma, PrismaClient } from "@prisma/client";
import { db } from "./db";
import { accountBySubtype, postEntry, type LineInput } from "./ledger";
import { escalatedRent } from "./billing";

type Tx = Prisma.TransactionClient | PrismaClient;

export class LeaseError extends Error {}

/** Marker added to a lease's notes once it has been renewed into a new lease. */
export const RENEWED_MARK = "[Renewed]";

// ---------- Deposits ----------

/**
 * Deposit cap used for a warning only. Our research suggests the Rents Ordinance 1977 limits a
 * residential deposit to 50% of one month's rent. This is NOT verified: confirm with a lawyer.
 * We never block a lease on it.
 */
export const DEPOSIT_CAP_BP = 5000;

export function depositCapCheck(rentCents: number, depositCents: number) {
  const capCents = Math.round((rentCents * DEPOSIT_CAP_BP) / 10_000);
  return { capCents, exceeds: depositCents > capCents, overByCents: Math.max(0, depositCents - capCents) };
}

// ---------- Expiry ----------

const DAY = 86_400_000;

export type ExpiryLevel = "EXPIRED" | "30" | "60" | "90" | null;

/** Expiry warning band for a lease end date (90 / 60 / 30 days, or already expired). */
export function expiryWarning(endDate: Date | null | undefined, now: Date = new Date()): { daysLeft: number | null; level: ExpiryLevel } {
  if (!endDate) return { daysLeft: null, level: null };
  const daysLeft = Math.ceil((endDate.getTime() - now.getTime()) / DAY);
  if (daysLeft < 0) return { daysLeft, level: "EXPIRED" };
  if (daysLeft <= 30) return { daysLeft, level: "30" };
  if (daysLeft <= 60) return { daysLeft, level: "60" };
  if (daysLeft <= 90) return { daysLeft, level: "90" };
  return { daysLeft, level: null };
}

/** Rent payable today, including annual escalations since the start date. */
export function currentRent(lease: { rentCents: number; escalationBp: number; startDate: Date }, now: Date = new Date()) {
  if (now < lease.startDate) return lease.rentCents;
  return escalatedRent(lease.rentCents, lease.escalationBp, lease.startDate, now);
}

/** Next escalation date (next anniversary of the start date after `now`). */
export function nextEscalationDate(startDate: Date, now: Date = new Date()) {
  const d = new Date(startDate);
  while (d <= now) d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d;
}

// ---------- Deposit refund on exit ----------

export type PlannedLine = { account: AccountSubtype; amountCents: number; memo?: string; tagTenant?: boolean };

export type RefundPlan = {
  heldCents: number;
  damagesCents: number;
  arrearsDeductionCents: number;
  deductionsCents: number;
  refundCents: number;
  /** Step 1: charge damages/cleaning to the tenant's account (Dr DEBTORS, Cr RECOVERY_INCOME). */
  chargeLines: PlannedLine[];
  /** Step 2: release the deposit (Dr DEPOSITS_HELD; Cr DEBTORS for deductions; Cr BANK for the refund). */
  settlementLines: PlannedLine[];
};

/**
 * Plan the double entry for refunding a deposit at the end of a lease.
 *
 *  1. Damages (cleaning, repairs) are first billed to the tenant so they appear on the statement:
 *       Dr DEBTORS (tenant)            damages
 *       Cr RECOVERY_INCOME             damages
 *  2. The deposit is released from trust:
 *       Dr DEPOSITS_HELD (tenant)      deposit held
 *       Cr DEBTORS (tenant)            damages + arrears deducted
 *       Cr BANK                        refund paid out
 *
 * Arrears may only be deducted up to what the tenant actually owes (before damages).
 * Total deductions cannot exceed the deposit held: bill anything above it separately.
 */
export function planDepositRefund(args: {
  heldCents: number;
  balanceOwingCents: number;
  damages: { description: string; amountCents: number }[];
  arrearsDeductionCents: number;
}): RefundPlan {
  const { heldCents, balanceOwingCents, damages, arrearsDeductionCents } = args;
  if (!Number.isInteger(heldCents) || heldCents <= 0) throw new LeaseError("There is no deposit held for this lease");
  if (!Number.isInteger(arrearsDeductionCents) || arrearsDeductionCents < 0) throw new LeaseError("Arrears deduction must be zero or more");
  for (const d of damages) {
    if (!Number.isInteger(d.amountCents) || d.amountCents <= 0) throw new LeaseError("Each deduction must be a positive amount");
    if (!d.description.trim()) throw new LeaseError("Each deduction needs a description");
  }
  if (arrearsDeductionCents > Math.max(0, balanceOwingCents)) {
    throw new LeaseError("You cannot deduct more arrears than the tenant owes");
  }
  const damagesCents = damages.reduce((s, d) => s + d.amountCents, 0);
  const deductionsCents = damagesCents + arrearsDeductionCents;
  if (deductionsCents > heldCents) throw new LeaseError("Deductions are more than the deposit held. Bill the difference to the tenant separately.");
  const refundCents = heldCents - deductionsCents;

  const chargeLines: PlannedLine[] = damages.length
    ? [
        { account: "DEBTORS", amountCents: damagesCents, memo: "Deductions from deposit: " + damages.map((d) => d.description).join(", "), tagTenant: true },
        ...damages.map((d) => ({ account: "RECOVERY_INCOME" as const, amountCents: -d.amountCents, memo: d.description })),
      ]
    : [];

  const settlementLines: PlannedLine[] = [{ account: "DEPOSITS_HELD", amountCents: heldCents, memo: "Deposit released", tagTenant: true }];
  if (deductionsCents > 0) settlementLines.push({ account: "DEBTORS", amountCents: -deductionsCents, memo: "Deposit applied to amounts owing", tagTenant: true });
  if (refundCents > 0) settlementLines.push({ account: "BANK", amountCents: -refundCents, memo: "Deposit refund paid to tenant" });

  return { heldCents, damagesCents, arrearsDeductionCents, deductionsCents, refundCents, chargeLines, settlementLines };
}

// ---------- Inspections ----------

export type InspectionItem = { room: string; item: string; condition: string; notes: string };

/** Parse rows typed as "Room | Item | Condition | Notes", one per line. */
export function parseInspectionRows(text: string): InspectionItem[] {
  const rows: InspectionItem[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [room = "", item = "", condition = "", ...rest] = line.split("|").map((s) => s.trim());
    if (!room || !item || !condition) throw new LeaseError(`Each row needs a room, item and condition: "${line}"`);
    rows.push({ room, item, condition, notes: rest.join(" | ") });
  }
  if (rows.length === 0) throw new LeaseError("Add at least one room / item row");
  return rows;
}

export function formatInspectionRows(items: InspectionItem[]) {
  return items.map((i) => [i.room, i.item, i.condition, i.notes].filter((x, k) => k < 3 || x).join(" | ")).join("\n");
}

export function toInspectionItems(json: unknown): InspectionItem[] {
  if (!Array.isArray(json)) return [];
  return json
    .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
    .map((r) => ({ room: String(r.room ?? ""), item: String(r.item ?? ""), condition: String(r.condition ?? ""), notes: String(r.notes ?? "") }));
}

const CONDITION_RANK: Record<string, number> = { new: 5, excellent: 5, good: 4, fair: 3, poor: 2, damaged: 1, broken: 1, missing: 0 };

export function conditionRank(c: string): number | null {
  const r = CONDITION_RANK[c.trim().toLowerCase()];
  return r === undefined ? null : r;
}

export type ComparisonRow = {
  room: string;
  item: string;
  ingoing: InspectionItem | null;
  outgoing: InspectionItem | null;
  /** "WORSE", "SAME", "BETTER", "CHANGED" (unrecognised words differ), "MISSING" (not in outgoing), "NEW" */
  change: "WORSE" | "SAME" | "BETTER" | "CHANGED" | "MISSING" | "NEW";
};

/** Line up ingoing and outgoing inspections by room + item and flag deterioration. */
export function compareInspections(ingoing: InspectionItem[], outgoing: InspectionItem[]): ComparisonRow[] {
  const key = (i: InspectionItem) => `${i.room.trim().toLowerCase()}|${i.item.trim().toLowerCase()}`;
  const out = new Map(outgoing.map((i) => [key(i), i]));
  const rows: ComparisonRow[] = [];
  for (const a of ingoing) {
    const b = out.get(key(a)) ?? null;
    out.delete(key(a));
    let change: ComparisonRow["change"] = "MISSING";
    if (b) {
      const ra = conditionRank(a.condition);
      const rb = conditionRank(b.condition);
      if (ra !== null && rb !== null) change = rb < ra ? "WORSE" : rb > ra ? "BETTER" : "SAME";
      else change = a.condition.trim().toLowerCase() === b.condition.trim().toLowerCase() ? "SAME" : "CHANGED";
    }
    rows.push({ room: a.room, item: a.item, ingoing: a, outgoing: b, change });
  }
  for (const b of out.values()) rows.push({ room: b.room, item: b.item, ingoing: null, outgoing: b, change: "NEW" });
  return rows;
}

// ---------- Ledger operations ----------

/** Deposit currently held in trust for a lease (positive = held). */
export async function depositHeld(leaseId: string, tx: Tx = db) {
  const r = await tx.journalLine.aggregate({ _sum: { amountCents: true }, where: { leaseId, account: { subtype: "DEPOSITS_HELD" } } });
  return -(r._sum.amountCents ?? 0);
}

/** What a tenant owes on a unit (their own debtor lines only). */
export async function tenantBalance(unitId: string, partyId: string, tx: Tx = db) {
  const r = await tx.journalLine.aggregate({ _sum: { amountCents: true }, where: { unitId, partyId, account: { subtype: "DEBTORS" } } });
  return r._sum.amountCents ?? 0;
}

async function loadLease(leaseId: string, tx: Tx) {
  return tx.lease.findUniqueOrThrow({ where: { id: leaseId }, include: { unit: { include: { property: true } } } });
}

/** Receipt a deposit into the bank, held in trust: Dr BANK, Cr DEPOSITS_HELD (tenant, lease). */
export async function receiptDeposit(args: { leaseId: string; amountCents: number; date: Date; reference?: string; userId?: string }, tx: Tx = db) {
  if (!Number.isInteger(args.amountCents) || args.amountCents <= 0) throw new LeaseError("Deposit amount must be positive");
  const lease = await loadLease(args.leaseId, tx);
  const propertyId = lease.unit.propertyId;
  const bank = await accountBySubtype(propertyId, "BANK", tx);
  const held = await accountBySubtype(propertyId, "DEPOSITS_HELD", tx);
  return postEntry(
    {
      propertyId,
      date: args.date,
      description: `Deposit received ${lease.unit.label}`,
      source: "DEPOSIT",
      reference: args.reference || lease.unit.paymentReference,
      createdById: args.userId,
      lines: [
        { accountId: bank.id, amountCents: args.amountCents, memo: "Deposit received" },
        { accountId: held.id, amountCents: -args.amountCents, partyId: lease.tenantPartyId, leaseId: lease.id, unitId: lease.unitId, memo: "Deposit held in trust" },
      ],
    },
    tx,
  );
}

/** Move a deposit from one lease to its renewal (same tenant), so it stays tied to the live lease. */
export async function transferDeposit(fromLeaseId: string, toLeaseId: string, userId?: string, tx: Tx = db) {
  const from = await loadLease(fromLeaseId, tx);
  const to = await loadLease(toLeaseId, tx);
  if (from.unit.propertyId !== to.unit.propertyId) throw new LeaseError("Leases are on different properties");
  const held = await depositHeld(from.id, tx);
  if (held <= 0) return null;
  const acc = await accountBySubtype(from.unit.propertyId, "DEPOSITS_HELD", tx);
  return postEntry(
    {
      propertyId: from.unit.propertyId,
      date: new Date(),
      description: `Deposit carried over to renewed lease ${to.unit.label}`,
      source: "DEPOSIT",
      reference: to.unit.paymentReference,
      createdById: userId,
      lines: [
        { accountId: acc.id, amountCents: held, partyId: from.tenantPartyId, leaseId: from.id, unitId: from.unitId },
        { accountId: acc.id, amountCents: -held, partyId: to.tenantPartyId, leaseId: to.id, unitId: to.unitId },
      ],
    },
    tx,
  );
}

/** Refund a deposit on exit, posting the two entries described in planDepositRefund. */
export async function refundDeposit(
  args: { leaseId: string; damages: { description: string; amountCents: number }[]; arrearsDeductionCents: number; date: Date; userId?: string },
  tx: Tx = db,
) {
  const lease = await loadLease(args.leaseId, tx);
  if (lease.status !== "NOTICE" && lease.status !== "ENDED") throw new LeaseError("Give notice or end the lease before refunding the deposit");
  const propertyId = lease.unit.propertyId;
  const plan = planDepositRefund({
    heldCents: await depositHeld(lease.id, tx),
    balanceOwingCents: await tenantBalance(lease.unitId, lease.tenantPartyId, tx),
    damages: args.damages,
    arrearsDeductionCents: args.arrearsDeductionCents,
  });
  const accounts = new Map<AccountSubtype, string>();
  const toLines = async (lines: PlannedLine[]): Promise<LineInput[]> => {
    const out: LineInput[] = [];
    for (const l of lines) {
      if (!accounts.has(l.account)) accounts.set(l.account, (await accountBySubtype(propertyId, l.account, tx)).id);
      out.push({
        accountId: accounts.get(l.account)!,
        amountCents: l.amountCents,
        memo: l.memo,
        ...(l.tagTenant ? { unitId: lease.unitId, partyId: lease.tenantPartyId, leaseId: lease.id } : {}),
      });
    }
    return out;
  };
  const charge = plan.chargeLines.length
    ? await postEntry(
        {
          propertyId,
          date: args.date,
          description: `Deductions on exit ${lease.unit.label}`,
          source: "DEPOSIT",
          reference: lease.unit.paymentReference,
          createdById: args.userId,
          lines: await toLines(plan.chargeLines),
        },
        tx,
      )
    : null;
  const settlement = await postEntry(
    {
      propertyId,
      date: args.date,
      description: `Deposit refund ${lease.unit.label}`,
      source: "DEPOSIT",
      reference: lease.unit.paymentReference,
      createdById: args.userId,
      lines: await toLines(plan.settlementLines),
    },
    tx,
  );
  return { plan, charge, settlement };
}
