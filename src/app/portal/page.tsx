import Link from "next/link";
import { db } from "@/lib/db";
import { partyUnitBalance, unitStatement } from "@/lib/ledger";
import { portalContext } from "@/lib/portal-data";
import { isVisibleNotice, memberPropertyIds, ownerPropertyIds, payeeName } from "@/lib/portal-access";
import { Badge, Card, Money, StatusBadge, fmtDate } from "@/components/ui";
import { EmptyState, HowToPay, RequestProgress, progressLabel } from "@/components/portal-ui";

export const dynamic = "force-dynamic";

export default async function PortalHome() {
  const { viewer, units } = await portalContext();
  const now = new Date();
  const propertyIds = memberPropertyIds(units);
  const meetingPropertyIds = [...new Set([...ownerPropertyIds(units), ...viewer.trusteePropertyIds])];

  const [perUnit, workOrders, messages, meetings] = await Promise.all([
    Promise.all(
      units.map(async (u) => {
        const [balance, stmt] = await Promise.all([partyUnitBalance(u.unitId, viewer.partyIds), unitStatement(u.unitId, undefined, undefined, undefined, viewer.partyIds)]);
        return { unit: u, balance, recent: stmt.rows.slice(-4).reverse() };
      }),
    ),
    db.workOrder.findMany({
      where: {
        status: { notIn: ["DONE", "CANCELLED"] },
        OR: [{ reportedById: { in: viewer.partyIds } }, { unitId: { in: units.map((u) => u.unitId) } }],
      },
      include: { unit: true, property: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
    db.message.findMany({
      where: { OR: [{ partyId: { in: viewer.partyIds } }, { partyId: null, propertyId: { in: propertyIds } }] },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    db.meeting.findMany({
      where: { propertyId: { in: meetingPropertyIds }, scheduledAt: { gte: now }, status: { not: "CLOSED" } },
      include: { property: { select: { name: true } } },
      orderBy: { scheduledAt: "asc" },
      take: 5,
    }),
  ]);
  const notices = messages.filter((m) => isVisibleNotice(m, viewer.partyIds, propertyIds)).slice(0, 5);
  // Owners only see meetings once notice has gone out; trustees also see drafts they are preparing.
  const visibleMeetings = meetings.filter((m) => m.status !== "DRAFT" || viewer.trusteePropertyIds.includes(m.propertyId));
  const firstName = viewer.user.name.split(" ")[0];
  const totalDue = perUnit.reduce((s, p) => s + Math.max(0, p.balance), 0);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Hello, {firstName}</h1>
        <p className="mt-1 text-sm text-neutral-600">
          {units.length === 0
            ? "Your login is not linked to a unit yet."
            : totalDue > 0
              ? (
                <>
                  You have <Money cents={totalDue} className="font-semibold text-neutral-900" /> to pay across your {units.length === 1 ? "unit" : "units"}.
                </>
              )
              : "Your accounts are up to date. Thank you!"}
        </p>
      </div>

      {units.length === 0 && (
        <Card>
          <EmptyState>
            We could not find a unit you own or rent. If this is wrong, please contact your managing agent so they can link your profile.
            {viewer.trusteePropertyIds.length > 0 && (
              <>
                {" "}
                You can still use the <Link href="/portal/trustee" className="text-brand-700 underline">trustee portal</Link>.
              </>
            )}
          </EmptyState>
        </Card>
      )}

      {perUnit.map(({ unit: u, balance, recent }) => (
        <Card key={`${u.unitId}-${u.role}`}>
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-lg font-semibold">{u.unitLabel}</div>
              <div className="text-sm text-neutral-600">{u.propertyName}</div>
            </div>
            <Badge tone={u.role === "OWNER" ? "blue" : "gray"}>{u.role === "OWNER" ? "Owner" : "Tenant"}</Badge>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <div className="text-xs font-medium uppercase tracking-wide text-neutral-500">{balance > 0 ? "Balance due" : balance < 0 ? "In credit" : "Balance"}</div>
              <div className={`mt-1 text-3xl font-semibold tabular ${balance > 0 ? "text-red-700" : "text-emerald-700"}`}>
                <Money cents={Math.abs(balance)} />
              </div>
              <div className="mt-1 text-xs text-neutral-500">Payment reference <span className="font-mono font-semibold text-neutral-800">{u.paymentReference}</span></div>
              <div className="mt-4">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-sm font-medium">Latest activity</span>
                  <Link href={`/portal/statements?unit=${u.unitId}`} className="text-sm text-brand-700 hover:underline">
                    Full statement
                  </Link>
                </div>
                {recent.length === 0 ? (
                  <p className="text-sm text-neutral-500">No transactions yet.</p>
                ) : (
                  <ul className="divide-y divide-neutral-100 text-sm">
                    {recent.map((r) => (
                      <li key={r.id} className="flex items-baseline justify-between gap-3 py-1.5">
                        <span className="min-w-0">
                          <span className="block truncate">{r.description}</span>
                          <span className="text-xs text-neutral-500">{fmtDate(r.date)}</span>
                        </span>
                        <Money cents={r.debitCents ? r.debitCents : -r.creditCents} className={r.creditCents ? "!text-emerald-700" : ""} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
            <HowToPay bankName={u.bankName} bankAccount={u.bankAccount} reference={u.paymentReference} payee={payeeName(u)} balanceCents={balance} />
          </div>
        </Card>
      ))}

      <div className="grid gap-6 md:grid-cols-2">
        <Card title="Open maintenance requests" actions={<Link href="/portal/maintenance" className="text-sm text-brand-700 hover:underline">Report a problem</Link>}>
          {workOrders.length === 0 ? (
            <EmptyState>Nothing open. If something needs fixing, let us know.</EmptyState>
          ) : (
            <ul className="space-y-3">
              {workOrders.map((w) => (
                <li key={w.id}>
                  <Link href={`/portal/maintenance#wo-${w.id}`} className="block rounded-lg p-2 hover:bg-neutral-50">
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-sm font-medium">{w.title}</span>
                      <StatusBadge status={w.priority} />
                    </div>
                    <div className="mb-1.5 text-xs text-neutral-500">
                      {w.unit?.label ?? w.property.name} · {progressLabel(w.status)}
                    </div>
                    <RequestProgress status={w.status} />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Upcoming meetings" actions={<Link href="/portal/meetings" className="text-sm text-brand-700 hover:underline">All meetings</Link>}>
          {visibleMeetings.length === 0 ? (
            <EmptyState>No meetings scheduled.</EmptyState>
          ) : (
            <ul className="space-y-3">
              {visibleMeetings.map((m) => (
                <li key={m.id} className="rounded-lg p-2">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium">{m.title}</span>
                    <Badge tone="blue">{m.type}</Badge>
                  </div>
                  <div className="text-xs text-neutral-500">
                    {fmtDate(m.scheduledAt)} · {m.location ?? "Venue to be confirmed"} · {m.property.name}
                  </div>
                  {m.status === "DRAFT" && <div className="mt-1 text-xs text-amber-700">Draft: notice not yet sent to owners</div>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card title="Notices">
        {notices.length === 0 ? (
          <EmptyState>No notices yet.</EmptyState>
        ) : (
          <ul className="divide-y divide-neutral-100">
            {notices.map((m) => (
              <li key={m.id} className="py-3">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-sm font-medium">{m.subject ?? (m.channel === "SMS" ? "SMS" : "Message")}</span>
                  <span className="shrink-0 text-xs text-neutral-500">{fmtDate(m.sentAt ?? m.createdAt)}</span>
                </div>
                <p className="mt-0.5 text-sm text-neutral-700">{m.body}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
