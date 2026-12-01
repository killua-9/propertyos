// Pure access-control and presentation helpers for the owner / tenant / trustee portal.
// No database access here so it can be unit tested; see portal-data.ts for the loaders.

export type PortalRole = "OWNER" | "TENANT";

/** A unit the viewer may see in the portal, because they own it or rent it. */
export type PortalUnit = {
  unitId: string;
  unitLabel: string;
  propertyId: string;
  propertyName: string;
  propertyCode: string;
  propertyKind: string;
  orgId: string;
  role: PortalRole;
  partyId: string;
  paymentReference: string;
  bankName: string | null;
  bankAccount: string | null;
};

/** Raw rows the loader gives us: current ownerships and live leases linked to the viewer's parties. */
export type OwnershipRow = { partyId: string; endDate: Date | null; unit: UnitRow };
export type LeaseRow = { tenantPartyId: string; status: string; unit: UnitRow };
type UnitRow = {
  id: string;
  label: string;
  paymentReference: string;
  property: { id: string; name: string; code: string; kind: string; orgId: string; bankName: string | null; bankAccount: string | null };
};

export const LIVE_LEASE_STATUSES = ["ACTIVE", "NOTICE"] as const;

/**
 * Build the list of units a viewer may see. Only current ownerships (endDate null) and
 * live leases (ACTIVE / NOTICE) count, and only for parties linked to this login.
 * A unit appears once per role (an owner who also rents it out sees it once as owner).
 */
export function portalUnitsFrom(partyIds: string[], ownerships: OwnershipRow[], leases: LeaseRow[]): PortalUnit[] {
  const mine = new Set(partyIds);
  const out: PortalUnit[] = [];
  const seen = new Set<string>();
  const push = (u: UnitRow, role: PortalRole, partyId: string) => {
    const key = `${u.id}:${role}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      unitId: u.id,
      unitLabel: u.label,
      propertyId: u.property.id,
      propertyName: u.property.name,
      propertyCode: u.property.code,
      propertyKind: u.property.kind,
      orgId: u.property.orgId,
      role,
      partyId,
      paymentReference: u.paymentReference,
      bankName: u.property.bankName,
      bankAccount: u.property.bankAccount,
    });
  };
  for (const o of ownerships) if (mine.has(o.partyId) && o.endDate === null) push(o.unit, "OWNER", o.partyId);
  for (const l of leases) if (mine.has(l.tenantPartyId) && (LIVE_LEASE_STATUSES as readonly string[]).includes(l.status)) push(l.unit, "TENANT", l.tenantPartyId);
  return out.sort((a, b) => a.propertyName.localeCompare(b.propertyName) || a.unitLabel.localeCompare(b.unitLabel, undefined, { numeric: true }));
}

/** Who the payment goes to, as shown in the payment instructions. */
export function payeeName(u: Pick<PortalUnit, "propertyKind" | "propertyName">) {
  return u.propertyKind === "SECTIONAL_TITLE" ? `Body Corporate ${u.propertyName}` : u.propertyName;
}

export function canSeeUnit(units: PortalUnit[], unitId: string | null | undefined): boolean {
  return !!unitId && units.some((u) => u.unitId === unitId);
}

/** Properties where the viewer owns or rents a unit. */
export function memberPropertyIds(units: PortalUnit[]): string[] {
  return [...new Set(units.map((u) => u.propertyId))];
}

/** Properties where the viewer owns a unit (owners see meetings; tenants do not vote). */
export function ownerPropertyIds(units: PortalUnit[]): string[] {
  return [...new Set(units.filter((u) => u.role === "OWNER").map((u) => u.propertyId))];
}

export function isTrusteeOf(trusteePropertyIds: string[], propertyId: string | null | undefined): boolean {
  return !!propertyId && trusteePropertyIds.includes(propertyId);
}

/**
 * Pick the unit to show on the statement page. Returns null when the requested unit
 * is not one the viewer may see (never fall back silently to someone else's unit).
 */
export function selectStatementUnit(units: PortalUnit[], requested?: string | null): PortalUnit | null {
  if (requested) return units.find((u) => u.unitId === requested) ?? null;
  return units[0] ?? null;
}

/** A work order is visible if the viewer reported it, or it is logged on one of their units. */
export function canSeeWorkOrder(wo: { reportedById: string | null; unitId: string | null }, partyIds: string[], units: PortalUnit[]): boolean {
  if (wo.reportedById && partyIds.includes(wo.reportedById)) return true;
  return canSeeUnit(units, wo.unitId);
}

/**
 * Notices shown on the portal home: messages addressed to one of the viewer's parties,
 * plus broadcasts (no party, sent to "all ...") for a property they belong to.
 * One-to-one messages with no party link are never shown, because they may be for someone else.
 */
export function isVisibleNotice(m: { partyId: string | null; propertyId: string | null; to: string }, partyIds: string[], propertyIds: string[]): boolean {
  if (m.partyId) return partyIds.includes(m.partyId);
  return !!m.propertyId && propertyIds.includes(m.propertyId) && /^all\b/i.test(m.to.trim());
}

// ---------- Maintenance requests ----------

export const REQUEST_CATEGORIES = ["GENERAL", "PLUMBING", "ELECTRICAL", "GARDEN", "SECURITY", "ROOF", "PAINT"] as const;
export const REQUEST_PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;

export type MaintenanceInput = { unitId: string; title: string; description: string | null; category: string; priority: string };

export function parseMaintenanceRequest(
  form: { unitId?: unknown; title?: unknown; description?: unknown; category?: unknown; priority?: unknown },
  units: PortalUnit[],
): { ok: true; value: MaintenanceInput } | { ok: false; error: string } {
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const unitId = s(form.unitId);
  const title = s(form.title);
  const description = s(form.description);
  const category = s(form.category).toUpperCase() || "GENERAL";
  const priority = s(form.priority).toUpperCase() || "NORMAL";
  if (!canSeeUnit(units, unitId)) return { ok: false, error: "Please choose one of your units." };
  if (title.length < 3) return { ok: false, error: "Please give the problem a short title." };
  if (title.length > 120) return { ok: false, error: "The title is too long (120 characters maximum)." };
  if (description.length > 4000) return { ok: false, error: "The description is too long." };
  if (!(REQUEST_CATEGORIES as readonly string[]).includes(category)) return { ok: false, error: "Unknown category." };
  if (!(REQUEST_PRIORITIES as readonly string[]).includes(priority)) return { ok: false, error: "Unknown priority." };
  return { ok: true, value: { unitId, title, description: description || null, category, priority } };
}

export const WORK_ORDER_STEPS = ["OPEN", "QUOTING", "APPROVED", "IN_PROGRESS", "DONE"] as const;
const STEP_LABEL: Record<string, string> = {
  OPEN: "Reported",
  QUOTING: "Getting quotes",
  APPROVED: "Approved",
  IN_PROGRESS: "Work in progress",
  DONE: "Done",
};

/** Progress steps for a request; cancelled requests show no progress. */
export function workOrderProgress(status: string): { key: string; label: string; state: "done" | "current" | "todo" }[] {
  const idx = (WORK_ORDER_STEPS as readonly string[]).indexOf(status);
  return WORK_ORDER_STEPS.map((k, i) => ({
    key: k,
    label: STEP_LABEL[k],
    state: idx < 0 ? "todo" : i < idx || (i === idx && k === "DONE") ? "done" : i === idx ? "current" : "todo",
  }));
}

// ---------- Trustee helpers ----------

export type ApprovalRow = { decision: string; userName: string; comment: string | null; createdAt: Date };

/** Summarise invoice approvals: how many more approvals are needed and whether this viewer has decided. */
export function approvalProgress(approvals: (ApprovalRow & { userId: string })[], required: number, viewerUserId: string) {
  const approved = approvals.filter((a) => a.decision === "APPROVE").length;
  const rejected = approvals.some((a) => a.decision === "REJECT");
  return {
    approved,
    required,
    remaining: Math.max(0, required - approved),
    rejected,
    viewerDecided: approvals.some((a) => a.userId === viewerUserId),
  };
}

/** Is a compliance item overdue as of `now` (explicit OVERDUE, or UPCOMING past its due date)? */
export function isComplianceOverdue(item: { status: string; dueDate: Date }, now: Date): boolean {
  if (item.status === "OVERDUE") return true;
  return item.status === "UPCOMING" && item.dueDate.getTime() < now.getTime();
}

/** Days until a date (negative when past), whole days. */
export function daysUntil(date: Date, now: Date): number {
  return Math.floor((date.getTime() - now.getTime()) / 86_400_000);
}

type Buckets = { current: number; d30: number; d60: number; d90: number; d120plus: number; total: number };

/**
 * Totals for an age analysis. `owing` only counts units that owe money (credits are excluded
 * so prepayments do not hide arrears); `net` is the debtors control balance.
 */
export function sumAgeBuckets(rows: Buckets[]) {
  const t = { current: 0, d30: 0, d60: 0, d90: 0, d120plus: 0, owing: 0, net: 0, unitsInArrears: 0 };
  for (const r of rows) {
    t.net += r.total;
    if (r.total <= 0) continue;
    t.current += Math.max(0, r.current);
    t.d30 += r.d30;
    t.d60 += r.d60;
    t.d90 += r.d90;
    t.d120plus += r.d120plus;
    t.owing += r.total;
    if (r.d30 + r.d60 + r.d90 + r.d120plus > 0) t.unitsInArrears++;
  }
  return t;
}

/** Amount older than `days` (30, 60, 90 or 120) in an age analysis row. */
export function overdueOlderThan(r: Buckets, days: number): number {
  if (days >= 120) return r.d120plus;
  if (days >= 90) return r.d90 + r.d120plus;
  if (days >= 60) return r.d60 + r.d90 + r.d120plus;
  if (days >= 30) return r.d30 + r.d60 + r.d90 + r.d120plus;
  return Math.max(0, r.total);
}
