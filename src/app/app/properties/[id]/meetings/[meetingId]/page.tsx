import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, staffProperty } from "@/lib/auth";
import { aiAvailable, generateText } from "@/lib/ai";
import { saveBuffer } from "@/lib/storage";
import {
  castVote,
  closeMeeting,
  closeVoting,
  decideResolution,
  ensureAttendanceRegister,
  managingAgentPartyIds,
  MEETING_TYPE_LABEL,
  meetingContext,
  minutesInput,
  minutesTemplate,
  noticeCheck,
  noticeDeadline,
  openVoting,
  recordAttendance,
  renderNotice,
  RESOLUTION_KINDS,
  setProxy,
  VOTE_CHOICES,
} from "@/lib/meetings";
import { Badge, Button, Card, Field, fmtDate, inputClass, Money, Notice, StatusBadge, Table, Td } from "@/components/ui";

type Params = Promise<{ id: string; meetingId: string }>;

/** Load the meeting only if it belongs to a property in the staff member's organisation. */
async function staffMeeting(propertyId: string, meetingId: string) {
  const { viewer, property } = await staffProperty(propertyId);
  const meeting = await db.meeting.findFirst({ where: { id: meetingId, propertyId } });
  if (!meeting) redirect(`/app/properties/${propertyId}/meetings`);
  return { viewer, property, meeting };
}

function base(propertyId: string, meetingId: string) {
  return `/app/properties/${propertyId}/meetings/${meetingId}`;
}

/** Run a mutation; on failure redirect back with a friendly error message. */
async function attempt(propertyId: string, meetingId: string, fn: () => Promise<string | void>, anchor = "") {
  let msg: string | void;
  try {
    msg = await fn();
  } catch (e) {
    const text = e instanceof Error ? e.message : "Something went wrong";
    redirect(`${base(propertyId, meetingId)}?error=${encodeURIComponent(text)}${anchor}`);
  }
  revalidatePath(base(propertyId, meetingId));
  if (msg) redirect(`${base(propertyId, meetingId)}?ok=${encodeURIComponent(msg)}${anchor}`);
}

function ids(formData: FormData) {
  return { propertyId: String(formData.get("propertyId")), meetingId: String(formData.get("meetingId")) };
}

// ---------- Actions ----------

async function updateDetails(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property, meeting } = await staffMeeting(propertyId, meetingId);
  await attempt(propertyId, meetingId, async () => {
    if (meeting.status === "CLOSED") throw new Error("This meeting is closed.");
    const scheduledAt = new Date(`${formData.get("date")}T${formData.get("time") || "18:00"}:00+02:00`);
    if (Number.isNaN(scheduledAt.getTime())) throw new Error("Invalid date");
    await db.meeting.update({
      where: { id: meetingId },
      data: {
        title: String(formData.get("title") || meeting.title).trim(),
        scheduledAt,
        location: String(formData.get("location") || "").trim() || null,
        onlineUrl: String(formData.get("onlineUrl") || "").trim() || null,
      },
    });
    await audit(property.orgId, viewer.user.id, "meeting.update", "Meeting", meetingId);
    return "Meeting details saved.";
  });
}

async function addResolution(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property, meeting } = await staffMeeting(propertyId, meetingId);
  await attempt(
    propertyId,
    meetingId,
    async () => {
      if (meeting.status === "CLOSED") throw new Error("This meeting is closed.");
      const title = String(formData.get("title") || "").trim();
      if (!title) throw new Error("Give the agenda item a title.");
      const kind = String(formData.get("kind") || "ORDINARY");
      if (!RESOLUTION_KINDS.includes(kind as never)) throw new Error("Invalid resolution type");
      const max = await db.resolution.aggregate({ where: { meetingId }, _max: { order: true } });
      const r = await db.resolution.create({
        data: { meetingId, order: (max._max.order ?? 0) + 1, title, description: String(formData.get("description") || "").trim() || null, kind },
      });
      await audit(property.orgId, viewer.user.id, "resolution.create", "Resolution", r.id, { title, kind });
    },
    "#agenda",
  );
}

async function updateResolution(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property } = await staffMeeting(propertyId, meetingId);
  const resolutionId = String(formData.get("resolutionId"));
  const intent = String(formData.get("intent"));
  await attempt(
    propertyId,
    meetingId,
    async () => {
      const r = await db.resolution.findFirst({ where: { id: resolutionId, meetingId }, include: { _count: { select: { votes: true } } } });
      if (!r) throw new Error("Agenda item not found");
      if (intent === "save") {
        if (r.status !== "PENDING") throw new Error("You can only edit items before voting opens.");
        const kind = String(formData.get("kind"));
        if (!RESOLUTION_KINDS.includes(kind as never)) throw new Error("Invalid resolution type");
        await db.resolution.update({
          where: { id: r.id },
          data: { title: String(formData.get("title")).trim() || r.title, description: String(formData.get("description") || "").trim() || null, kind },
        });
      } else if (intent === "delete") {
        if (r._count.votes > 0 || r.status !== "PENDING") throw new Error("This item already has votes and cannot be removed.");
        await db.resolution.delete({ where: { id: r.id } });
      } else if (intent === "up" || intent === "down") {
        const sib = await db.resolution.findFirst({
          where: { meetingId, order: intent === "up" ? { lt: r.order } : { gt: r.order } },
          orderBy: { order: intent === "up" ? "desc" : "asc" },
        });
        if (sib) {
          await db.$transaction([
            db.resolution.update({ where: { id: r.id }, data: { order: sib.order } }),
            db.resolution.update({ where: { id: sib.id }, data: { order: r.order } }),
          ]);
        }
      } else if (intent === "open") {
        await openVoting(r.id);
      } else if (intent === "close") {
        const t = await closeVoting(r.id);
        await audit(property.orgId, viewer.user.id, "resolution.close", "Resolution", r.id, t);
        return `Voting closed: ${t.passed ? "passed" : "not passed"}.`;
      } else if (intent === "pass" || intent === "fail") {
        await decideResolution(r.id, intent === "pass");
      } else if (intent === "reopen") {
        await db.resolution.update({ where: { id: r.id }, data: { status: "PENDING" } });
      }
      await audit(property.orgId, viewer.user.id, `resolution.${intent}`, "Resolution", r.id);
    },
    "#agenda",
  );
}

async function sendNotice(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property, meeting } = await staffMeeting(propertyId, meetingId);
  await attempt(
    propertyId,
    meetingId,
    async () => {
      if (meeting.status === "CLOSED") throw new Error("This meeting is closed.");
      const check = noticeCheck(meeting.type, meeting.scheduledAt, new Date());
      if (!check.ok && formData.get("confirmShort") !== "on") {
        throw new Error(`Only ${check.given} days' notice left; ${check.required} required. Tick "send anyway" to proceed.`);
      }
      const resolutions = await db.resolution.findMany({ where: { meetingId }, orderBy: { order: "asc" } });
      const body = renderNotice({ propertyName: property.name, schemeNumber: property.schemeNumber, type: meeting.type, title: meeting.title, scheduledAt: meeting.scheduledAt, location: meeting.location, onlineUrl: meeting.onlineUrl, resolutions, agentName: viewer.staff.orgName });
      let recipients: { id: string; email: string | null; name: string }[];
      if (meeting.type === "TRUSTEE") {
        const ts = await db.trustee.findMany({ where: { propertyId, endDate: null }, include: { party: true } });
        recipients = ts.map((t) => t.party);
      } else {
        const owns = await db.ownership.findMany({ where: { endDate: null, unit: { propertyId } }, include: { party: true } });
        recipients = [...new Map(owns.map((o) => [o.partyId, o.party])).values()];
      }
      const withEmail = recipients.filter((r) => r.email);
      await db.message.createMany({
        data: withEmail.map((r) => ({
          orgId: property.orgId,
          propertyId,
          partyId: r.id,
          channel: "EMAIL",
          to: r.email!,
          subject: `Notice: ${meeting.title} on ${fmtDate(meeting.scheduledAt)}`,
          body,
          status: "QUEUED",
        })),
      });
      await db.meeting.update({ where: { id: meetingId }, data: { noticeSentAt: new Date(), status: meeting.status === "DRAFT" ? "NOTICE_SENT" : meeting.status } });
      await audit(property.orgId, viewer.user.id, "meeting.notice", "Meeting", meetingId, { queued: withEmail.length, shortNotice: !check.ok });
      const missing = recipients.length - withEmail.length;
      return `Notice queued for ${withEmail.length} recipient${withEmail.length === 1 ? "" : "s"}.${missing ? ` ${missing} have no email address: deliver by hand.` : ""}`;
    },
    "#notice",
  );
}

async function setStatus(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property, meeting } = await staffMeeting(propertyId, meetingId);
  const intent = String(formData.get("intent"));
  await attempt(propertyId, meetingId, async () => {
    if (intent === "start") {
      if (meeting.status === "CLOSED") throw new Error("This meeting is closed.");
      await ensureAttendanceRegister(meetingId);
      await db.meeting.update({ where: { id: meetingId }, data: { status: "IN_PROGRESS" } });
      await audit(property.orgId, viewer.user.id, "meeting.start", "Meeting", meetingId);
      return "Meeting started. Record attendance below.";
    }
    if (intent === "close") {
      await closeMeeting(meetingId);
      await audit(property.orgId, viewer.user.id, "meeting.close", "Meeting", meetingId);
      return "Meeting closed. Open voting was tallied. Now draft the minutes.";
    }
  });
}

async function markAttendance(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property } = await staffMeeting(propertyId, meetingId);
  const unitId = String(formData.get("unitId"));
  await attempt(
    propertyId,
    meetingId,
    async () => {
      const present = formData.get("present") === "1";
      await recordAttendance(meetingId, unitId, present);
      await audit(property.orgId, viewer.user.id, "attendance.record", "Attendance", unitId, { meetingId, present });
    },
    "#register",
  );
}

async function recordProxy(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property } = await staffMeeting(propertyId, meetingId);
  const unitId = String(formData.get("unitId"));
  await attempt(
    propertyId,
    meetingId,
    async () => {
      if (formData.get("clear") === "1") {
        await setProxy(meetingId, unitId, null);
      } else {
        const holder = String(formData.get("holder") || "");
        const name = String(formData.get("holderName") || "").trim();
        if (!formData.get("inWriting")) throw new Error("Confirm that you hold the signed written proxy (Rules r65).");
        await setProxy(meetingId, unitId, holder ? { partyId: holder } : { name });
      }
      await audit(property.orgId, viewer.user.id, "attendance.proxy", "Attendance", unitId, { meetingId });
      return "Proxy recorded.";
    },
    "#register",
  );
}

async function recordVotes(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property } = await staffMeeting(propertyId, meetingId);
  const resolutionId = String(formData.get("resolutionId"));
  await attempt(
    propertyId,
    meetingId,
    async () => {
      const r = await db.resolution.findFirst({ where: { id: resolutionId, meetingId } });
      if (!r) throw new Error("Resolution not found");
      const errors: string[] = [];
      let n = 0;
      for (const [k, v] of formData.entries()) {
        if (!k.startsWith("vote_") || !v) continue;
        const unitId = k.slice(5);
        try {
          await castVote(resolutionId, unitId, String(v));
          n++;
        } catch (e) {
          errors.push(e instanceof Error ? e.message : String(e));
        }
      }
      await audit(property.orgId, viewer.user.id, "vote.record", "Resolution", resolutionId, { count: n, onBehalf: true });
      if (errors.length) throw new Error(`${n} vote(s) saved. ${[...new Set(errors)].join(" ")}`);
      return `${n} vote(s) saved.`;
    },
    `#res-${resolutionId}`,
  );
}

async function saveMinutes(formData: FormData) {
  "use server";
  const { propertyId, meetingId } = ids(formData);
  const { viewer, property, meeting } = await staffMeeting(propertyId, meetingId);
  const intent = String(formData.get("intent"));
  await attempt(
    propertyId,
    meetingId,
    async () => {
      if (intent === "draft") {
        const notes = String(formData.get("notes") || "");
        const input = await minutesInput(meetingId, notes);
        const template = minutesTemplate(input);
        const ai = await generateText({
          system:
            "You are a company secretary for a Namibian sectional title body corporate. Rewrite the draft minutes into formal, concise meeting minutes in plain English. " +
            "Keep every fact, figure, name, percentage and result exactly as given; do not invent attendees, decisions or numbers. Keep the signature line. Output plain text only.",
          prompt: `Draft minutes:\n\n${template}`,
        });
        await db.meeting.update({ where: { id: meetingId }, data: { minutes: ai ?? template, minutesApprovedAt: null } });
        await audit(property.orgId, viewer.user.id, "meeting.minutes.draft", "Meeting", meetingId, { ai: Boolean(ai) });
        return ai ? "AI draft ready. Review and edit before approving." : "Draft created from the template (no AI key configured). Review before approving.";
      }
      if (intent === "save") {
        await db.meeting.update({ where: { id: meetingId }, data: { minutes: String(formData.get("minutes") || ""), minutesApprovedAt: null } });
        await audit(property.orgId, viewer.user.id, "meeting.minutes.save", "Meeting", meetingId);
        return "Minutes saved (approval cleared).";
      }
      if (intent === "approve") {
        if (meeting.status !== "CLOSED") throw new Error("Close the meeting before approving minutes.");
        if (!meeting.minutes?.trim()) throw new Error("Write the minutes first.");
        const now = new Date();
        const fileName = `Minutes ${meeting.title} ${meeting.scheduledAt.toISOString().slice(0, 10)}.txt`;
        const stored = await saveBuffer(property.orgId, fileName, meeting.minutes);
        await db.document.create({
          data: { orgId: property.orgId, propertyId, name: fileName, category: "MINUTES", mimeType: "text/plain", storageKey: stored.storageKey, sizeBytes: stored.sizeBytes, visibleToOwners: true },
        });
        await db.meeting.update({ where: { id: meetingId }, data: { minutesApprovedAt: now } });
        await audit(property.orgId, viewer.user.id, "meeting.minutes.approve", "Meeting", meetingId);
        return "Minutes approved and filed in the minute book (Documents, visible to owners).";
      }
    },
    "#minutes",
  );
}

// ---------- Page ----------

export default async function MeetingPage({ params, searchParams }: { params: Params; searchParams: Promise<{ error?: string; ok?: string }> }) {
  const { id, meetingId } = await params;
  const { error, ok } = await searchParams;
  const { property, viewer } = await staffMeeting(id, meetingId);
  const ctx = await meetingContext(meetingId);
  const { meeting, register, quorum, resolutions } = ctx;
  const isTrusteeMeeting = meeting.type === "TRUSTEE";
  const closed = meeting.status === "CLOSED";
  const [owners, trustees, agentIds] = await Promise.all([
    db.party.findMany({ where: { orgId: property.orgId, ownerships: { some: { endDate: null, unit: { propertyId: id } } } }, orderBy: { name: "asc" } }),
    db.trustee.findMany({ where: { propertyId: id, endDate: null }, include: { party: true } }),
    managingAgentPartyIds(property.orgId),
  ]);
  const proxyChoices = owners.filter((p) => !agentIds.has(p.id));
  const notice = renderNotice({ propertyName: property.name, schemeNumber: property.schemeNumber, type: meeting.type, title: meeting.title, scheduledAt: meeting.scheduledAt, location: meeting.location, onlineUrl: meeting.onlineUrl, resolutions, agentName: viewer.staff.orgName });
  const nCheck = noticeCheck(meeting.type, meeting.scheduledAt, meeting.noticeSentAt ?? new Date());
  const hidden = (
    <>
      <input type="hidden" name="propertyId" value={id} />
      <input type="hidden" name="meetingId" value={meetingId} />
    </>
  );
  const local = new Date(meeting.scheduledAt.getTime() + 2 * 3_600_000).toISOString();

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href={`/app/properties/${id}/meetings`} className="text-sm text-brand-700 hover:underline">
            ← All meetings
          </Link>
          <h2 className="mt-1 text-xl font-semibold">{meeting.title}</h2>
          <p className="text-sm text-neutral-600">
            {MEETING_TYPE_LABEL[meeting.type]} · {meeting.scheduledAt.toLocaleString("en-NA", { dateStyle: "full", timeStyle: "short", timeZone: "Africa/Windhoek" })}
            {meeting.location ? ` · ${meeting.location}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={meeting.status} />
          {!closed && (
            <form action={setStatus}>
              {hidden}
              {meeting.status !== "IN_PROGRESS" ? (
                <Button name="intent" value="start" variant="secondary">
                  Start meeting
                </Button>
              ) : (
                <Button name="intent" value="close" variant="danger">
                  Close meeting
                </Button>
              )}
            </form>
          )}
        </div>
      </div>

      {error && <Notice tone="red">{error}</Notice>}
      {ok && <Notice tone="green">{ok}</Notice>}

      {!isTrusteeMeeting && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <QuorumTile quorum={quorum} />
          <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm">
            <div className="text-xs font-medium uppercase tracking-wide text-neutral-500">Represented</div>
            <div className="mt-1 text-2xl font-semibold tabular">{quorum.inPerson + quorum.byProxy}</div>
            <div className="mt-1 text-xs text-neutral-500">
              {quorum.inPerson} in person, {quorum.byProxy} by proxy
            </div>
          </div>
          <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm">
            <div className="text-xs font-medium uppercase tracking-wide text-neutral-500">May not vote</div>
            <div className="mt-1 text-2xl font-semibold tabular text-amber-700">{register.filter((r) => !r.eligible).length}</div>
            <div className="mt-1 text-xs text-neutral-500">Units in arrears at meeting date (r62)</div>
          </div>
          <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm">
            <div className="text-xs font-medium uppercase tracking-wide text-neutral-500">Notice</div>
            <div className={`mt-1 text-lg font-semibold ${meeting.noticeSentAt ? (nCheck.ok ? "text-emerald-700" : "text-red-700") : "text-neutral-900"}`}>
              {meeting.noticeSentAt ? `${nCheck.given} days given` : "Not sent"}
            </div>
            <div className="mt-1 text-xs text-neutral-500">
              {nCheck.required} days required · send by {fmtDate(noticeDeadline(meeting.type, meeting.scheduledAt))}
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <Card title="Agenda and resolutions" className="lg:col-span-2">
          <div id="agenda" className="space-y-4">
            {resolutions.length === 0 && <p className="text-sm text-neutral-500">No agenda items yet. Add the first one below.</p>}
            {!isTrusteeMeeting && meeting.status === "IN_PROGRESS" && !quorum.met && (
              <Notice tone="amber">
                Quorum is not present yet ({quorum.pct.toFixed(1)}% of {quorum.thresholdPct}% needed). Resolutions taken without a quorum may be invalid. Under r55 an inquorate meeting stands adjourned; confirm the procedure with a lawyer.
              </Notice>
            )}
            {resolutions.map((r, i) => (
              <div key={r.id} id={`res-${r.id}`} className="rounded-lg border border-neutral-200 p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium">
                      {i + 1}. {r.title}
                    </div>
                    {r.description && <div className="text-sm text-neutral-600">{r.description}</div>}
                    <div className="mt-1 flex flex-wrap gap-1">
                      <Badge tone={r.kind === "ORDINARY" ? "gray" : "blue"}>{r.kind.toLowerCase()}</Badge>
                      <StatusBadge status={r.status} />
                    </div>
                  </div>
                  <form action={updateResolution} className="flex flex-wrap gap-1">
                    {hidden}
                    <input type="hidden" name="resolutionId" value={r.id} />
                    {r.status === "PENDING" && !closed && (
                      <>
                        <Button name="intent" value="up" variant="secondary" className="px-2 py-1" aria-label="Move up">
                          ↑
                        </Button>
                        <Button name="intent" value="down" variant="secondary" className="px-2 py-1" aria-label="Move down">
                          ↓
                        </Button>
                        {isTrusteeMeeting ? (
                          <>
                            <Button name="intent" value="pass" variant="secondary" className="px-2 py-1">
                              Passed
                            </Button>
                            <Button name="intent" value="fail" variant="secondary" className="px-2 py-1">
                              Not passed
                            </Button>
                          </>
                        ) : (
                          <Button name="intent" value="open" className="px-2 py-1">
                            Open voting
                          </Button>
                        )}
                      </>
                    )}
                    {r.status === "OPEN" && (
                      <Button name="intent" value="close" className="px-2 py-1">
                        Close voting
                      </Button>
                    )}
                    {isTrusteeMeeting && (r.status === "PASSED" || r.status === "FAILED") && !closed && (
                      <Button name="intent" value="reopen" variant="secondary" className="px-2 py-1">
                        Undo
                      </Button>
                    )}
                  </form>
                </div>

                {r.status === "PENDING" && !closed && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs text-brand-700">Edit</summary>
                    <form action={updateResolution} className="mt-2 space-y-2">
                      {hidden}
                      <input type="hidden" name="resolutionId" value={r.id} />
                      <input name="title" defaultValue={r.title} className={inputClass} />
                      <textarea name="description" defaultValue={r.description ?? ""} rows={2} className={inputClass} />
                      <div className="flex flex-wrap gap-2">
                        <select name="kind" defaultValue={r.kind} className={`${inputClass} w-auto`}>
                          {RESOLUTION_KINDS.map((k) => (
                            <option key={k} value={k}>
                              {k.toLowerCase()}
                            </option>
                          ))}
                        </select>
                        <Button name="intent" value="save" variant="secondary">
                          Save
                        </Button>
                        <Button name="intent" value="delete" variant="danger">
                          Remove
                        </Button>
                      </div>
                    </form>
                  </details>
                )}

                {!isTrusteeMeeting && r.status !== "PENDING" && (
                  <div className="mt-3 grid grid-cols-3 gap-2 text-center text-sm">
                    <div className="rounded bg-emerald-50 p-2">
                      <div className="text-xs text-emerald-800">For</div>
                      <div className="font-semibold tabular">{r.tally.forPq.toFixed(2)}%</div>
                      <div className="text-xs text-neutral-500">{r.tally.forCount} units</div>
                    </div>
                    <div className="rounded bg-red-50 p-2">
                      <div className="text-xs text-red-800">Against</div>
                      <div className="font-semibold tabular">{r.tally.againstPq.toFixed(2)}%</div>
                      <div className="text-xs text-neutral-500">{r.tally.againstCount} units</div>
                    </div>
                    <div className="rounded bg-neutral-100 p-2">
                      <div className="text-xs text-neutral-700">Abstain</div>
                      <div className="font-semibold tabular">{r.tally.abstainPq.toFixed(2)}%</div>
                      <div className="text-xs text-neutral-500">{r.tally.abstainCount} units</div>
                    </div>
                    <div className="col-span-3 text-left text-xs text-neutral-500">
                      {r.tally.rule} {r.status === "OPEN" && `Currently ${r.tally.passed ? "passing" : "not passing"}.`}
                    </div>
                  </div>
                )}

                {!isTrusteeMeeting && r.status === "OPEN" && (
                  <details className="mt-3" open={meeting.status === "IN_PROGRESS"}>
                    <summary className="cursor-pointer text-sm font-medium text-brand-700">Record votes on behalf of owners</summary>
                    <form action={recordVotes} className="mt-2">
                      {hidden}
                      <input type="hidden" name="resolutionId" value={r.id} />
                      <Table head={["Unit", "Owner", "PQ", "Vote"]}>
                        {register
                          .filter((u) => u.owner)
                          .map((u) => {
                            const existing = r.votes.find((v) => v.unitId === u.unit.id);
                            return (
                              <tr key={u.unit.id}>
                                <Td>{u.unit.label}</Td>
                                <Td>{u.owner?.name}</Td>
                                <Td className="tabular">{u.pq.toFixed(4)}</Td>
                                <Td>
                                  {u.eligible ? (
                                    <select name={`vote_${u.unit.id}`} defaultValue="" className="rounded border border-neutral-300 px-2 py-1 text-sm">
                                      <option value="">{existing ? `${existing.choice.toLowerCase()} (keep)` : "No vote"}</option>
                                      {VOTE_CHOICES.map((c) => (
                                        <option key={c} value={c}>
                                          {c.toLowerCase()}
                                        </option>
                                      ))}
                                    </select>
                                  ) : (
                                    <span className="text-xs text-amber-700">In arrears, may not vote</span>
                                  )}
                                </Td>
                              </tr>
                            );
                          })}
                      </Table>
                      <Button type="submit" className="mt-2">
                        Save votes
                      </Button>
                    </form>
                  </details>
                )}
              </div>
            ))}
            {!closed && (
              <form action={addResolution} className="space-y-2 rounded-lg border border-dashed border-neutral-300 p-3">
                {hidden}
                <div className="text-sm font-medium">Add agenda item / resolution</div>
                <input name="title" required placeholder="e.g. Approve special levy of N$250 000 for roof waterproofing" className={inputClass} />
                <textarea name="description" rows={2} placeholder="Motion wording or background (optional)" className={inputClass} />
                <div className="flex flex-wrap items-center gap-2">
                  <select name="kind" className={`${inputClass} w-auto`} defaultValue="ORDINARY">
                    <option value="ORDINARY">Ordinary resolution</option>
                    <option value="SPECIAL">Special resolution (75% of PQ voting)</option>
                    <option value="UNANIMOUS">Unanimous resolution (all owners)</option>
                  </select>
                  <Button type="submit" variant="secondary">
                    Add
                  </Button>
                </div>
                <p className="text-xs text-neutral-500">Special and unanimous resolution thresholds: confirm with lawyer for your scheme.</p>
              </form>
            )}
          </div>
        </Card>

        <div className="space-y-6">
          <Card title="Meeting details">
            <form action={updateDetails} className="space-y-3">
              {hidden}
              <Field label="Title">
                <input name="title" defaultValue={meeting.title} className={inputClass} disabled={closed} />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Date">
                  <input name="date" type="date" defaultValue={local.slice(0, 10)} className={inputClass} disabled={closed} />
                </Field>
                <Field label="Time">
                  <input name="time" type="time" defaultValue={local.slice(11, 16)} className={inputClass} disabled={closed} />
                </Field>
              </div>
              <Field label="Venue">
                <input name="location" defaultValue={meeting.location ?? ""} className={inputClass} disabled={closed} />
              </Field>
              <Field label="Online link">
                <input name="onlineUrl" defaultValue={meeting.onlineUrl ?? ""} className={inputClass} disabled={closed} />
              </Field>
              {!closed && (
                <Button type="submit" variant="secondary">
                  Save details
                </Button>
              )}
            </form>
          </Card>
          {isTrusteeMeeting && (
            <Card title="Trustees">
              <ul className="space-y-1 text-sm">
                {trustees.map((t) => (
                  <li key={t.id} className="flex justify-between">
                    <span>{t.party.name}</span>
                    <span className="text-neutral-500">{t.role.toLowerCase()}</span>
                  </li>
                ))}
                {trustees.length === 0 && <li className="text-neutral-500">No trustees recorded.</li>}
              </ul>
              <p className="mt-3 text-xs text-neutral-500">
                Trustee decisions are by majority of trustees present. A written resolution signed by at least two trustees is as valid as one passed at a meeting (Rules r23; confirm with lawyer). Record attendance in the minutes.
              </p>
            </Card>
          )}
        </div>
      </div>

      <Card title="Notice" actions={meeting.noticeSentAt ? <Badge tone="green">Sent {fmtDate(meeting.noticeSentAt)}</Badge> : undefined}>
        <div id="notice" className="space-y-3">
          {!meeting.noticeSentAt && !closed && !nCheck.ok && (
            <Notice tone="amber">
              Only {Math.max(0, nCheck.given)} days remain before the meeting. {isTrusteeMeeting ? "Trustee meetings need 7 days' notice." : "General meetings need 14 days' written notice (Rules r52)."} Consider moving the date.
            </Notice>
          )}
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-neutral-50 p-4 font-sans text-sm">{notice}</pre>
          {!closed && (
            <form action={sendNotice} className="flex flex-wrap items-center gap-3">
              {hidden}
              {!nCheck.ok && !meeting.noticeSentAt && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="confirmShort" /> Send anyway (short notice)
                </label>
              )}
              <Button type="submit">{meeting.noticeSentAt ? "Send again" : `Send to all ${isTrusteeMeeting ? "trustees" : "owners"}`}</Button>
              <span className="text-xs text-neutral-500">Queues one email per {isTrusteeMeeting ? "trustee" : "owner"} in Messages.</span>
            </form>
          )}
        </div>
      </Card>

      {!isTrusteeMeeting && (
        <Card title="Attendance register">
          <div id="register">
            {meeting.status === "DRAFT" || meeting.status === "NOTICE_SENT" ? (
              <p className="mb-3 text-sm text-neutral-600">Proxies received before the meeting can be captured now. Start the meeting to mark owners present.</p>
            ) : null}
            <Table head={["Unit", "Owner", "PQ %", "Balance", "Present", "Proxy"]} empty="No units in this scheme.">
              {register.map((r) => (
                <tr key={r.unit.id} className={r.attendance?.present || r.attendance?.proxyPartyId ? "bg-emerald-50/40" : ""}>
                  <Td className="font-medium">{r.unit.label}</Td>
                  <Td>{r.owner?.name ?? <span className="text-neutral-400">No owner</span>}</Td>
                  <Td className="tabular">{r.pq.toFixed(4)}</Td>
                  <Td>
                    <Money cents={r.balanceCents} className={r.eligible ? "" : "text-amber-700"} />
                    {!r.eligible && <div className="text-xs text-amber-700">May not vote</div>}
                  </Td>
                  <Td>
                    {r.owner && meeting.status === "IN_PROGRESS" ? (
                      <form action={markAttendance}>
                        {hidden}
                        <input type="hidden" name="unitId" value={r.unit.id} />
                        <input type="hidden" name="present" value={r.attendance?.present ? "0" : "1"} />
                        <Button variant={r.attendance?.present ? "primary" : "secondary"} className="px-2 py-1">
                          {r.attendance?.present ? "Present ✓" : "Mark present"}
                        </Button>
                      </form>
                    ) : r.attendance?.present ? (
                      "Yes"
                    ) : (
                      ""
                    )}
                  </Td>
                  <Td>
                    {r.attendance?.proxyPartyId ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm">{r.attendance.proxy?.name}</span>
                        {!closed && (
                          <form action={recordProxy}>
                            {hidden}
                            <input type="hidden" name="unitId" value={r.unit.id} />
                            <input type="hidden" name="clear" value="1" />
                            <button className="text-xs text-red-700 hover:underline">Remove</button>
                          </form>
                        )}
                      </div>
                    ) : r.owner && !closed ? (
                      <details>
                        <summary className="cursor-pointer text-xs text-brand-700">Add proxy</summary>
                        <form action={recordProxy} className="mt-2 space-y-2">
                          {hidden}
                          <input type="hidden" name="unitId" value={r.unit.id} />
                          <select name="holder" className="w-full rounded border border-neutral-300 px-2 py-1 text-sm" defaultValue="">
                            <option value="">Someone else (type name)</option>
                            {proxyChoices
                              .filter((p) => p.id !== r.owner?.id)
                              .map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}
                                </option>
                              ))}
                          </select>
                          <input name="holderName" placeholder="Proxy holder's name" className="w-full rounded border border-neutral-300 px-2 py-1 text-sm" />
                          <label className="flex items-center gap-1 text-xs">
                            <input type="checkbox" name="inWriting" /> Signed written proxy received
                          </label>
                          <Button className="px-2 py-1">Save proxy</Button>
                        </form>
                      </details>
                    ) : null}
                  </Td>
                </tr>
              ))}
            </Table>
            <p className="mt-3 text-xs text-neutral-500">
              Quorum counts owners entitled to vote, present or by proxy, weighted by participation quota (Rules r55). Owners in arrears may not vote (r62). The managing agent may not hold a proxy (r65). Confirm with lawyer.
            </p>
          </div>
        </Card>
      )}

      <Card title="Minutes" actions={meeting.minutesApprovedAt ? <Badge tone="green">Approved {fmtDate(meeting.minutesApprovedAt)}</Badge> : meeting.minutes ? <Badge tone="amber">Awaiting approval</Badge> : undefined}>
        <div id="minutes" className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <form action={saveMinutes} className="space-y-3 lg:col-span-2">
            {hidden}
            <textarea name="minutes" defaultValue={meeting.minutes ?? ""} rows={18} className={`${inputClass} font-mono text-xs`} placeholder="Minutes will appear here. Use the draft button, then edit." />
            <div className="flex flex-wrap gap-2">
              <Button name="intent" value="save" variant="secondary">
                Save minutes
              </Button>
              {closed && !meeting.minutesApprovedAt && meeting.minutes && (
                <Button name="intent" value="approve">
                  Approve and file in minute book
                </Button>
              )}
            </div>
            <p className="text-xs text-neutral-500">Minutes are kept in the minute book and signed by the chairperson (Rules r32). Editing approved minutes clears the approval.</p>
          </form>
          <form action={saveMinutes} className="space-y-3">
            {hidden}
            <Field label="Your notes for the draft" hint="Discussion points, questions raised, actions. Attendance, quorum and voting results are added automatically.">
              <textarea name="notes" rows={8} className={inputClass} placeholder="e.g. Owners asked about the gate motor. Agent to get 3 quotes." />
            </Field>
            <Button name="intent" value="draft" variant="secondary">
              {aiAvailable() ? "AI draft" : "Draft from template"}
            </Button>
            <p className="text-xs text-neutral-500">
              {aiAvailable() ? "AI polishes a structured draft built from the meeting record. A person must review and approve it." : "No AI key configured: the draft uses a standard template."} Replaces the current text.
            </p>
          </form>
        </div>
      </Card>
    </div>
  );
}

function QuorumTile({ quorum }: { quorum: { pct: number; thresholdPct: number; met: boolean; shortPq: number } }) {
  const width = Math.min(100, quorum.pct);
  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-neutral-500">Quorum</div>
      <div className={`mt-1 text-2xl font-semibold tabular ${quorum.met ? "text-emerald-700" : "text-amber-700"}`}>{quorum.pct.toFixed(1)}%</div>
      <div className="relative mt-2 h-2 rounded bg-neutral-100" aria-hidden>
        <div className={`h-2 rounded ${quorum.met ? "bg-emerald-500" : "bg-amber-500"}`} style={{ width: `${width}%` }} />
        <div className="absolute -top-1 h-4 w-0.5 bg-neutral-700" style={{ left: `${quorum.thresholdPct}%` }} />
      </div>
      <div className="mt-1 text-xs text-neutral-500">
        {quorum.met ? "Quorum present" : `Need ${quorum.thresholdPct}% (${quorum.shortPq.toFixed(2)}% PQ short)`}
      </div>
    </div>
  );
}
