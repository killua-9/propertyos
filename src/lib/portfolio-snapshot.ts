// Read-only, org-wide snapshot of the portfolio. Used by the staff dashboard and the AI copilot.
// Every query is scoped by orgId.
import type { PropertyKind } from "@prisma/client";
import { db } from "./db";
import { debtorAgeAnalysis, trialBalance } from "./ledger";

export type SnapshotUnit = {
  id: string;
  label: string;
  paymentReference: string;
  occupant: string | null; // current owner (schemes) or tenant (rentals)
  occupantRole: "OWNER" | "TENANT" | null;
  balanceCents: number;
  current: number;
  d30: number;
  d60: number;
  d90: number;
  d120plus: number;
};

export type SnapshotProperty = {
  id: string;
  name: string;
  code: string;
  kind: PropertyKind;
  town: string;
  bankName: string | null;
  bankAccount: string | null;
  bankCents: number;
  reserveCents: number;
  units: SnapshotUnit[];
};

export type PortfolioSnapshot = Awaited<ReturnType<typeof portfolioSnapshot>>;

const RENTAL: PropertyKind[] = ["RENTAL_RESIDENTIAL", "RENTAL_COMMERCIAL"];

export async function portfolioSnapshot(orgId: string, now = new Date()) {
  const in60 = new Date(now.getTime() + 60 * 86_400_000);
  const props = await db.property.findMany({ where: { orgId }, orderBy: { name: "asc" } });
  const propertyIds = props.map((p) => p.id);

  const [ownerships, leases, pendingInvoices, approvedUnpaid, compliance, workOrders, unmatched, expiringLeases] = await Promise.all([
    db.ownership.findMany({ where: { endDate: null, unit: { propertyId: { in: propertyIds } } }, select: { unitId: true, party: { select: { name: true } } } }),
    db.lease.findMany({ where: { status: { in: ["ACTIVE", "NOTICE"] }, unit: { propertyId: { in: propertyIds } } }, select: { unitId: true, tenant: { select: { name: true } } } }),
    db.supplierInvoice.findMany({
      where: { propertyId: { in: propertyIds }, status: "PENDING_APPROVAL" },
      include: { supplier: { select: { name: true } }, approvals: { select: { decision: true } } },
      orderBy: { invoiceDate: "asc" },
    }),
    db.supplierInvoice.findMany({
      where: { propertyId: { in: propertyIds }, status: "APPROVED" },
      include: { supplier: { select: { name: true } } },
      orderBy: { dueDate: "asc" },
    }),
    db.complianceItem.findMany({
      where: { propertyId: { in: propertyIds }, status: { in: ["UPCOMING", "OVERDUE"] }, dueDate: { lte: in60 } },
      orderBy: { dueDate: "asc" },
    }),
    db.workOrder.findMany({
      where: { propertyId: { in: propertyIds }, status: { notIn: ["DONE", "CANCELLED"] } },
      include: { unit: { select: { label: true } } },
      orderBy: { createdAt: "desc" },
    }),
    db.bankTransaction.groupBy({ by: ["propertyId"], _count: { _all: true }, where: { propertyId: { in: propertyIds }, status: { in: ["UNMATCHED", "SUGGESTED"] } } }),
    db.lease.findMany({
      where: { status: { in: ["ACTIVE", "NOTICE"] }, endDate: { gte: now, lte: in60 }, unit: { propertyId: { in: propertyIds } } },
      include: { unit: { select: { label: true, propertyId: true } }, tenant: { select: { name: true } } },
      orderBy: { endDate: "asc" },
    }),
  ]);
  const ownerByUnit = new Map(ownerships.map((o) => [o.unitId, o.party.name]));
  const tenantByUnit = new Map(leases.map((l) => [l.unitId, l.tenant.name]));

  const properties: SnapshotProperty[] = await Promise.all(
    props.map(async (p) => {
      const [tb, ages] = await Promise.all([trialBalance(p.id, now), debtorAgeAnalysis(p.id, now)]);
      const sum = (s: string) => tb.filter((a) => a.subtype === s).reduce((t, a) => t + a.balanceCents, 0);
      const rental = RENTAL.includes(p.kind);
      return {
        id: p.id,
        name: p.name,
        code: p.code,
        kind: p.kind,
        town: p.town,
        bankName: p.bankName,
        bankAccount: p.bankAccount,
        bankCents: sum("BANK"),
        reserveCents: sum("RESERVE_BANK"),
        units: ages.map((a) => {
          const occupant = rental ? (tenantByUnit.get(a.unit.id) ?? null) : (ownerByUnit.get(a.unit.id) ?? null);
          return {
            id: a.unit.id,
            label: a.unit.label,
            paymentReference: a.unit.paymentReference,
            occupant,
            occupantRole: occupant ? (rental ? "TENANT" : "OWNER") : null,
            balanceCents: a.total,
            current: a.current,
            d30: a.d30,
            d60: a.d60,
            d90: a.d90,
            d120plus: a.d120plus,
          } satisfies SnapshotUnit;
        }),
      };
    }),
  );

  const propName = new Map(props.map((p) => [p.id, p.name]));
  return {
    asOf: now,
    properties,
    pendingInvoices: pendingInvoices.map((i) => ({
      id: i.id,
      propertyId: i.propertyId,
      propertyName: propName.get(i.propertyId)!,
      number: i.number,
      supplier: i.supplier.name,
      description: i.description,
      amountCents: i.amountCents,
      dueDate: i.dueDate,
      approvals: i.approvals.filter((a) => a.decision === "APPROVE").length,
      approvalsRequired: i.approvalsRequired,
    })),
    approvedUnpaid: approvedUnpaid.map((i) => ({
      id: i.id,
      propertyId: i.propertyId,
      propertyName: propName.get(i.propertyId)!,
      number: i.number,
      supplier: i.supplier.name,
      amountCents: i.amountCents,
      dueDate: i.dueDate,
    })),
    compliance: compliance.map((c) => ({
      id: c.id,
      propertyId: c.propertyId,
      propertyName: propName.get(c.propertyId)!,
      title: c.title,
      legalRef: c.legalRef,
      dueDate: c.dueDate,
      overdue: c.status === "OVERDUE" || c.dueDate < now,
    })),
    workOrders: workOrders.map((w) => ({
      id: w.id,
      propertyId: w.propertyId,
      propertyName: propName.get(w.propertyId)!,
      title: w.title,
      unit: w.unit?.label ?? null,
      priority: w.priority,
      status: w.status,
      createdAt: w.createdAt,
    })),
    unmatchedBankLines: unmatched.map((u) => ({ propertyId: u.propertyId, propertyName: propName.get(u.propertyId)!, count: u._count._all })),
    expiringLeases: expiringLeases.map((l) => ({
      id: l.id,
      propertyId: l.unit.propertyId,
      propertyName: propName.get(l.unit.propertyId)!,
      unit: l.unit.label,
      tenant: l.tenant.name,
      endDate: l.endDate!,
      rentCents: l.rentCents,
    })),
  };
}

export type AttentionItem = { key: string; tone: "red" | "amber" | "blue"; title: string; detail: string; href: string };

/** The dashboard's "needs attention" list, most serious first. Pure over the snapshot. */
export function attentionItems(snap: Pick<PortfolioSnapshot, "asOf" | "pendingInvoices" | "approvedUnpaid" | "compliance" | "workOrders" | "unmatchedBankLines" | "expiringLeases">): AttentionItem[] {
  const items: AttentionItem[] = [];
  const base = (id: string) => `/app/properties/${id}`;
  const group = <T extends { propertyId: string; propertyName: string }>(rows: T[]) => {
    const m = new Map<string, { name: string; rows: T[] }>();
    for (const r of rows) {
      const g = m.get(r.propertyId) ?? { name: r.propertyName, rows: [] };
      g.rows.push(r);
      m.set(r.propertyId, g);
    }
    return [...m.entries()];
  };
  const day = (d: Date) => d.toLocaleDateString("en-NA", { day: "numeric", month: "short", timeZone: "Africa/Windhoek" });

  for (const [id, g] of group(snap.compliance.filter((c) => c.overdue)))
    items.push({ key: `comp-${id}`, tone: "red", title: `${g.rows.length} overdue compliance ${g.rows.length === 1 ? "item" : "items"}`, detail: `${g.name}: ${g.rows.map((r) => r.title).slice(0, 2).join("; ")}`, href: `${base(id)}/compliance` });
  for (const [id, g] of group(snap.workOrders.filter((w) => w.priority === "URGENT")))
    items.push({ key: `wo-${id}`, tone: "red", title: `${g.rows.length} urgent work ${g.rows.length === 1 ? "order" : "orders"}`, detail: `${g.name}: ${g.rows.map((r) => r.title).slice(0, 2).join("; ")}`, href: `${base(id)}/maintenance` });
  for (const u of snap.unmatchedBankLines)
    items.push({ key: `bank-${u.propertyId}`, tone: "amber", title: `${u.count} unallocated bank ${u.count === 1 ? "line" : "lines"}`, detail: `${u.propertyName}: match them so owners' statements are up to date`, href: `${base(u.propertyId)}/bank` });
  for (const [id, g] of group(snap.approvedUnpaid))
    items.push({ key: `pay-${id}`, tone: "amber", title: `${g.rows.length} approved ${g.rows.length === 1 ? "invoice" : "invoices"} to pay`, detail: `${g.name}: ${g.rows.map((r) => `${r.supplier}${r.dueDate ? ` (due ${day(r.dueDate)})` : ""}`).slice(0, 2).join("; ")}`, href: `${base(id)}/invoices` });
  for (const [id, g] of group(snap.pendingInvoices))
    items.push({ key: `inv-${id}`, tone: "blue", title: `${g.rows.length} ${g.rows.length === 1 ? "invoice" : "invoices"} awaiting trustee approval`, detail: `${g.name}: ${g.rows.map((r) => `${r.supplier} ${r.approvals}/${r.approvalsRequired}`).slice(0, 2).join("; ")}`, href: `${base(id)}/invoices` });
  for (const [id, g] of group(snap.expiringLeases))
    items.push({ key: `lease-${id}`, tone: "blue", title: `${g.rows.length} ${g.rows.length === 1 ? "lease expires" : "leases expire"} within 60 days`, detail: `${g.name}: ${g.rows.map((r) => `${r.unit} (${day(r.endDate)})`).slice(0, 3).join(", ")}`, href: `${base(id)}/leases` });
  return items;
}
