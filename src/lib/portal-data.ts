import "server-only";
import { notFound } from "next/navigation";
import { db } from "./db";
import { requirePortalUser, type Viewer } from "./auth";
import { debtorAgeAnalysis, trialBalance } from "./ledger";
import { LIVE_LEASE_STATUSES, isTrusteeOf, portalUnitsFrom, sumAgeBuckets, type PortalUnit } from "./portal-access";

const unitSelect = {
  id: true,
  label: true,
  paymentReference: true,
  property: { select: { id: true, name: true, code: true, kind: true, orgId: true, bankName: true, bankAccount: true } },
} as const;

/** Units the viewer owns (current ownership) or rents (live lease). */
export async function loadPortalUnits(v: Viewer): Promise<PortalUnit[]> {
  if (v.partyIds.length === 0) return [];
  const [ownerships, leases] = await Promise.all([
    db.ownership.findMany({ where: { partyId: { in: v.partyIds }, endDate: null }, select: { partyId: true, endDate: true, unit: { select: unitSelect } } }),
    db.lease.findMany({
      where: { tenantPartyId: { in: v.partyIds }, status: { in: [...LIVE_LEASE_STATUSES] } },
      select: { tenantPartyId: true, status: true, unit: { select: unitSelect } },
    }),
  ]);
  return portalUnitsFrom(v.partyIds, ownerships, leases);
}

/** The viewer plus their units: the starting point of every portal page. */
export async function portalContext() {
  const viewer = await requirePortalUser();
  const units = await loadPortalUnits(viewer);
  return { viewer, units };
}

/**
 * Load a property for the trustee portal, only if the viewer is a current trustee of it.
 * Anything else is a 404 so we do not reveal which properties exist.
 */
export async function trusteeProperty(propertyId: string) {
  const viewer = await requirePortalUser();
  if (!isTrusteeOf(viewer.trusteePropertyIds, propertyId)) notFound();
  const property = await db.property.findUnique({ where: { id: propertyId } });
  if (!property) notFound();
  return { viewer, property };
}

/** Everything the trustee overview needs for one property (read-only). */
export async function trusteeSummary(propertyId: string, now = new Date()) {
  const [tb, ages, pendingInvoices, compliance, workOrders, transfers, penalties, unmatched] = await Promise.all([
    trialBalance(propertyId),
    debtorAgeAnalysis(propertyId, now),
    db.supplierInvoice.findMany({ where: { propertyId, status: "PENDING_APPROVAL" }, select: { id: true, amountCents: true } }),
    db.complianceItem.findMany({ where: { propertyId, status: { in: ["UPCOMING", "OVERDUE"] } }, orderBy: { dueDate: "asc" } }),
    db.workOrder.findMany({
      where: { propertyId, status: { notIn: ["DONE", "CANCELLED"] } },
      include: { unit: { select: { label: true } }, contractor: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    }),
    db.ownership.findMany({
      where: { unit: { propertyId }, endDate: null, transferStatus: { not: null } },
      include: { unit: { select: { label: true } }, party: { select: { name: true } } },
    }),
    db.penalty.findMany({ where: { propertyId, status: { not: "WITHDRAWN" } }, include: { unit: { select: { label: true } } }, orderBy: { issuedAt: "desc" }, take: 20 }),
    db.bankTransaction.count({ where: { propertyId, status: { in: ["UNMATCHED", "SUGGESTED"] } } }),
  ]);
  const sumSub = (s: string) => tb.filter((a) => a.subtype === s).reduce((t, a) => t + a.balanceCents, 0);
  return {
    bankCents: sumSub("BANK"),
    reserveCents: sumSub("RESERVE_BANK"),
    creditorsCents: -sumSub("CREDITORS"),
    ages,
    ageTotals: sumAgeBuckets(ages),
    pendingInvoices,
    compliance,
    workOrders,
    transfers,
    penalties,
    unmatched,
  };
}
