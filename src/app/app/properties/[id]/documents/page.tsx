import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { MAX_UPLOAD_BYTES, saveFile } from "@/lib/storage";
import { Badge, Button, Card, Field, fmtDate, inputClass, Notice, Table, Td } from "@/components/ui";

const CATEGORIES = ["RULES", "MINUTES", "FINANCIALS", "INSURANCE", "LEASE", "INVOICE", "GENERAL"];
const categoryLabel = (c: string) => c.charAt(0) + c.slice(1).toLowerCase();

async function upload(formData: FormData) {
  "use server";
  const propertyId = String(formData.get("propertyId"));
  const { viewer, property } = await staffProperty(propertyId);
  const file = formData.get("file");
  let error: string | null = null;
  try {
    if (!(file instanceof File) || file.size === 0) throw new Error("Choose a file to upload.");
    const category = String(formData.get("category"));
    if (!CATEGORIES.includes(category)) throw new Error("Invalid category");
    const unitId = String(formData.get("unitId") || "") || null;
    if (unitId && !(await db.unit.findFirst({ where: { id: unitId, propertyId } }))) throw new Error("Unknown unit");
    const stored = await saveFile(property.orgId, file);
    const name = String(formData.get("name") || "").trim() || file.name;
    const doc = await db.document.create({
      data: { orgId: property.orgId, propertyId, unitId, name, category, mimeType: stored.mimeType, storageKey: stored.storageKey, sizeBytes: stored.sizeBytes, visibleToOwners: formData.get("visibleToOwners") === "on" },
    });
    await audit(property.orgId, viewer.user.id, "document.upload", "Document", doc.id, { name, category });
  } catch (e) {
    error = e instanceof Error ? e.message : "Upload failed";
  }
  revalidatePath(`/app/properties/${propertyId}/documents`);
  redirect(`/app/properties/${propertyId}/documents${error ? `?error=${encodeURIComponent(error)}` : "?ok=1"}`);
}

async function updateDoc(formData: FormData) {
  "use server";
  const propertyId = String(formData.get("propertyId"));
  const { viewer, property } = await staffProperty(propertyId);
  const doc = await db.document.findFirst({ where: { id: String(formData.get("docId")), propertyId, orgId: property.orgId } });
  if (!doc) return;
  const intent = String(formData.get("intent"));
  if (intent === "toggle") {
    await db.document.update({ where: { id: doc.id }, data: { visibleToOwners: !doc.visibleToOwners } });
  } else if (intent === "category") {
    const category = String(formData.get("category"));
    if (CATEGORIES.includes(category)) await db.document.update({ where: { id: doc.id }, data: { category } });
  } else if (intent === "delete") {
    const used = await db.complianceItem.count({ where: { documentId: doc.id } });
    if (used) await db.complianceItem.updateMany({ where: { documentId: doc.id }, data: { documentId: null } });
    await db.document.delete({ where: { id: doc.id } });
  }
  await audit(property.orgId, viewer.user.id, `document.${intent}`, "Document", doc.id);
  revalidatePath(`/app/properties/${propertyId}/documents`);
}

function fmtSize(b: number | null) {
  if (!b) return "";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

export default async function DocumentsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string; ok?: string; category?: string }> }) {
  const { id } = await params;
  const { error, ok, category } = await searchParams;
  const { property } = await staffProperty(id);
  const [docs, units] = await Promise.all([
    db.document.findMany({
      where: { propertyId: id, orgId: property.orgId, ...(category && CATEGORIES.includes(category) ? { category } : {}) },
      orderBy: { uploadedAt: "desc" },
      include: { unit: true, _count: { select: { complianceItems: true } } },
    }),
    db.unit.findMany({ where: { propertyId: id }, orderBy: { label: "asc" } }),
  ]);
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="min-w-0 space-y-4 lg:col-span-2">
        {error && <Notice tone="red">{error}</Notice>}
        {ok && <Notice tone="green">Document uploaded.</Notice>}
        <Card title="Documents">
          <div className="mb-3 flex flex-wrap gap-2 text-sm">
            <a href="?" className={!category ? "font-semibold text-brand-700" : "text-neutral-600 hover:underline"}>
              All
            </a>
            {CATEGORIES.map((c) => (
              <a key={c} href={`?category=${c}`} className={category === c ? "font-semibold text-brand-700" : "text-neutral-600 hover:underline"}>
                {categoryLabel(c)}
              </a>
            ))}
          </div>
          <Table head={["Name", "Category", "Owners", "Uploaded", ""]} empty="No documents yet. Upload rules, minutes, financial statements and insurance schedules here.">
            {docs.map((d) => (
              <tr key={d.id}>
                <Td>
                  <a href={`/api/documents/${d.id}`} className="font-medium text-brand-700 hover:underline">
                    {d.name}
                  </a>
                  <div className="text-xs text-neutral-500">
                    {[d.unit?.label, fmtSize(d.sizeBytes), d.storageKey.startsWith("demo/") ? "demo record, no file" : null, d._count.complianceItems ? "linked to compliance" : null].filter(Boolean).join(" · ")}
                  </div>
                </Td>
                <Td>
                  <form action={updateDoc} className="flex items-center gap-1">
                    <input type="hidden" name="propertyId" value={id} />
                    <input type="hidden" name="docId" value={d.id} />
                    <input type="hidden" name="intent" value="category" />
                    <select name="category" defaultValue={d.category} className="rounded border border-neutral-300 px-1 py-1 text-xs">
                      {CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {categoryLabel(c)}
                        </option>
                      ))}
                    </select>
                    <button className="text-xs text-brand-700 hover:underline">Set</button>
                  </form>
                </Td>
                <Td>
                  <form action={updateDoc}>
                    <input type="hidden" name="propertyId" value={id} />
                    <input type="hidden" name="docId" value={d.id} />
                    <button name="intent" value="toggle" title="Toggle visibility in the owner portal">
                      {d.visibleToOwners ? <Badge tone="green">visible</Badge> : <Badge>staff only</Badge>}
                    </button>
                  </form>
                </Td>
                <Td className="whitespace-nowrap text-xs">{fmtDate(d.uploadedAt)}</Td>
                <Td right>
                  <form action={updateDoc}>
                    <input type="hidden" name="propertyId" value={id} />
                    <input type="hidden" name="docId" value={d.id} />
                    <button name="intent" value="delete" className="text-xs text-red-700 hover:underline">
                      Delete
                    </button>
                  </form>
                </Td>
              </tr>
            ))}
          </Table>
        </Card>
      </div>
      <Card title="Upload">
        <form action={upload} className="space-y-3">
          <input type="hidden" name="propertyId" value={id} />
          <Field label="File" hint={`PDF, images or Office documents, up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`}>
            <input name="file" type="file" required accept=".pdf,.png,.jpg,.jpeg,.gif,.webp,.heic,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt" className="block w-full text-sm" />
          </Field>
          <Field label="Display name" hint="Optional. Defaults to the file name.">
            <input name="name" className={inputClass} />
          </Field>
          <Field label="Category">
            <select name="category" className={inputClass} defaultValue="GENERAL">
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {categoryLabel(c)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Unit (optional)">
            <select name="unitId" className={inputClass} defaultValue="">
              <option value="">Whole property</option>
              {units.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.label}
                </option>
              ))}
            </select>
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="visibleToOwners" /> Visible to owners in the portal
          </label>
          <Button type="submit">Upload</Button>
          <p className="text-xs text-neutral-500">Owners can inspect the rules, minutes and financial records of the body corporate. Trustees always see all documents.</p>
        </form>
      </Card>
    </div>
  );
}
