// People directory helpers: roles, trustee board checks, supplier vetting, portal invites.
import { randomInt } from "node:crypto";

export const ROLES = ["OWNER", "TENANT", "TRUSTEE", "LANDLORD", "SUPPLIER", "APPLICANT"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Record<Role, string> = {
  OWNER: "Owner",
  TENANT: "Tenant",
  TRUSTEE: "Trustee",
  LANDLORD: "Landlord",
  SUPPLIER: "Supplier",
  APPLICANT: "Applicant",
};

export type RoleCounts = {
  ownerships: number;
  leases: number;
  trusteeships: number;
  landlordOf: number;
  applications: number;
  isSupplier: boolean;
};

export function rolesOf(c: RoleCounts): Role[] {
  const r: Role[] = [];
  if (c.ownerships > 0) r.push("OWNER");
  if (c.leases > 0) r.push("TENANT");
  if (c.trusteeships > 0) r.push("TRUSTEE");
  if (c.landlordOf > 0) r.push("LANDLORD");
  if (c.isSupplier) r.push("SUPPLIER");
  if (c.applications > 0) r.push("APPLICANT");
  return r;
}

/**
 * Checks on a scheme's trustee board. Based on our reading of the Sectional Titles Rules
 * (r19 / r20 style): at least two trustees, and a majority must be owners (or their spouses /
 * nominees). These are warnings to confirm with a lawyer, not hard rules.
 */
export function trusteeWarnings(trustees: { isOwner: boolean }[]): string[] {
  const w: string[] = [];
  if (trustees.length < 2) w.push(`Only ${trustees.length} trustee${trustees.length === 1 ? "" : "s"}. The Rules appear to require at least two (confirm with lawyer).`);
  const owners = trustees.filter((t) => t.isOwner).length;
  if (trustees.length > 0 && owners * 2 <= trustees.length) {
    w.push(`Owners are not the majority of trustees (${owners} of ${trustees.length}). The Rules appear to require an owner majority (confirm with lawyer).`);
  }
  return w;
}

export const TRUSTEE_ROLES = ["CHAIRPERSON", "TRUSTEE", "TREASURER", "SECRETARY"] as const;

// ---------- Supplier vetting ----------

/** Supplier vetting checklist (stored as audit-log snapshots until the schema has a field for it). */
export const VETTING_ITEMS = [
  { key: "goodStanding", label: "Certificate of good standing (Receiver of Revenue)" },
  { key: "socialSecurity", label: "Social Security Commission registration" },
  { key: "vatCertificate", label: "VAT registration certificate (if registered)" },
  { key: "bankConfirmation", label: "Bank confirmation letter (account verified)" },
  { key: "insurance", label: "Public liability insurance" },
  { key: "references", label: "References checked" },
] as const;

export type Vetting = { checks: Record<string, boolean>; rating: number | null; notes: string; vettedAt: string | null; vettedBy: string | null };

export function parseVetting(data: unknown): Vetting {
  const d = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const checks = (typeof d.checks === "object" && d.checks !== null ? d.checks : {}) as Record<string, unknown>;
  return {
    checks: Object.fromEntries(VETTING_ITEMS.map((i) => [i.key, checks[i.key] === true])),
    rating: typeof d.rating === "number" ? d.rating : null,
    notes: typeof d.notes === "string" ? d.notes : "",
    vettedAt: typeof d.vettedAt === "string" ? d.vettedAt : null,
    vettedBy: typeof d.vettedBy === "string" ? d.vettedBy : null,
  };
}

export function vettingScore(v: Vetting) {
  const done = VETTING_ITEMS.filter((i) => v.checks[i.key]).length;
  return { done, total: VETTING_ITEMS.length, complete: done === VETTING_ITEMS.length };
}

// ---------- Portal invites ----------

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Readable random temporary password (no 0/O/1/l). */
export function tempPassword(length = 12) {
  let s = "";
  for (let i = 0; i < length; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}
