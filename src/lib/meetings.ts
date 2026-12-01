/**
 * Body corporate meetings: notices, quorum, voting eligibility, proxies and PQ-weighted polls.
 *
 * Based on the Namibian Sectional Titles Rules (GN 224/2014). The legal thresholds encoded here
 * are our reading of the Rules and must be confirmed by a Namibian property lawyer before go-live:
 * - AGM within 4 months of financial year-end (r49, r54)
 * - 14 days' written notice for general meetings (r52); trustee meetings 7 days (internal policy)
 * - Quorum (r55): 50% of votes (<= 10 sections), 35% (11-49), 20% (50+), measured by PQ for polls
 * - Owners in arrears may not vote (r62)
 * - Proxies in writing; the managing agent may not hold a proxy (r65)
 * - Polls weighted by participation quota (r61)
 * - Trustees: at least 2, majority must be owners; written resolution signed by >= 2 trustees (r23)
 * - Special resolution: 75% of PQ of those voting (confirm with lawyer); unanimous = all owners
 */
import { db } from "./db";
import { unitBalance } from "./ledger";

export type MeetingType = "AGM" | "SGM" | "TRUSTEE";
export type ResolutionKind = "ORDINARY" | "SPECIAL" | "UNANIMOUS";
export type VoteChoice = "FOR" | "AGAINST" | "ABSTAIN";

export const MEETING_TYPES: MeetingType[] = ["AGM", "SGM", "TRUSTEE"];
export const RESOLUTION_KINDS: ResolutionKind[] = ["ORDINARY", "SPECIAL", "UNANIMOUS"];
export const VOTE_CHOICES: VoteChoice[] = ["FOR", "AGAINST", "ABSTAIN"];

export const MEETING_TYPE_LABEL: Record<string, string> = {
  AGM: "Annual general meeting",
  SGM: "Special general meeting",
  TRUSTEE: "Trustee meeting",
};

/** Default arrears grace: balances below N$1.00 are ignored for voting purposes. */
export const DEFAULT_ARREARS_GRACE_CENTS = 100;

/** Special resolutions: share of PQ voting (for + against) that must vote in favour. */
export const SPECIAL_RESOLUTION_PCT = 75;

const DAY = 86_400_000;

// ---------- Notice ----------

/** Clear days of written notice required before a meeting. */
export function noticeDays(type: string): number {
  return type === "TRUSTEE" ? 7 : 14;
}

/** Latest moment the notice may be sent to still give the full notice period. */
export function noticeDeadline(type: string, scheduledAt: Date): Date {
  return new Date(scheduledAt.getTime() - noticeDays(type) * DAY);
}

/** Whole days of notice given if sent at `sentAt` (floor). */
export function noticeDaysGiven(scheduledAt: Date, sentAt: Date): number {
  return Math.floor((scheduledAt.getTime() - sentAt.getTime()) / DAY);
}

/** Notice check: how many days short (0 = compliant). */
export function noticeCheck(type: string, scheduledAt: Date, sentAt: Date) {
  const required = noticeDays(type);
  const given = noticeDaysGiven(scheduledAt, sentAt);
  return { required, given, ok: given >= required, shortBy: Math.max(0, required - given), deadline: noticeDeadline(type, scheduledAt) };
}

/** Last day of the given month (1-12) in UTC, at noon to avoid timezone slips. */
function lastDayOfMonth(year: number, month1: number) {
  return new Date(Date.UTC(year, month1, 0, 12));
}

/**
 * The date by which the AGM for the most recent financial year must be held:
 * 4 months after the last year-end on or before `from` (r49, r54).
 */
export function agmDueDate(financialYearEndMonth: number, from: Date = new Date()) {
  let y = from.getUTCFullYear();
  let ye = lastDayOfMonth(y, financialYearEndMonth);
  if (ye > from) {
    y -= 1;
    ye = lastDayOfMonth(y, financialYearEndMonth);
  }
  const m = financialYearEndMonth + 4;
  const due = lastDayOfMonth(y + Math.floor((m - 1) / 12), ((m - 1) % 12) + 1);
  return { yearEnd: ye, due };
}

// ---------- Quorum ----------

/** Quorum threshold in percent of votes (PQ) by number of sections (r55). */
export function quorumThresholdPct(sectionCount: number): number {
  if (sectionCount <= 10) return 50;
  if (sectionCount < 50) return 35;
  return 20;
}

export type AttendanceInput = {
  unitId: string;
  pq: number;
  present: boolean;
  proxyPartyId?: string | null;
  eligible?: boolean; // defaults to true
};

/**
 * Quorum from the attendance register: units represented in person or by proxy, weighted by PQ.
 * Units whose owners may not vote (arrears) do not count towards quorum by default
 * (persons "entitled to vote", r55: confirm with lawyer).
 */
export function checkQuorum(
  units: AttendanceInput[],
  opts: { sectionCount?: number; totalPq?: number; countIneligible?: boolean } = {},
) {
  const sectionCount = opts.sectionCount ?? units.length;
  const totalPq = opts.totalPq ?? units.reduce((s, u) => s + u.pq, 0);
  const thresholdPct = quorumThresholdPct(sectionCount);
  let representedPq = 0;
  let inPerson = 0;
  let byProxy = 0;
  for (const u of units) {
    if (u.eligible === false && !opts.countIneligible) continue;
    if (u.present) {
      representedPq += u.pq;
      inPerson++;
    } else if (u.proxyPartyId) {
      representedPq += u.pq;
      byProxy++;
    }
  }
  const pct = totalPq > 0 ? (representedPq / totalPq) * 100 : 0;
  return {
    sectionCount,
    totalPq,
    representedPq,
    pct,
    thresholdPct,
    met: totalPq > 0 && pct + 1e-9 >= thresholdPct,
    inPerson,
    byProxy,
    shortPq: Math.max(0, (thresholdPct / 100) * totalPq - representedPq),
  };
}

// ---------- Eligibility ----------

/** Owners in arrears may not vote (r62). Balances under the grace amount are ignored. */
export function voterEligibility(balanceCents: number, graceCents: number = DEFAULT_ARREARS_GRACE_CENTS) {
  if (balanceCents >= graceCents && balanceCents > 0) {
    return { eligible: false as const, reason: "Levies in arrears: owners in arrears may not vote (Rules r62)." };
  }
  return { eligible: true as const, reason: null };
}

// ---------- Proxy ----------

/**
 * A proxy must be in writing and the managing agent may not hold one (r65).
 * Owners cannot nominate themselves.
 */
export function validateProxy(p: { ownerPartyId: string; holderPartyId?: string | null; holderName?: string | null; holderIsManagingAgent: boolean; inWriting?: boolean }) {
  if (!p.holderPartyId && !p.holderName?.trim()) return { ok: false as const, error: "Choose who will hold the proxy." };
  if (p.holderPartyId && p.holderPartyId === p.ownerPartyId) return { ok: false as const, error: "An owner cannot be their own proxy." };
  if (p.holderIsManagingAgent) return { ok: false as const, error: "The managing agent may not hold a proxy (Rules r65)." };
  if (p.inWriting === false) return { ok: false as const, error: "A proxy must be given in writing (Rules r65)." };
  return { ok: true as const, error: null };
}

// ---------- Voting ----------

export type VoteInput = { choice: string; weight: number };

/**
 * Tally a poll weighted by participation quota (r61).
 * - ORDINARY: passes if PQ for > PQ against (abstentions ignored)
 * - SPECIAL: passes if PQ for >= 75% of PQ voting for or against (confirm with lawyer)
 * - UNANIMOUS: passes only if every owner (all `totalUnits`) voted FOR
 */
export function tallyVotes(votes: VoteInput[], kind: string, opts: { totalPq?: number; totalUnits?: number } = {}) {
  let forPq = 0,
    againstPq = 0,
    abstainPq = 0,
    forCount = 0,
    againstCount = 0,
    abstainCount = 0;
  for (const v of votes) {
    if (v.choice === "FOR") {
      forPq += v.weight;
      forCount++;
    } else if (v.choice === "AGAINST") {
      againstPq += v.weight;
      againstCount++;
    } else {
      abstainPq += v.weight;
      abstainCount++;
    }
  }
  const votingPq = forPq + againstPq;
  const forPctOfVoting = votingPq > 0 ? (forPq / votingPq) * 100 : 0;
  const totalPq = opts.totalPq ?? 0;
  let passed: boolean;
  let rule: string;
  if (kind === "SPECIAL") {
    passed = votingPq > 0 && forPctOfVoting + 1e-9 >= SPECIAL_RESOLUTION_PCT;
    rule = `At least ${SPECIAL_RESOLUTION_PCT}% of PQ voting must be in favour (confirm with lawyer).`;
  } else if (kind === "UNANIMOUS") {
    const totalUnits = opts.totalUnits ?? votes.length;
    passed = totalUnits > 0 && forCount === totalUnits && againstCount === 0;
    rule = "Every owner must vote in favour.";
  } else {
    passed = forPq > againstPq;
    rule = "More PQ in favour than against (simple majority of votes cast).";
  }
  return {
    forPq,
    againstPq,
    abstainPq,
    forCount,
    againstCount,
    abstainCount,
    votingPq,
    forPctOfVoting,
    forPctOfTotal: totalPq > 0 ? (forPq / totalPq) * 100 : 0,
    passed,
    rule,
  };
}

// ---------- Trustees ----------

/** At least two trustees, and a majority must be owners (r23 area; confirm with lawyer). */
export function checkTrusteeComposition(trustees: { isOwner: boolean }[]) {
  const issues: string[] = [];
  if (trustees.length < 2) issues.push("The Rules require at least two trustees.");
  const owners = trustees.filter((t) => t.isOwner).length;
  if (trustees.length > 0 && owners * 2 <= trustees.length) issues.push("A majority of trustees must be owners.");
  return { ok: issues.length === 0, issues, owners, total: trustees.length };
}

/** A written trustee resolution is valid when signed by at least two trustees (r23). */
export function writtenResolutionValid(signatureCount: number) {
  return signatureCount >= 2;
}

/** Default agenda for an AGM (r54). */
export const DEFAULT_AGM_AGENDA: { title: string; description: string; kind: ResolutionKind }[] = [
  { title: "Confirm the minutes of the previous general meeting", description: "Minutes to be signed by the chairperson and filed in the minute book (r32).", kind: "ORDINARY" },
  { title: "Receive and approve the audited financial statements", description: "Annual financial statements for the year just ended (r37-r38).", kind: "ORDINARY" },
  { title: "Approve the budget (estimate of income and expenditure)", description: "Levies for the new financial year are based on this budget (r34).", kind: "ORDINARY" },
  { title: "Appoint the auditor", description: "Appointment of an auditor (or accounting officer for small schemes) for the new year (r38).", kind: "ORDINARY" },
  { title: "Elect trustees", description: "At least two trustees, the majority of whom must be owners.", kind: "ORDINARY" },
  { title: "Review insurance cover and replacement value", description: "Buildings insured at replacement value; public liability and fidelity cover (r27).", kind: "ORDINARY" },
];

// ---------- Notice text ----------

export function renderNotice(input: {
  propertyName: string;
  schemeNumber?: string | null;
  type: string;
  title: string;
  scheduledAt: Date;
  location?: string | null;
  onlineUrl?: string | null;
  resolutions: { order: number; title: string; description?: string | null; kind: string }[];
  agentName?: string;
}) {
  const when = input.scheduledAt.toLocaleString("en-NA", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Africa/Windhoek",
  });
  const lines: string[] = [];
  lines.push(`NOTICE OF ${(MEETING_TYPE_LABEL[input.type] ?? "meeting").toUpperCase()}`);
  lines.push(`${input.propertyName}${input.schemeNumber ? ` (Scheme ${input.schemeNumber})` : ""}`);
  lines.push("");
  lines.push(`Notice is given that the ${input.title} will be held on ${when}.`);
  if (input.location) lines.push(`Venue: ${input.location}`);
  if (input.onlineUrl) lines.push(`Online: ${input.onlineUrl}`);
  lines.push("");
  lines.push("AGENDA");
  lines.push("1. Welcome, attendance and confirmation of quorum");
  input.resolutions.forEach((r, i) => {
    lines.push(`${i + 2}. ${r.title}${r.kind !== "ORDINARY" ? ` (${r.kind.toLowerCase()} resolution)` : ""}`);
    if (r.description) lines.push(`   ${r.description}`);
  });
  lines.push(`${input.resolutions.length + 2}. General`);
  lines.push("");
  if (input.type !== "TRUSTEE") {
    lines.push("VOTING");
    lines.push("Votes on a poll are counted by participation quota. Owners whose levies are in arrears on the meeting date may not vote.");
    lines.push("You can vote in person, by written proxy, or electronically through the owner portal when voting is open.");
    lines.push("");
    lines.push("PROXY FORM");
    lines.push(`I, ______________________, owner of unit/section ______ in ${input.propertyName},`);
    lines.push("appoint ______________________ (or failing them, the chairperson of the meeting)");
    lines.push(`as my proxy to attend, speak and vote on my behalf at the ${input.title}.`);
    lines.push("The managing agent may not act as a proxy.");
    lines.push("");
    lines.push("Signed: ______________________   Date: ____________");
    lines.push("Return the signed form to the managing agent before the meeting, or submit your proxy in the owner portal.");
    lines.push("");
  }
  lines.push(`Issued by ${input.agentName ?? "the managing agent"} on behalf of the trustees.`);
  return lines.join("\n");
}

// ---------- Minutes ----------

export type MinutesInput = {
  propertyName: string;
  schemeNumber?: string | null;
  type: string;
  title: string;
  scheduledAt: Date;
  location?: string | null;
  quorum: { pct: number; thresholdPct: number; met: boolean; inPerson: number; byProxy: number } | null;
  attendees: { unit: string; owner: string; pq: number; mode: "present" | "proxy"; proxyName?: string | null }[];
  resolutions: { order: number; title: string; kind: string; status: string; forPq: number; againstPq: number; abstainPq: number }[];
  notes?: string | null;
};

/** Deterministic minutes template, used when no AI provider is configured. */
export function minutesTemplate(m: MinutesInput) {
  const date = m.scheduledAt.toLocaleDateString("en-NA", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Windhoek" });
  const out: string[] = [];
  out.push(`MINUTES OF THE ${m.title.toUpperCase()}`);
  out.push(`${m.propertyName}${m.schemeNumber ? ` (Scheme ${m.schemeNumber})` : ""}`);
  out.push(`Held on ${date}${m.location ? ` at ${m.location}` : ""}.`);
  out.push("");
  out.push("1. ATTENDANCE AND QUORUM");
  if (m.attendees.length === 0) out.push("No attendance was recorded.");
  for (const a of m.attendees) {
    out.push(`- ${a.unit}: ${a.owner} (${a.pq.toFixed(4)}% PQ)${a.mode === "proxy" ? `, represented by proxy ${a.proxyName ?? ""}`.trimEnd() : ", present"}`);
  }
  if (m.quorum) {
    out.push(
      `Owners holding ${m.quorum.pct.toFixed(2)}% of participation quotas were represented (${m.quorum.inPerson} in person, ${m.quorum.byProxy} by proxy). ` +
        `The quorum requirement is ${m.quorum.thresholdPct}% (Rules r55). The quorum was ${m.quorum.met ? "present" : "NOT present"}.`,
    );
  }
  out.push("");
  out.push("2. RESOLUTIONS");
  if (m.resolutions.length === 0) out.push("No resolutions were tabled.");
  m.resolutions.forEach((r, i) => {
    const result = r.status === "PASSED" ? "CARRIED" : r.status === "FAILED" ? "NOT CARRIED" : "not put to the vote";
    out.push(`2.${i + 1} ${r.title}${r.kind !== "ORDINARY" ? ` (${r.kind.toLowerCase()} resolution)` : ""}`);
    if (r.status === "PASSED" || r.status === "FAILED") {
      out.push(`   For ${r.forPq.toFixed(4)}% PQ, against ${r.againstPq.toFixed(4)}% PQ, abstain ${r.abstainPq.toFixed(4)}% PQ. Resolution ${result}.`);
    } else {
      out.push(`   Resolution ${result}.`);
    }
  });
  out.push("");
  if (m.notes?.trim()) {
    out.push("3. DISCUSSION AND GENERAL");
    out.push(m.notes.trim());
    out.push("");
  }
  out.push("There being no further business, the meeting was closed.");
  out.push("");
  out.push("Signed as a true record: ______________________ (Chairperson)   Date: ____________");
  return out.join("\n");
}

// =====================================================================
// Database functions
// =====================================================================

/** Party ids that represent the managing agency: any party linked to a staff login of the org. */
export async function managingAgentPartyIds(orgId: string) {
  const parties = await db.party.findMany({
    where: { orgId, user: { memberships: { some: { orgId } } } },
    select: { id: true },
  });
  return new Set(parties.map((p) => p.id));
}

/** Units of a property with current owner, PQ, balance at meeting date and voting eligibility. */
export async function meetingUnits(propertyId: string, asOf: Date, graceCents = DEFAULT_ARREARS_GRACE_CENTS) {
  const units = await db.unit.findMany({
    where: { propertyId },
    orderBy: [{ sectionNumber: "asc" }, { label: "asc" }],
    include: { ownerships: { where: { endDate: null }, include: { party: true }, orderBy: { startDate: "desc" } } },
  });
  return Promise.all(
    units.map(async (u) => {
      const balanceCents = await unitBalance(u.id, asOf);
      const elig = voterEligibility(balanceCents, graceCents);
      return { unit: u, owner: u.ownerships[0]?.party ?? null, pq: u.participationQuota, balanceCents, ...elig };
    }),
  );
}

/** Full meeting picture: units, attendance, quorum, resolutions with tallies. */
export async function meetingContext(meetingId: string) {
  const meeting = await db.meeting.findUniqueOrThrow({
    where: { id: meetingId },
    include: {
      property: true,
      resolutions: { orderBy: { order: "asc" }, include: { votes: true } },
      attendances: { include: { party: true, proxy: true } },
    },
  });
  const units = await meetingUnits(meeting.propertyId, meeting.scheduledAt);
  const attByUnit = new Map(meeting.attendances.map((a) => [a.unitId, a]));
  const totalPq = units.reduce((s, u) => s + u.pq, 0);
  const register = units.map((u) => ({ ...u, attendance: attByUnit.get(u.unit.id) ?? null }));
  const quorum = checkQuorum(
    register.map((r) => ({ unitId: r.unit.id, pq: r.pq, present: r.attendance?.present ?? false, proxyPartyId: r.attendance?.proxyPartyId, eligible: r.eligible })),
    { totalPq, sectionCount: units.length },
  );
  const ownedUnits = units.filter((u) => u.owner).length;
  const resolutions = meeting.resolutions.map((r) => ({
    ...r,
    tally: tallyVotes(r.votes, r.kind, { totalPq, totalUnits: ownedUnits }),
  }));
  return { meeting, property: meeting.property, register, quorum, totalPq, resolutions };
}

/** Create one Attendance row per owned unit (idempotent). */
export async function ensureAttendanceRegister(meetingId: string) {
  const meeting = await db.meeting.findUniqueOrThrow({ where: { id: meetingId } });
  const units = await db.unit.findMany({
    where: { propertyId: meeting.propertyId },
    include: { ownerships: { where: { endDate: null }, orderBy: { startDate: "desc" }, take: 1 } },
  });
  for (const u of units) {
    const owner = u.ownerships[0];
    if (!owner) continue;
    await db.attendance.upsert({
      where: { meetingId_unitId: { meetingId, unitId: u.id } },
      update: {},
      create: { meetingId, unitId: u.id, partyId: owner.partyId },
    });
  }
}

async function unitInMeetingProperty(meetingId: string, unitId: string) {
  const meeting = await db.meeting.findUniqueOrThrow({ where: { id: meetingId }, include: { property: true } });
  const unit = await db.unit.findFirst({
    where: { id: unitId, propertyId: meeting.propertyId },
    include: { ownerships: { where: { endDate: null }, orderBy: { startDate: "desc" }, take: 1 } },
  });
  if (!unit) throw new Error("Unit does not belong to this meeting's property");
  const ownerPartyId = unit.ownerships[0]?.partyId;
  if (!ownerPartyId) throw new Error("Unit has no current owner");
  return { meeting, unit, ownerPartyId };
}

export async function recordAttendance(meetingId: string, unitId: string, present: boolean) {
  const { meeting, ownerPartyId } = await unitInMeetingProperty(meetingId, unitId);
  if (meeting.status === "CLOSED") throw new Error("Meeting is closed");
  return db.attendance.upsert({
    where: { meetingId_unitId: { meetingId, unitId } },
    update: { present },
    create: { meetingId, unitId, partyId: ownerPartyId, present },
  });
}

/**
 * Record (or clear with null) a written proxy for a unit. Rejects the managing agent (r65).
 * `holderName` creates a new Party for a person not yet on file.
 */
export async function setProxy(meetingId: string, unitId: string, holder: { partyId?: string | null; name?: string | null; email?: string | null } | null) {
  const { meeting, ownerPartyId } = await unitInMeetingProperty(meetingId, unitId);
  if (meeting.status === "CLOSED") throw new Error("Meeting is closed");
  let proxyPartyId: string | null = null;
  if (holder) {
    const agents = await managingAgentPartyIds(meeting.property.orgId);
    if (holder.partyId) {
      const p = await db.party.findFirst({ where: { id: holder.partyId, orgId: meeting.property.orgId } });
      if (!p) throw new Error("Unknown proxy holder");
    }
    const check = validateProxy({
      ownerPartyId,
      holderPartyId: holder.partyId,
      holderName: holder.name,
      holderIsManagingAgent: holder.partyId ? agents.has(holder.partyId) : await isAgentName(holder.name ?? "", meeting.property.orgId),
    });
    if (!check.ok) throw new Error(check.error);
    if (holder.partyId) proxyPartyId = holder.partyId;
    else {
      const p = await db.party.create({
        data: { orgId: meeting.property.orgId, name: holder.name!.trim(), email: holder.email?.trim() || null },
      });
      proxyPartyId = p.id;
    }
  }
  return db.attendance.upsert({
    where: { meetingId_unitId: { meetingId, unitId } },
    update: { proxyPartyId },
    create: { meetingId, unitId, partyId: ownerPartyId, proxyPartyId },
  });
}

/** Free-text proxy names that obviously refer to the managing agency or its staff. */
async function isAgentName(name: string, orgId: string) {
  const n = name.trim().toLowerCase();
  if (!n) return false;
  if (/managing agent/.test(n)) return true;
  const org = await db.organization.findUnique({ where: { id: orgId }, include: { memberships: { include: { user: true } } } });
  if (!org) return false;
  if (org.name.toLowerCase() === n) return true;
  return org.memberships.some((m) => m.user.name.toLowerCase() === n || m.user.email.toLowerCase() === n);
}

export async function openVoting(resolutionId: string) {
  const r = await db.resolution.findUniqueOrThrow({ where: { id: resolutionId }, include: { meeting: true } });
  if (r.meeting.status === "CLOSED") throw new Error("Meeting is closed");
  if (r.status !== "PENDING" && r.status !== "OPEN") throw new Error("Voting on this resolution is already closed");
  return db.resolution.update({ where: { id: resolutionId }, data: { status: "OPEN" } });
}

/** Close voting and record PASSED / FAILED from the PQ-weighted tally. */
export async function closeVoting(resolutionId: string) {
  const r = await db.resolution.findUniqueOrThrow({ where: { id: resolutionId }, include: { votes: true, meeting: true } });
  if (r.status !== "OPEN") throw new Error("Voting is not open");
  const units = await db.unit.findMany({
    where: { propertyId: r.meeting.propertyId },
    include: { ownerships: { where: { endDate: null }, take: 1 } },
  });
  const totalPq = units.reduce((s, u) => s + u.participationQuota, 0);
  const totalUnits = units.filter((u) => u.ownerships.length > 0).length;
  const t = tallyVotes(r.votes, r.kind, { totalPq, totalUnits });
  await db.resolution.update({ where: { id: resolutionId }, data: { status: t.passed ? "PASSED" : "FAILED" } });
  return t;
}

/** Manually decide a resolution (trustee meetings, show of hands). */
export async function decideResolution(resolutionId: string, passed: boolean) {
  return db.resolution.update({ where: { id: resolutionId }, data: { status: passed ? "PASSED" : "FAILED" } });
}

/**
 * Cast (or change) a vote for a unit. Weight = PQ at time of vote.
 * Throws if voting is not open or the unit is in arrears at the meeting date.
 */
export async function castVote(resolutionId: string, unitId: string, choice: string, graceCents = DEFAULT_ARREARS_GRACE_CENTS) {
  if (!VOTE_CHOICES.includes(choice as VoteChoice)) throw new Error("Invalid vote");
  const r = await db.resolution.findUniqueOrThrow({ where: { id: resolutionId }, include: { meeting: true } });
  if (r.status !== "OPEN") throw new Error("Voting on this resolution is not open");
  if (r.meeting.status === "CLOSED") throw new Error("Meeting is closed");
  const unit = await db.unit.findFirst({ where: { id: unitId, propertyId: r.meeting.propertyId } });
  if (!unit) throw new Error("Unit does not belong to this property");
  const bal = await unitBalance(unitId, r.meeting.scheduledAt);
  const elig = voterEligibility(bal, graceCents);
  if (!elig.eligible) throw new Error(elig.reason);
  return db.vote.upsert({
    where: { resolutionId_unitId: { resolutionId, unitId } },
    update: { choice, weight: unit.participationQuota, castAt: new Date() },
    create: { resolutionId, unitId, choice, weight: unit.participationQuota },
  });
}

/** Close the meeting: tally any open resolutions and mark it CLOSED. */
export async function closeMeeting(meetingId: string) {
  const open = await db.resolution.findMany({ where: { meetingId, status: "OPEN" } });
  for (const r of open) await closeVoting(r.id);
  return db.meeting.update({ where: { id: meetingId }, data: { status: "CLOSED" } });
}

/** Build the structured minutes input from the database. */
export async function minutesInput(meetingId: string, notes?: string | null): Promise<MinutesInput> {
  const ctx = await meetingContext(meetingId);
  const attendees = ctx.register
    .filter((r) => r.attendance && (r.attendance.present || r.attendance.proxyPartyId))
    .map((r) => ({
      unit: r.unit.label,
      owner: r.owner?.name ?? "Unknown",
      pq: r.pq,
      mode: (r.attendance!.present ? "present" : "proxy") as "present" | "proxy",
      proxyName: r.attendance!.proxy?.name ?? null,
    }));
  return {
    propertyName: ctx.property.name,
    schemeNumber: ctx.property.schemeNumber,
    type: ctx.meeting.type,
    title: ctx.meeting.title,
    scheduledAt: ctx.meeting.scheduledAt,
    location: ctx.meeting.location,
    quorum: ctx.meeting.type === "TRUSTEE" ? null : ctx.quorum,
    attendees,
    resolutions: ctx.resolutions.map((r) => ({
      order: r.order,
      title: r.title,
      kind: r.kind,
      status: r.status,
      forPq: r.tally.forPq,
      againstPq: r.tally.againstPq,
      abstainPq: r.tally.abstainPq,
    })),
    notes,
  };
}
