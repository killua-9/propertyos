import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { audit, requireStaff } from "@/lib/auth";
import { ROLES, ROLE_LABEL, rolesOf, type Role } from "@/lib/parties";
import { Badge, Button, Card, Field, inputClass, LinkButton, PageHeader, Table, Td } from "@/components/ui";
import { errorMessage, Flash, flashUrl, optStr, str } from "@/components/operations-ui";

const roleWhere: Record<Role, Prisma.PartyWhereInput> = {
  OWNER: { ownerships: { some: { endDate: null } } },
  TENANT: { leases: { some: { status: { in: ["ACTIVE", "NOTICE"] } } } },
  TRUSTEE: { trusteeships: { some: { endDate: null } } },
  LANDLORD: { landlordOf: { some: {} } },
  SUPPLIER: { isSupplier: true },
  APPLICANT: { applications: { some: { status: { in: ["RECEIVED", "SCREENING"] } } } },
};

async function createParty(formData: FormData) {
  "use server";
  const v = await requireStaff();
  let id: string | null = null;
  let error: string | null = null;
  try {
    const name = str(formData, "name");
    if (!name) throw new Error("Enter a name");
    const isSupplier = formData.get("isSupplier") === "on";
    const p = await db.party.create({
      data: {
        orgId: v.staff.orgId,
        name,
        type: str(formData, "type") === "COMPANY" ? "COMPANY" : "PERSON",
        email: optStr(formData, "email"),
        phone: optStr(formData, "phone"),
        whatsapp: optStr(formData, "whatsapp") ?? optStr(formData, "phone"),
        isSupplier,
        supplierCategory: isSupplier ? (optStr(formData, "supplierCategory")?.toUpperCase() ?? null) : null,
      },
    });
    id = p.id;
    await audit(v.staff.orgId, v.user.id, "party.create", "Party", p.id, { name, isSupplier });
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath("/app/parties");
  redirect(error ? flashUrl("/app/parties", "error", error) : `/app/parties/${id}`);
}

type SP = Promise<Record<string, string | undefined>>;

export default async function PartiesPage({ searchParams }: { searchParams: SP }) {
  const v = await requireStaff();
  const sp = await searchParams;
  const q = sp.q?.trim() ?? "";
  const role = ROLES.includes(sp.role as Role) ? (sp.role as Role) : undefined;
  const where: Prisma.PartyWhereInput = {
    orgId: v.staff.orgId,
    ...(role ? roleWhere[role] : {}),
    ...(q
      ? {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
            { phone: { contains: q } },
            { supplierCategory: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
  };
  const [parties, total] = await Promise.all([
    db.party.findMany({
      where,
      orderBy: { name: "asc" },
      take: 200,
      include: {
        _count: {
          select: {
            ownerships: { where: { endDate: null } },
            leases: { where: { status: { in: ["ACTIVE", "NOTICE"] } } },
            trusteeships: { where: { endDate: null } },
            landlordOf: true,
            applications: { where: { status: { in: ["RECEIVED", "SCREENING"] } } },
          },
        },
      },
    }),
    db.party.count({ where }),
  ]);
  const href = (r?: Role) => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (r) p.set("role", r);
    return `/app/parties?${p.toString()}`;
  };

  return (
    <div>
      <PageHeader
        title="People and suppliers"
        subtitle="Owners, tenants, trustees, landlords and contractors in one directory."
        actions={
          <LinkButton href="/app/parties/trustees" variant="secondary">
            Manage trustees
          </LinkButton>
        }
      />
      <Flash sp={sp} />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <form method="get" className="flex gap-2">
            {role && <input type="hidden" name="role" value={role} />}
            <input name="q" defaultValue={q} placeholder="Search name, email, phone or trade" className={inputClass} />
            <Button type="submit" variant="secondary">
              Search
            </Button>
          </form>
          <div className="flex flex-wrap gap-2 text-sm">
            <Link href={href()} className={!role ? "font-semibold text-brand-700" : "text-neutral-600 hover:underline"}>
              Everyone
            </Link>
            {ROLES.map((r) => (
              <Link key={r} href={href(r)} className={role === r ? "font-semibold text-brand-700" : "text-neutral-600 hover:underline"}>
                {ROLE_LABEL[r]}s
              </Link>
            ))}
          </div>
          <Card>
            <Table head={["Name", "Roles", "Contact", "Portal"]} empty={q || role ? "Nobody matches. Try another search." : "No people yet."}>
              {parties.map((p) => {
                const roles = rolesOf({ ...p._count, isSupplier: p.isSupplier });
                return (
                  <tr key={p.id}>
                    <Td>
                      <Link href={`/app/parties/${p.id}`} className="font-medium text-brand-700 hover:underline">
                        {p.name}
                      </Link>
                      {p.isSupplier && p.supplierCategory && <div className="text-xs text-neutral-500">{p.supplierCategory.toLowerCase()}</div>}
                    </Td>
                    <Td>
                      <div className="flex flex-wrap gap-1">
                        {roles.map((r) => (
                          <Badge key={r} tone={r === "SUPPLIER" ? "blue" : r === "TRUSTEE" ? "green" : "gray"}>
                            {ROLE_LABEL[r].toLowerCase()}
                          </Badge>
                        ))}
                        {roles.length === 0 && <span className="text-xs text-neutral-400">none</span>}
                      </div>
                    </Td>
                    <Td className="text-xs">
                      {p.email && <div className="break-all">{p.email}</div>}
                      {p.phone && <div>{p.phone}</div>}
                    </Td>
                    <Td>{p.userId ? <Badge tone="green">linked</Badge> : <span className="text-xs text-neutral-400">no</span>}</Td>
                  </tr>
                );
              })}
            </Table>
            {total > parties.length && <p className="mt-3 text-xs text-neutral-500">Showing {parties.length} of {total}. Search to narrow down.</p>}
          </Card>
        </div>

        <Card title="Add a person or supplier">
          <form action={createParty} className="space-y-3">
            <Field label="Name">
              <input name="name" required className={inputClass} />
            </Field>
            <Field label="Type">
              <select name="type" className={inputClass}>
                <option value="PERSON">Person</option>
                <option value="COMPANY">Company / CC / trust</option>
              </select>
            </Field>
            <Field label="Email">
              <input name="email" type="email" className={inputClass} />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Phone">
                <input name="phone" className={inputClass} />
              </Field>
              <Field label="WhatsApp">
                <input name="whatsapp" placeholder="Same as phone" className={inputClass} />
              </Field>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="isSupplier" /> Supplier / contractor
            </label>
            <Field label="Trade (suppliers)">
              <input name="supplierCategory" placeholder="PLUMBING, ELECTRICAL..." className={inputClass} />
            </Field>
            <Button type="submit">Add</Button>
            <p className="text-xs text-neutral-500">Owners and tenants are usually added from a unit or lease so they are linked straight away.</p>
          </form>
        </Card>
      </div>
    </div>
  );
}
