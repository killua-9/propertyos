import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { agmDueDate, checkTrusteeComposition, DEFAULT_AGM_AGENDA, MEETING_TYPE_LABEL, MEETING_TYPES, noticeDeadline } from "@/lib/meetings";
import { Button, Card, Field, fmtDate, inputClass, Notice, StatusBadge, Table, Td } from "@/components/ui";

async function createMeeting(formData: FormData) {
  "use server";
  const propertyId = String(formData.get("propertyId"));
  const { viewer, property } = await staffProperty(propertyId);
  const type = String(formData.get("type"));
  if (!MEETING_TYPES.includes(type as never)) throw new Error("Invalid meeting type");
  const date = String(formData.get("date"));
  const time = String(formData.get("time") || "18:00");
  const scheduledAt = new Date(`${date}T${time}:00+02:00`); // Africa/Windhoek (CAT, UTC+2)
  if (Number.isNaN(scheduledAt.getTime())) throw new Error("Invalid date");
  const title = String(formData.get("title") || "").trim() || `${MEETING_TYPE_LABEL[type]} ${scheduledAt.getFullYear()}`;
  const meeting = await db.meeting.create({
    data: {
      propertyId,
      type,
      title,
      scheduledAt,
      location: String(formData.get("location") || "").trim() || null,
      onlineUrl: String(formData.get("onlineUrl") || "").trim() || null,
    },
  });
  if (type === "AGM") {
    await db.resolution.createMany({
      data: DEFAULT_AGM_AGENDA.map((a, i) => ({ meetingId: meeting.id, order: i + 1, title: a.title, description: a.description, kind: a.kind })),
    });
  }
  await audit(property.orgId, viewer.user.id, "meeting.create", "Meeting", meeting.id, { type, title });
  revalidatePath(`/app/properties/${propertyId}/meetings`);
  redirect(`/app/properties/${propertyId}/meetings/${meeting.id}`);
}

export default async function MeetingsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { property } = await staffProperty(id);
  const [meetings, trustees] = await Promise.all([
    db.meeting.findMany({
      where: { propertyId: id },
      orderBy: { scheduledAt: "desc" },
      include: { _count: { select: { resolutions: true, attendances: true } } },
    }),
    db.trustee.findMany({
      where: { propertyId: id, endDate: null },
      include: { party: { include: { ownerships: { where: { endDate: null, unit: { propertyId: id } } } } } },
    }),
  ]);
  const now = new Date();
  const upcoming = meetings.filter((m) => m.status !== "CLOSED" && m.scheduledAt >= new Date(now.getTime() - 86_400_000)).reverse();
  const past = meetings.filter((m) => !upcoming.includes(m));
  const { yearEnd, due } = agmDueDate(property.financialYearEndMonth, now);
  const agmHeld = meetings.some((m) => m.type === "AGM" && m.scheduledAt > yearEnd && m.scheduledAt <= due);
  const trusteeCheck = checkTrusteeComposition(trustees.map((t) => ({ isOwner: t.party.ownerships.length > 0 })));

  return (
    <div className="space-y-6">
      <div className="grid gap-4 md:grid-cols-2">
        <Notice tone={agmHeld ? "green" : due < now ? "red" : "amber"}>
          <strong>AGM for year ended {fmtDate(yearEnd)}:</strong>{" "}
          {agmHeld ? "held on time." : due < now ? `was due by ${fmtDate(due)} and has not been recorded.` : `must be held by ${fmtDate(due)}.`}{" "}
          <span className="text-xs opacity-80">Within 4 months of year-end (Rules r49, r54; confirm with lawyer).</span>
        </Notice>
        <Notice tone={trusteeCheck.ok ? "green" : "amber"}>
          <strong>Trustees:</strong> {trusteeCheck.total} in office, {trusteeCheck.owners} owners.{" "}
          {trusteeCheck.ok ? "Composition looks fine." : trusteeCheck.issues.join(" ")}{" "}
          <span className="text-xs opacity-80">Written trustee resolutions need at least two trustee signatures (r23).</span>
        </Notice>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <Card title="Upcoming meetings">
            <MeetingTable meetings={upcoming} propertyId={id} empty="No upcoming meetings. Create one on the right." />
          </Card>
          <Card title="Past meetings and minute book">
            <MeetingTable meetings={past} propertyId={id} empty="No past meetings yet." />
          </Card>
        </div>
        <Card title="New meeting">
          <form action={createMeeting} className="space-y-3">
            <input type="hidden" name="propertyId" value={id} />
            <Field label="Type" hint="AGMs get the standard agenda: minutes, financial statements, budget, auditor, trustees, insurance.">
              <select name="type" className={inputClass} defaultValue="AGM">
                {MEETING_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {MEETING_TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Title" hint="Leave blank for a default title.">
              <input name="title" className={inputClass} placeholder="Annual General Meeting 2027" />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Date">
                <input name="date" type="date" required className={inputClass} />
              </Field>
              <Field label="Time">
                <input name="time" type="time" defaultValue="18:00" className={inputClass} />
              </Field>
            </div>
            <Field label="Venue">
              <input name="location" className={inputClass} placeholder="Clubhouse" />
            </Field>
            <Field label="Online link (optional)">
              <input name="onlineUrl" type="url" className={inputClass} placeholder="https://" />
            </Field>
            <p className="text-xs text-neutral-500">General meetings need 14 days&apos; written notice (r52); trustee meetings 7 days. Confirm with lawyer.</p>
            <Button type="submit">Create meeting</Button>
          </form>
        </Card>
      </div>
    </div>
  );
}

function MeetingTable({
  meetings,
  propertyId,
  empty,
}: {
  meetings: { id: string; type: string; title: string; scheduledAt: Date; status: string; noticeSentAt: Date | null; minutesApprovedAt: Date | null; _count: { resolutions: number } }[];
  propertyId: string;
  empty: string;
}) {
  return (
    <Table head={["Date", "Meeting", "Agenda", "Notice", "Status"]} empty={empty}>
      {meetings.map((m) => (
        <tr key={m.id}>
          <Td className="whitespace-nowrap">{fmtDate(m.scheduledAt)}</Td>
          <Td>
            <Link href={`/app/properties/${propertyId}/meetings/${m.id}`} className="font-medium text-brand-700 hover:underline">
              {m.title}
            </Link>
            <div className="text-xs text-neutral-500">{MEETING_TYPE_LABEL[m.type] ?? m.type}</div>
          </Td>
          <Td>{m._count.resolutions} items</Td>
          <Td className="text-xs">
            {m.noticeSentAt ? `Sent ${fmtDate(m.noticeSentAt)}` : m.status === "CLOSED" ? "" : <span className="text-amber-700">Send by {fmtDate(noticeDeadline(m.type, m.scheduledAt))}</span>}
          </Td>
          <Td>
            <StatusBadge status={m.status} />
            {m.status === "CLOSED" && (
              <div className="mt-1 text-xs text-neutral-500">{m.minutesApprovedAt ? "Minutes approved" : "Minutes pending"}</div>
            )}
          </Td>
        </tr>
      ))}
    </Table>
  );
}
