import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { audit, requireStaff } from "@/lib/auth";
import { ensureChart } from "@/lib/ledger";
import { generateComplianceCalendar } from "@/lib/compliance";
import { Button, Card, Field, inputClass, PageHeader } from "@/components/ui";
import type { PropertyKind } from "@prisma/client";

async function createProperty(formData: FormData) {
  "use server";
  const v = await requireStaff();
  const kind = String(formData.get("kind")) as PropertyKind;
  const name = String(formData.get("name")).trim();
  const code = String(formData.get("code")).trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  if (!name || !code) redirect("/app/properties/new?error=1");
  const p = await db.property.create({
    data: {
      orgId: v.staff.orgId,
      kind,
      name,
      code,
      address: String(formData.get("address") || "") || null,
      town: String(formData.get("town") || "Windhoek"),
      schemeNumber: String(formData.get("schemeNumber") || "") || null,
      financialYearEndMonth: Number(formData.get("yearEnd") || 2),
    },
  });
  await ensureChart(p.id);
  if (kind === "SECTIONAL_TITLE" || kind === "HOA") await generateComplianceCalendar(p.id);
  await audit(v.staff.orgId, v.user.id, "property.create", "Property", p.id, { name, kind });
  redirect(`/app/properties/${p.id}`);
}

export default async function NewPropertyPage() {
  await requireStaff();
  return (
    <div className="max-w-2xl">
      <PageHeader title="Add property" subtitle="A chart of accounts and (for schemes) a statutory compliance calendar are created automatically." />
      <Card>
        <form action={createProperty} className="grid gap-4 sm:grid-cols-2">
          <Field label="Type">
            <select name="kind" className={inputClass} defaultValue="SECTIONAL_TITLE">
              <option value="SECTIONAL_TITLE">Sectional title (body corporate)</option>
              <option value="HOA">HOA / estate</option>
              <option value="RENTAL_RESIDENTIAL">Residential rental</option>
              <option value="RENTAL_COMMERCIAL">Commercial rental</option>
            </select>
          </Field>
          <Field label="Name">
            <input name="name" required className={inputClass} placeholder="Klein Windhoek Villas" />
          </Field>
          <Field label="Short code" hint="Used in payment references, e.g. KWV">
            <input name="code" required maxLength={6} className={inputClass} />
          </Field>
          <Field label="Town">
            <input name="town" defaultValue="Windhoek" className={inputClass} />
          </Field>
          <Field label="Address">
            <input name="address" className={inputClass} />
          </Field>
          <Field label="Scheme number" hint="Sectional title schemes only">
            <input name="schemeNumber" className={inputClass} />
          </Field>
          <Field label="Financial year-end month" hint="Default is February (Sectional Titles Rules r49)">
            <input name="yearEnd" type="number" min={1} max={12} defaultValue={2} className={inputClass} />
          </Field>
          <div className="sm:col-span-2">
            <Button type="submit">Create property</Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
