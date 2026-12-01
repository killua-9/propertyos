import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, requirePortalUser } from "@/lib/auth";
import { unitBalance } from "@/lib/ledger";
import { castVote, managingAgentPartyIds, MEETING_TYPE_LABEL, renderNotice, setProxy, tallyVotes, voterEligibility } from "@/lib/meetings";
import { meetingVisibleTo, portalMeetingProperties, viewerUnits } from "@/lib/meetings-portal";
import { Badge, Button, Card, fmtDate, Money, Notice, StatusBadge } from "@/components/ui";

/** Load a meeting the viewer may see, plus the units they own in that scheme. */
async function portalMeeting(meetingId: string) {
  const v = await requirePortalUser();
  const meeting = await db.meeting.findUnique({ where: { id: meetingId }, include: { property: true } });
  const access = await portalMeetingProperties(v);
  if (!meeting || !meetingVisibleTo(meeting, access)) redirect("/portal/meetings");
  const units = await viewerUnits(v, meeting.propertyId);
  return { v, meeting, units };
}

function back(meetingId: string, msg: string, tone: "ok" | "error" = "ok") {
  revalidatePath(`/portal/meetings/${meetingId}`);
  redirect(`/portal/meetings/${meetingId}?${tone}=${encodeURIComponent(msg)}`);
}

async function submitProxy(formData: FormData) {
  "use server";
  const meetingId = String(formData.get("meetingId"));
  const { v, meeting, units } = await portalMeeting(meetingId);
  const unitId = String(formData.get("unitId"));
  if (!units.some((u) => u.id === unitId)) back(meetingId, "You can only give a proxy for your own unit.", "error");
  if (meeting.type === "TRUSTEE") back(meetingId, "Proxies apply to general meetings only.", "error");
  let error: string | null = null;
  try {
    if (formData.get("clear") === "1") {
      await setProxy(meetingId, unitId, null);
    } else {
      if (formData.get("confirm") !== "on") throw new Error("Please confirm the proxy instruction.");
      const holder = String(formData.get("holder") || "");
      const name = String(formData.get("holderName") || "").trim();
      const email = String(formData.get("holderEmail") || "").trim();
      if (holder) {
        // Only owners in the same scheme can be picked from the list.
        const ok = await db.ownership.findFirst({ where: { partyId: holder, endDate: null, unit: { propertyId: meeting.propertyId } } });
        if (!ok) throw new Error("Choose an owner from the list, or type the person's name.");
      }
      await setProxy(meetingId, unitId, holder ? { partyId: holder } : { name, email });
    }
    await audit(meeting.property.orgId, v.user.id, "portal.proxy", "Attendance", unitId, { meetingId, clear: formData.get("clear") === "1" });
  } catch (e) {
    error = e instanceof Error ? e.message : "Could not save the proxy";
  }
  if (error) back(meetingId, error, "error");
  back(meetingId, formData.get("clear") === "1" ? "Proxy withdrawn." : "Proxy recorded. Your proxy can attend and vote for you.");
}

async function submitVote(formData: FormData) {
  "use server";
  const meetingId = String(formData.get("meetingId"));
  const { v, meeting, units } = await portalMeeting(meetingId);
  const resolutionId = String(formData.get("resolutionId"));
  const choice = String(formData.get("choice"));
  const resolution = await db.resolution.findFirst({ where: { id: resolutionId, meetingId } });
  if (!resolution || meeting.type === "TRUSTEE") back(meetingId, "This resolution is not open for e-voting.", "error");
  const errors: string[] = [];
  let n = 0;
  for (const u of units) {
    try {
      await castVote(resolutionId, u.id, choice);
      n++;
    } catch (e) {
      errors.push(`${u.label}: ${e instanceof Error ? e.message : "could not vote"}`);
    }
  }
  await audit(meeting.property.orgId, v.user.id, "portal.vote", "Resolution", resolutionId, { choice, units: n });
  if (errors.length) back(meetingId, `${n ? `Vote recorded for ${n} unit(s). ` : ""}${errors.join(" ")}`, "error");
  back(meetingId, `Your vote (${choice.toLowerCase()}) was recorded for ${n} unit${n === 1 ? "" : "s"}. You can change it while voting is open.`);
}

export default async function PortalMeetingPage({ params, searchParams }: { params: Promise<{ meetingId: string }>; searchParams: Promise<{ ok?: string; error?: string }> }) {
  const { meetingId } = await params;
  const { ok, error } = await searchParams;
  const { v, meeting, units } = await portalMeeting(meetingId);
  const isTrustee = v.trusteePropertyIds.includes(meeting.propertyId);
  const general = meeting.type !== "TRUSTEE";
  const closed = meeting.status === "CLOSED";
  const [resolutions, attendances, owners, agentIds, allUnits] = await Promise.all([
    db.resolution.findMany({ where: { meetingId }, orderBy: { order: "asc" }, include: { votes: true } }),
    db.attendance.findMany({ where: { meetingId, unitId: { in: units.map((u) => u.id) } }, include: { proxy: true } }),
    db.party.findMany({ where: { ownerships: { some: { endDate: null, unit: { propertyId: meeting.propertyId } } } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    managingAgentPartyIds(meeting.property.orgId),
    db.unit.findMany({ where: { propertyId: meeting.propertyId }, select: { participationQuota: true, ownerships: { where: { endDate: null }, select: { id: true }, take: 1 } } }),
  ]);
  const balances = await Promise.all(units.map((u) => unitBalance(u.id, meeting.scheduledAt)));
  const myUnits = units.map((u, i) => ({ unit: u, balance: balances[i], ...voterEligibility(balances[i]), attendance: attendances.find((a) => a.unitId === u.id) ?? null }));
  const eligibleUnits = myUnits.filter((u) => u.eligible);
  const totalPq = allUnits.reduce((s, u) => s + u.participationQuota, 0);
  const totalUnits = allUnits.filter((u) => u.ownerships.length).length;
  const myPartyIds = new Set(v.partyIds);
  const proxyChoices = owners.filter((o) => !myPartyIds.has(o.id) && !agentIds.has(o.id));
  const notice = renderNotice({
    propertyName: meeting.property.name,
    schemeNumber: meeting.property.schemeNumber,
    type: meeting.type,
    title: meeting.title,
    scheduledAt: meeting.scheduledAt,
    location: meeting.location,
    onlineUrl: meeting.onlineUrl,
    resolutions,
  });
  const showMinutes = meeting.minutes && (meeting.minutesApprovedAt || isTrustee);

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <Link href="/portal/meetings" className="text-sm text-brand-700 hover:underline">
          ← All meetings
        </Link>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">{meeting.title}</h1>
        <p className="mt-1 text-sm text-neutral-600">
          {meeting.property.name} · {MEETING_TYPE_LABEL[meeting.type]} ·{" "}
          {meeting.scheduledAt.toLocaleString("en-NA", { dateStyle: "full", timeStyle: "short", timeZone: "Africa/Windhoek" })}
        </p>
        <p className="text-sm text-neutral-600">
          {meeting.location}
          {meeting.onlineUrl && (
            <>
              {meeting.location ? " · " : ""}
              <a href={meeting.onlineUrl} className="text-brand-700 hover:underline" rel="noopener noreferrer" target="_blank">
                Join online
              </a>
            </>
          )}
        </p>
        <div className="mt-2">
          <StatusBadge status={meeting.status} />
        </div>
      </div>

      {ok && <Notice tone="green">{ok}</Notice>}
      {error && <Notice tone="red">{error}</Notice>}

      {general && myUnits.length > 0 && (
        <Card title="Your units">
          <ul className="divide-y divide-neutral-100">
            {myUnits.map((u) => (
              <li key={u.unit.id} className="py-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium">{u.unit.label}</span> <span className="text-neutral-500">· {u.unit.participationQuota.toFixed(4)}% participation quota</span>
                  </div>
                  {u.eligible ? <Badge tone="green">May vote</Badge> : <Badge tone="red">Cannot vote</Badge>}
                </div>
                {!u.eligible && (
                  <Notice tone="amber">
                    Your levy account shows <Money cents={u.balance} /> outstanding. Owners in arrears on the meeting date may not vote (Sectional Titles Rules r62). Pay the arrears before the meeting to restore your vote.
                  </Notice>
                )}
                <div className="mt-2">
                  {u.attendance?.proxyPartyId ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <span>
                        Proxy: <span className="font-medium">{u.attendance.proxy?.name}</span>
                      </span>
                      {!closed && (
                        <form action={submitProxy}>
                          <input type="hidden" name="meetingId" value={meetingId} />
                          <input type="hidden" name="unitId" value={u.unit.id} />
                          <input type="hidden" name="clear" value="1" />
                          <button className="text-xs text-red-700 hover:underline">Withdraw proxy</button>
                        </form>
                      )}
                    </div>
                  ) : !closed ? (
                    <details>
                      <summary className="cursor-pointer text-sm text-brand-700">Can&apos;t attend? Give a proxy</summary>
                      <form action={submitProxy} className="mt-2 space-y-2 rounded-lg bg-neutral-50 p-3">
                        <input type="hidden" name="meetingId" value={meetingId} />
                        <input type="hidden" name="unitId" value={u.unit.id} />
                        <label className="block text-xs font-medium">
                          Another owner
                          <select name="holder" defaultValue="" className="mt-1 block w-full rounded border border-neutral-300 bg-white px-2 py-2 text-sm">
                            <option value="">Someone else (type their name below)</option>
                            {proxyChoices.map((o) => (
                              <option key={o.id} value={o.id}>
                                {o.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <input name="holderName" placeholder="Person's full name" className="rounded border border-neutral-300 px-2 py-2 text-sm" />
                          <input name="holderEmail" type="email" placeholder="Their email (optional)" className="rounded border border-neutral-300 px-2 py-2 text-sm" />
                        </div>
                        <label className="flex items-start gap-2 text-xs">
                          <input type="checkbox" name="confirm" className="mt-0.5" /> I appoint this person in writing as my proxy to attend, speak and vote for {u.unit.label} at this meeting.
                        </label>
                        <p className="text-xs text-neutral-500">The managing agent may not hold a proxy (Rules r65).</p>
                        <Button className="px-3 py-1">Submit proxy</Button>
                      </form>
                    </details>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {resolutions.length > 0 && (
        <Card title={general ? "Agenda and voting" : "Agenda"}>
          <ol className="space-y-4">
            {resolutions.map((r, i) => {
              const tally = tallyVotes(r.votes, r.kind, { totalPq, totalUnits });
              const myVotes = r.votes.filter((x) => units.some((u) => u.id === x.unitId));
              return (
                <li key={r.id} className="rounded-lg border border-neutral-200 p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="font-medium">
                        {i + 1}. {r.title}
                      </div>
                      {r.description && <div className="text-sm text-neutral-600">{r.description}</div>}
                    </div>
                    <div className="flex gap-1">
                      {r.kind !== "ORDINARY" && <Badge tone="blue">{r.kind.toLowerCase()}</Badge>}
                      <StatusBadge status={r.status} />
                    </div>
                  </div>
                  {myVotes.length > 0 && <div className="mt-2 text-xs text-neutral-600">Your vote: {myVotes.map((x) => x.choice.toLowerCase()).join(", ")}</div>}
                  {general && r.status === "OPEN" && (
                    eligibleUnits.length > 0 ? (
                      <form action={submitVote} className="mt-3 flex flex-wrap items-center gap-2">
                        <input type="hidden" name="meetingId" value={meetingId} />
                        <input type="hidden" name="resolutionId" value={r.id} />
                        <span className="text-sm">Vote ({eligibleUnits.reduce((s, u) => s + u.unit.participationQuota, 0).toFixed(4)}% PQ):</span>
                        <Button name="choice" value="FOR" className="px-3 py-1">
                          For
                        </Button>
                        <Button name="choice" value="AGAINST" variant="secondary" className="px-3 py-1">
                          Against
                        </Button>
                        <Button name="choice" value="ABSTAIN" variant="secondary" className="px-3 py-1">
                          Abstain
                        </Button>
                      </form>
                    ) : myUnits.length > 0 ? (
                      <p className="mt-2 text-sm text-amber-700">Voting is open, but you cannot vote while your levy account is in arrears (Rules r62).</p>
                    ) : null
                  )}
                  {(r.status === "PASSED" || r.status === "FAILED") && general && (
                    <div className="mt-2 text-xs text-neutral-600">
                      Result: for {tally.forPq.toFixed(2)}% PQ, against {tally.againstPq.toFixed(2)}% PQ, abstain {tally.abstainPq.toFixed(2)}% PQ.
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          {general && <p className="mt-3 text-xs text-neutral-500">Votes are weighted by participation quota (Rules r61). Special resolutions need 75% of the PQ voting (confirm with lawyer).</p>}
        </Card>
      )}

      {(meeting.noticeSentAt || isTrustee) && (
        <Card title="Notice" actions={meeting.noticeSentAt ? <span className="text-xs text-neutral-500">Sent {fmtDate(meeting.noticeSentAt)}</span> : <Badge>Draft, not yet sent</Badge>}>
          <pre className="whitespace-pre-wrap font-sans text-sm">{notice}</pre>
        </Card>
      )}

      {showMinutes ? (
        <Card title="Minutes" actions={meeting.minutesApprovedAt ? <Badge tone="green">Approved {fmtDate(meeting.minutesApprovedAt)}</Badge> : <Badge tone="amber">Draft (trustees only)</Badge>}>
          <pre className="whitespace-pre-wrap font-sans text-sm">{meeting.minutes}</pre>
        </Card>
      ) : closed ? (
        <Card title="Minutes">
          <p className="text-sm text-neutral-500">The minutes are being prepared and will appear here once approved.</p>
        </Card>
      ) : null}
    </div>
  );
}
