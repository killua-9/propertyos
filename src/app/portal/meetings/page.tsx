import Link from "next/link";
import { db } from "@/lib/db";
import { requirePortalUser } from "@/lib/auth";
import { MEETING_TYPE_LABEL } from "@/lib/meetings";
import { meetingVisibleTo, portalMeetingProperties } from "@/lib/meetings-portal";
import { Badge, Card, fmtDate, PageHeader, StatusBadge } from "@/components/ui";

export default async function PortalMeetings() {
  const v = await requirePortalUser();
  const access = await portalMeetingProperties(v);
  const meetings = (
    await db.meeting.findMany({
      where: { propertyId: { in: access.all } },
      orderBy: { scheduledAt: "desc" },
      include: { property: true, resolutions: { where: { status: "OPEN" }, select: { id: true } } },
    })
  ).filter((m) => meetingVisibleTo(m, access));
  const now = Date.now() - 86_400_000;
  const upcoming = meetings.filter((m) => m.status !== "CLOSED" && m.scheduledAt.getTime() >= now).reverse();
  const past = meetings.filter((m) => !upcoming.includes(m));

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader title="Meetings" subtitle="Notices, proxies, e-voting and minutes for your body corporate." />
      {access.all.length === 0 && (
        <Card>
          <p className="text-sm text-neutral-600">Meetings appear here for schemes where you own a unit or serve as a trustee.</p>
        </Card>
      )}
      {access.all.length > 0 && (
        <>
          <Card title="Upcoming">
            {upcoming.length === 0 ? <p className="text-sm text-neutral-500">No upcoming meetings.</p> : <List meetings={upcoming} />}
          </Card>
          <Card title="Past meetings">
            {past.length === 0 ? <p className="text-sm text-neutral-500">No past meetings yet.</p> : <List meetings={past} />}
          </Card>
        </>
      )}
    </div>
  );
}

function List({ meetings }: { meetings: { id: string; title: string; type: string; status: string; scheduledAt: Date; minutesApprovedAt: Date | null; property: { name: string }; resolutions: { id: string }[] }[] }) {
  return (
    <ul className="divide-y divide-neutral-100">
      {meetings.map((m) => (
        <li key={m.id} className="py-3">
          <Link href={`/portal/meetings/${m.id}`} className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="font-medium text-brand-700">{m.title}</div>
              <div className="text-sm text-neutral-600">
                {fmtDate(m.scheduledAt)} · {m.property.name} · {MEETING_TYPE_LABEL[m.type] ?? m.type}
              </div>
            </div>
            <div className="flex flex-wrap gap-1">
              {m.resolutions.length > 0 && <Badge tone="amber">Voting open</Badge>}
              {m.status === "CLOSED" ? m.minutesApprovedAt ? <Badge tone="green">Minutes available</Badge> : <Badge>Minutes pending</Badge> : <StatusBadge status={m.status} />}
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}
