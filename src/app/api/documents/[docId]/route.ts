import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getViewer } from "@/lib/auth";
import { readStoredFile } from "@/lib/storage";

/**
 * Download a document. Access:
 * - staff of the document's organisation
 * - trustees of the document's property
 * - portal users who own or rent a unit in the property, when the document is visible to owners
 */
export async function GET(_req: Request, { params }: { params: Promise<{ docId: string }> }) {
  const { docId } = await params;
  const viewer = await getViewer();
  if (!viewer) return NextResponse.redirect(new URL("/login", _req.url));
  const doc = await db.document.findUnique({ where: { id: docId } });
  if (!doc) return notFound("This document does not exist.");

  let allowed = viewer.staff?.orgId === doc.orgId;
  if (!allowed && doc.propertyId) {
    if (viewer.trusteePropertyIds.includes(doc.propertyId)) allowed = true;
    else if (doc.visibleToOwners && viewer.partyIds.length > 0) {
      const link = await db.unit.findFirst({
        where: {
          propertyId: doc.propertyId,
          ...(doc.unitId ? { id: doc.unitId } : {}),
          OR: [
            { ownerships: { some: { partyId: { in: viewer.partyIds }, endDate: null } } },
            { leases: { some: { tenantPartyId: { in: viewer.partyIds }, status: { in: ["ACTIVE", "NOTICE"] } } } },
          ],
        },
        select: { id: true },
      });
      allowed = Boolean(link);
    }
  }
  if (!allowed) return notFound("This document does not exist or you do not have access to it.", 403);

  const data = await readStoredFile(doc.storageKey);
  if (!data) return notFound(`"${doc.name}" is a demo record without a stored file. Upload a real file to download it.`);

  const ascii = doc.name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return new NextResponse(new Uint8Array(data), {
    headers: {
      "content-type": doc.mimeType ?? "application/octet-stream",
      "content-length": String(data.length),
      "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}

function notFound(message: string, status = 404) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Document unavailable</title></head>
<body style="font-family:system-ui,sans-serif;background:#f7f7f5;color:#1c1c1a;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px">
<div style="max-width:420px;background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:24px">
<h1 style="font-size:18px;margin:0 0 8px">Document unavailable</h1><p style="font-size:14px;color:#525252;margin:0 0 16px">${message.replace(/</g, "&lt;")}</p>
<a href="javascript:history.back()" style="color:#1f7a5c;font-size:14px">Go back</a></div></body></html>`;
  return new NextResponse(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}
