import { db } from "./db";
import type { Viewer } from "./auth";

/**
 * Portal access helpers for meetings. A viewer may see a property's meetings if they currently own a unit
 * there or are a trustee. Trustee meetings and drafts are visible to trustees only.
 */
export async function portalMeetingProperties(v: Viewer) {
  const owned = await db.ownership.findMany({
    where: { partyId: { in: v.partyIds }, endDate: null },
    select: { unit: { select: { propertyId: true } } },
  });
  const ownerPropertyIds = [...new Set(owned.map((o) => o.unit.propertyId))];
  const all = [...new Set([...ownerPropertyIds, ...v.trusteePropertyIds])];
  return { ownerPropertyIds, trusteePropertyIds: v.trusteePropertyIds, all };
}

export function meetingVisibleTo(meeting: { propertyId: string; type: string; status: string }, access: { ownerPropertyIds: string[]; trusteePropertyIds: string[] }) {
  const trustee = access.trusteePropertyIds.includes(meeting.propertyId);
  if (trustee) return true;
  if (!access.ownerPropertyIds.includes(meeting.propertyId)) return false;
  return meeting.type !== "TRUSTEE" && meeting.status !== "DRAFT";
}

/** Units the viewer currently owns in a property. */
export async function viewerUnits(v: Viewer, propertyId: string) {
  return db.unit.findMany({
    where: { propertyId, ownerships: { some: { partyId: { in: v.partyIds }, endDate: null } } },
    include: { ownerships: { where: { endDate: null }, orderBy: { startDate: "desc" }, take: 1 } },
    orderBy: { label: "asc" },
  });
}
