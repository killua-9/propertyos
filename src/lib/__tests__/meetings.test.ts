import { describe, expect, it } from "vitest";
import {
  agmDueDate,
  checkQuorum,
  checkTrusteeComposition,
  minutesTemplate,
  noticeCheck,
  noticeDays,
  noticeDeadline,
  quorumThresholdPct,
  renderNotice,
  tallyVotes,
  validateProxy,
  voterEligibility,
  writtenResolutionValid,
} from "../meetings";

const d = (s: string) => new Date(s);

describe("notice", () => {
  it("requires 14 days for general meetings and 7 for trustees", () => {
    expect(noticeDays("AGM")).toBe(14);
    expect(noticeDays("SGM")).toBe(14);
    expect(noticeDays("TRUSTEE")).toBe(7);
  });
  it("computes the deadline", () => {
    expect(noticeDeadline("AGM", d("2026-12-15T18:00:00Z")).toISOString()).toBe("2026-12-01T18:00:00.000Z");
    expect(noticeDeadline("TRUSTEE", d("2026-12-15T18:00:00Z")).toISOString()).toBe("2026-12-08T18:00:00.000Z");
  });
  it("flags short notice", () => {
    const ok = noticeCheck("AGM", d("2026-12-15T18:00:00Z"), d("2026-12-01T09:00:00Z"));
    expect(ok.ok).toBe(true);
    const short = noticeCheck("SGM", d("2026-12-15T18:00:00Z"), d("2026-12-05T09:00:00Z"));
    expect(short.ok).toBe(false);
    expect(short.given).toBe(10);
    expect(short.shortBy).toBe(4);
  });
  it("AGM due 4 months after year-end", () => {
    const { yearEnd, due } = agmDueDate(2, d("2026-12-01T00:00:00Z"));
    expect(yearEnd.toISOString().slice(0, 10)).toBe("2026-02-28");
    expect(due.toISOString().slice(0, 10)).toBe("2026-06-30");
    const jan = agmDueDate(2, d("2026-01-15T00:00:00Z"));
    expect(jan.yearEnd.toISOString().slice(0, 10)).toBe("2025-02-28");
    const dec = agmDueDate(12, d("2027-01-10T00:00:00Z"));
    expect(dec.due.toISOString().slice(0, 10)).toBe("2027-04-30");
  });
});

describe("quorum", () => {
  it("threshold by section count", () => {
    expect(quorumThresholdPct(1)).toBe(50);
    expect(quorumThresholdPct(10)).toBe(50);
    expect(quorumThresholdPct(11)).toBe(35);
    expect(quorumThresholdPct(49)).toBe(35);
    expect(quorumThresholdPct(50)).toBe(20);
    expect(quorumThresholdPct(300)).toBe(20);
  });
  const units = [7.8, 7.8, 9.1, 9.1, 8.2, 8.2, 8.2, 8.2, 7.4, 7.4, 9.3, 9.3].map((pq, i) => ({ unitId: `u${i}`, pq, present: false, proxyPartyId: null as string | null, eligible: true }));
  it("counts present and proxy by PQ", () => {
    const att = units.map((u, i) => ({ ...u, present: i < 3, proxyPartyId: i === 3 ? "p1" : null }));
    const q = checkQuorum(att);
    expect(q.thresholdPct).toBe(35);
    expect(q.representedPq).toBeCloseTo(7.8 + 7.8 + 9.1 + 9.1);
    expect(q.pct).toBeCloseTo(33.8);
    expect(q.met).toBe(false);
    expect(q.inPerson).toBe(3);
    expect(q.byProxy).toBe(1);
    expect(q.shortPq).toBeCloseTo(1.2);
  });
  it("meets quorum at exactly the threshold", () => {
    const q = checkQuorum([
      { unitId: "a", pq: 50, present: true },
      { unitId: "b", pq: 50, present: false },
    ]);
    expect(q.thresholdPct).toBe(50);
    expect(q.met).toBe(true);
  });
  it("excludes ineligible (arrears) units by default", () => {
    const att = [
      { unitId: "a", pq: 60, present: true, eligible: false },
      { unitId: "b", pq: 40, present: true, eligible: true },
    ];
    expect(checkQuorum(att).met).toBe(false);
    expect(checkQuorum(att, { countIneligible: true }).met).toBe(true);
  });
  it("handles empty schemes", () => {
    expect(checkQuorum([]).met).toBe(false);
  });
});

describe("eligibility", () => {
  it("blocks owners in arrears", () => {
    expect(voterEligibility(50_000).eligible).toBe(false);
    expect(voterEligibility(50_000).reason).toMatch(/r62/);
  });
  it("ignores tiny balances under the grace and credits", () => {
    expect(voterEligibility(99).eligible).toBe(true);
    expect(voterEligibility(100).eligible).toBe(false);
    expect(voterEligibility(0).eligible).toBe(true);
    expect(voterEligibility(-5000).eligible).toBe(true);
    expect(voterEligibility(5000, 10_000).eligible).toBe(true);
  });
});

describe("proxy", () => {
  it("rejects the managing agent", () => {
    const r = validateProxy({ ownerPartyId: "o", holderPartyId: "agent", holderIsManagingAgent: true });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/r65/);
  });
  it("rejects self and empty", () => {
    expect(validateProxy({ ownerPartyId: "o", holderPartyId: "o", holderIsManagingAgent: false }).ok).toBe(false);
    expect(validateProxy({ ownerPartyId: "o", holderIsManagingAgent: false }).ok).toBe(false);
    expect(validateProxy({ ownerPartyId: "o", holderName: "Jane", holderIsManagingAgent: false, inWriting: false }).ok).toBe(false);
  });
  it("accepts another owner or a named person", () => {
    expect(validateProxy({ ownerPartyId: "o", holderPartyId: "p2", holderIsManagingAgent: false }).ok).toBe(true);
    expect(validateProxy({ ownerPartyId: "o", holderName: "Anna Nghifitikeko", holderIsManagingAgent: false }).ok).toBe(true);
  });
});

describe("tally", () => {
  it("ordinary: more PQ for than against, abstain ignored", () => {
    const t = tallyVotes(
      [
        { choice: "FOR", weight: 9 },
        { choice: "AGAINST", weight: 8 },
        { choice: "ABSTAIN", weight: 30 },
      ],
      "ORDINARY",
      { totalPq: 100 },
    );
    expect(t.passed).toBe(true);
    expect(t.forCount).toBe(1);
    expect(t.forPctOfTotal).toBeCloseTo(9);
    expect(tallyVotes([{ choice: "FOR", weight: 8 }, { choice: "AGAINST", weight: 8 }], "ORDINARY").passed).toBe(false);
    expect(tallyVotes([], "ORDINARY").passed).toBe(false);
  });
  it("uses PQ, not head count", () => {
    const t = tallyVotes(
      [
        { choice: "FOR", weight: 5 },
        { choice: "FOR", weight: 5 },
        { choice: "AGAINST", weight: 20 },
      ],
      "ORDINARY",
    );
    expect(t.forCount).toBe(2);
    expect(t.passed).toBe(false);
  });
  it("special: 75% of PQ voting", () => {
    expect(tallyVotes([{ choice: "FOR", weight: 75 }, { choice: "AGAINST", weight: 25 }], "SPECIAL").passed).toBe(true);
    expect(tallyVotes([{ choice: "FOR", weight: 74 }, { choice: "AGAINST", weight: 26 }], "SPECIAL").passed).toBe(false);
    expect(tallyVotes([{ choice: "FOR", weight: 30 }, { choice: "ABSTAIN", weight: 70 }], "SPECIAL").passed).toBe(true);
    expect(tallyVotes([{ choice: "ABSTAIN", weight: 70 }], "SPECIAL").passed).toBe(false);
  });
  it("unanimous: every owner in favour", () => {
    const all = [1, 2, 3].map(() => ({ choice: "FOR", weight: 33.3 }));
    expect(tallyVotes(all, "UNANIMOUS", { totalUnits: 3 }).passed).toBe(true);
    expect(tallyVotes(all, "UNANIMOUS", { totalUnits: 4 }).passed).toBe(false);
    expect(tallyVotes([...all.slice(0, 2), { choice: "ABSTAIN", weight: 33.3 }], "UNANIMOUS", { totalUnits: 3 }).passed).toBe(false);
  });
});

describe("trustees", () => {
  it("needs two trustees with an owner majority", () => {
    expect(checkTrusteeComposition([{ isOwner: true }]).ok).toBe(false);
    expect(checkTrusteeComposition([{ isOwner: true }, { isOwner: true }]).ok).toBe(true);
    expect(checkTrusteeComposition([{ isOwner: true }, { isOwner: false }]).ok).toBe(false);
    expect(checkTrusteeComposition([{ isOwner: true }, { isOwner: true }, { isOwner: false }]).ok).toBe(true);
  });
  it("written resolution needs two signatures", () => {
    expect(writtenResolutionValid(1)).toBe(false);
    expect(writtenResolutionValid(2)).toBe(true);
  });
});

describe("documents", () => {
  it("renders a notice with agenda and proxy form", () => {
    const text = renderNotice({
      propertyName: "Klein Windhoek Villas",
      schemeNumber: "SS 112/2011",
      type: "AGM",
      title: "Annual General Meeting 2027",
      scheduledAt: d("2027-06-15T16:00:00Z"),
      location: "Clubhouse",
      resolutions: [{ order: 1, title: "Approve the budget", kind: "ORDINARY" }, { order: 2, title: "Special levy", kind: "SPECIAL" }],
    });
    expect(text).toContain("NOTICE OF ANNUAL GENERAL MEETING");
    expect(text).toContain("2. Approve the budget");
    expect(text).toContain("3. Special levy (special resolution)");
    expect(text).toContain("PROXY FORM");
    expect(text).toContain("managing agent may not act as a proxy");
  });
  it("renders template minutes", () => {
    const text = minutesTemplate({
      propertyName: "KWV",
      type: "AGM",
      title: "AGM 2027",
      scheduledAt: d("2027-06-15T16:00:00Z"),
      quorum: { pct: 40.5, thresholdPct: 35, met: true, inPerson: 4, byProxy: 1 },
      attendees: [{ unit: "Unit 1", owner: "Maria", pq: 7.8, mode: "present" }],
      resolutions: [{ order: 1, title: "Budget", kind: "ORDINARY", status: "PASSED", forPq: 30, againstPq: 5, abstainPq: 0 }],
      notes: "Owners raised the gate motor.",
    });
    expect(text).toContain("40.50%");
    expect(text).toContain("quorum was present");
    expect(text).toContain("Resolution CARRIED");
    expect(text).toContain("gate motor");
  });
});
