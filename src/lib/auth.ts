import "server-only";
import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "./db";

const COOKIE = "pos_session";
const MAX_AGE = 60 * 60 * 12; // 12 hours

function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 32) throw new Error("SESSION_SECRET must be set (32+ chars)");
  return new TextEncoder().encode(s);
}

export async function hashPassword(pw: string) {
  return bcrypt.hash(pw, 10);
}

export async function verifyPassword(pw: string, hash: string) {
  return bcrypt.compare(pw, hash);
}

export async function createSession(userId: string) {
  const token = await new SignJWT({ sub: userId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${MAX_AGE}s`)
    .sign(secret());
  const jar = await cookies();
  jar.set(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: MAX_AGE,
  });
  await db.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
}

export async function destroySession() {
  const jar = await cookies();
  jar.delete(COOKIE);
}

async function currentUserId(): Promise<string | null> {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret());
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

/**
 * Everything a request needs to know about who is asking:
 * - staff memberships (managing agency back office)
 * - portal parties (owner / tenant / trustee identities linked to this login)
 * - trustee property ids
 */
export async function getViewer() {
  const userId = await currentUserId();
  if (!userId) return null;
  const user = await db.user.findUnique({
    where: { id: userId },
    include: {
      memberships: { include: { org: true } },
      parties: { include: { trusteeships: { where: { endDate: null } } } },
    },
  });
  if (!user) return null;
  const trusteePropertyIds = [...new Set(user.parties.flatMap((p) => p.trusteeships.map((t) => t.propertyId)))];
  const staff = user.memberships[0] ?? null;
  return {
    user: { id: user.id, name: user.name, email: user.email },
    staff: staff ? { orgId: staff.orgId, orgName: staff.org.name, role: staff.role } : null,
    partyIds: user.parties.map((p) => p.id),
    trusteePropertyIds,
  };
}

export type Viewer = NonNullable<Awaited<ReturnType<typeof getViewer>>>;

/** For back-office pages and actions. Redirects to login if not staff. */
export async function requireStaff() {
  const v = await getViewer();
  if (!v) redirect("/login");
  if (!v.staff) redirect("/portal");
  return v as Viewer & { staff: NonNullable<Viewer["staff"]> };
}

/** For portal pages (owners, tenants, trustees). */
export async function requirePortalUser() {
  const v = await getViewer();
  if (!v) redirect("/login");
  if (v.partyIds.length === 0 && !v.staff) redirect("/login?error=no-access");
  return v;
}

/** Load a property only if it belongs to the staff member's organisation. */
export async function staffProperty(propertyId: string) {
  const v = await requireStaff();
  const p = await db.property.findFirst({ where: { id: propertyId, orgId: v.staff.orgId } });
  if (!p) redirect("/app/properties");
  return { viewer: v, property: p };
}

/** True if the viewer is a current trustee of the property. */
export function isTrustee(v: Viewer, propertyId: string) {
  return v.trusteePropertyIds.includes(propertyId);
}

export async function audit(orgId: string, userId: string | null, action: string, entity: string, entityId?: string, data?: unknown) {
  await db.auditLog.create({
    data: { orgId, userId, action, entity, entityId, data: data === undefined ? undefined : (data as object) },
  });
}
