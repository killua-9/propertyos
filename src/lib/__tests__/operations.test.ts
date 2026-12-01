import { describe, expect, it } from "vitest";
import { canTransition, nextStatuses, queueOrder, slaFor, slaSummary, SLA_DAYS } from "../maintenance";
import {
  compareInspections,
  currentRent,
  depositCapCheck,
  expiryWarning,
  formatInspectionRows,
  LeaseError,
  nextEscalationDate,
  parseInspectionRows,
  planDepositRefund,
} from "../leases";
import { canBill, canWithdraw, initialPenaltyStatus } from "../penalties";
import { rolesOf, tempPassword, trusteeWarnings } from "../parties";
import {
  addressFor,
  buildMime,
  bulkSmsRequest,
  channelMode,
  dispatch,
  normalisePhone,
  renderTemplate,
  selectRecipients,
  TEMPLATES,
  unfilledFields,
  varsFor,
  whatsappRequest,
  type Contact,
  type UnitRow,
} from "../messaging";

const at = (s: string) => new Date(s + "T08:00:00Z");

describe("maintenance SLA", () => {
  const now = at("2026-12-01");
  it("uses the priority SLA days", () => {
    expect(SLA_DAYS).toEqual({ URGENT: 1, HIGH: 3, NORMAL: 10, LOW: 30 });
  });
  it("flags urgent jobs older than a day as overdue", () => {
    const s = slaFor({ createdAt: at("2026-11-29"), priority: "URGENT", status: "OPEN" }, now);
    expect(s.ageDays).toBe(2);
    expect(s.overdue).toBe(true);
    expect(s.overdueByDays).toBe(1);
  });
  it("keeps a normal job within SLA until day 10", () => {
    expect(slaFor({ createdAt: at("2026-11-22"), priority: "NORMAL", status: "IN_PROGRESS" }, now).overdue).toBe(false);
    expect(slaFor({ createdAt: at("2026-11-20"), priority: "NORMAL", status: "IN_PROGRESS" }, now).overdue).toBe(true);
  });
  it("measures done jobs to completion and never marks them overdue", () => {
    const s = slaFor({ createdAt: at("2026-10-01"), completedAt: at("2026-10-03"), priority: "HIGH", status: "DONE" }, now);
    expect(s.ageDays).toBe(2);
    expect(s.overdue).toBe(false);
    expect(s.metSla).toBe(true);
    expect(slaFor({ createdAt: at("2026-10-01"), completedAt: at("2026-10-09"), priority: "HIGH", status: "DONE" }, now).metSla).toBe(false);
  });
  it("never marks cancelled jobs overdue and treats unknown priority as normal", () => {
    expect(slaFor({ createdAt: at("2026-01-01"), priority: "LOW", status: "CANCELLED" }, now).overdue).toBe(false);
    expect(slaFor({ createdAt: at("2026-11-25"), priority: "WHATEVER", status: "OPEN" }, now).slaDays).toBe(10);
  });
  it("enforces the status workflow", () => {
    expect(canTransition("OPEN", "QUOTING")).toBe(true);
    expect(canTransition("QUOTING", "APPROVED")).toBe(true);
    expect(canTransition("APPROVED", "IN_PROGRESS")).toBe(true);
    expect(canTransition("IN_PROGRESS", "DONE")).toBe(true);
    expect(canTransition("OPEN", "DONE")).toBe(false);
    expect(canTransition("DONE", "OPEN")).toBe(false);
    expect(nextStatuses("CANCELLED")).toEqual(["OPEN"]);
    expect(nextStatuses("BOGUS")).toEqual([]);
  });
  it("orders the queue overdue first, then priority, then age", () => {
    const items = [
      { id: "a", createdAt: at("2026-11-30"), priority: "LOW", status: "OPEN" },
      { id: "b", createdAt: at("2026-11-29"), priority: "URGENT", status: "OPEN" },
      { id: "c", createdAt: at("2026-11-01"), priority: "NORMAL", status: "OPEN" },
      { id: "d", createdAt: at("2026-12-01"), priority: "URGENT", status: "OPEN" },
    ];
    expect(queueOrder(items, now).map((i) => i.id)).toEqual(["b", "c", "d", "a"]);
    expect(slaSummary(items, now)).toEqual({ open: 4, overdue: 2, urgent: 2 });
  });
});

describe("leases", () => {
  it("warns when the deposit is above half a month's rent", () => {
    expect(depositCapCheck(850_000, 425_000)).toEqual({ capCents: 425_000, exceeds: false, overByCents: 0 });
    expect(depositCapCheck(850_000, 850_000).exceeds).toBe(true);
    expect(depositCapCheck(850_000, 850_000).overByCents).toBe(425_000);
  });
  it("gives 90/60/30 day expiry bands", () => {
    const now = at("2026-12-01");
    expect(expiryWarning(null, now).level).toBeNull();
    expect(expiryWarning(at("2027-06-01"), now).level).toBeNull();
    expect(expiryWarning(at("2027-02-20"), now).level).toBe("90");
    expect(expiryWarning(at("2027-01-20"), now).level).toBe("60");
    expect(expiryWarning(at("2026-12-20"), now)).toEqual({ daysLeft: 19, level: "30" });
    expect(expiryWarning(at("2026-11-20"), now).level).toBe("EXPIRED");
  });
  it("applies escalation to current rent", () => {
    const lease = { rentCents: 1_000_000, escalationBp: 800, startDate: at("2025-04-01") };
    expect(currentRent(lease, at("2026-12-01"))).toBe(1_080_000);
    expect(currentRent({ ...lease, startDate: at("2027-01-01") }, at("2026-12-01"))).toBe(1_000_000);
    expect(nextEscalationDate(at("2025-04-01"), at("2026-12-01")).toISOString().slice(0, 10)).toBe("2027-04-01");
  });

  describe("deposit refund double entry", () => {
    const sum = (ls: { amountCents: number }[]) => ls.reduce((s, l) => s + l.amountCents, 0);
    it("refunds the full deposit when nothing is owed", () => {
      const p = planDepositRefund({ heldCents: 425_000, balanceOwingCents: 0, damages: [], arrearsDeductionCents: 0 });
      expect(p.refundCents).toBe(425_000);
      expect(p.chargeLines).toEqual([]);
      expect(p.settlementLines).toEqual([
        { account: "DEPOSITS_HELD", amountCents: 425_000, memo: "Deposit released", tagTenant: true },
        { account: "BANK", amountCents: -425_000, memo: "Deposit refund paid to tenant" },
      ]);
    });
    it("charges damages, applies arrears and refunds the balance, all balanced", () => {
      const p = planDepositRefund({
        heldCents: 425_000,
        balanceOwingCents: 100_000,
        damages: [
          { description: "Cleaning", amountCents: 50_000 },
          { description: "Broken shower door", amountCents: 75_000 },
        ],
        arrearsDeductionCents: 100_000,
      });
      expect(p.damagesCents).toBe(125_000);
      expect(p.deductionsCents).toBe(225_000);
      expect(p.refundCents).toBe(200_000);
      expect(sum(p.chargeLines)).toBe(0);
      expect(sum(p.settlementLines)).toBe(0);
      // tenant's debtor account: +125 000 damages, -225 000 applied => clears the 100 000 arrears too
      const debtorMovement = [...p.chargeLines, ...p.settlementLines].filter((l) => l.account === "DEBTORS").reduce((s, l) => s + l.amountCents, 0);
      expect(100_000 + debtorMovement).toBe(0);
      expect(p.chargeLines.filter((l) => l.account === "RECOVERY_INCOME").map((l) => l.amountCents)).toEqual([-50_000, -75_000]);
      expect(p.settlementLines.find((l) => l.account === "BANK")!.amountCents).toBe(-200_000);
      expect(p.settlementLines.find((l) => l.account === "DEPOSITS_HELD")!.amountCents).toBe(425_000);
    });
    it("handles a deposit fully used up (no bank line)", () => {
      const p = planDepositRefund({ heldCents: 100_000, balanceOwingCents: 300_000, damages: [], arrearsDeductionCents: 100_000 });
      expect(p.refundCents).toBe(0);
      expect(p.settlementLines.map((l) => l.account)).toEqual(["DEPOSITS_HELD", "DEBTORS"]);
      expect(sum(p.settlementLines)).toBe(0);
    });
    it("rejects impossible refunds", () => {
      expect(() => planDepositRefund({ heldCents: 0, balanceOwingCents: 0, damages: [], arrearsDeductionCents: 0 })).toThrow(LeaseError);
      expect(() => planDepositRefund({ heldCents: 100, balanceOwingCents: 50, damages: [], arrearsDeductionCents: 60 })).toThrow(/owes/);
      expect(() => planDepositRefund({ heldCents: 100, balanceOwingCents: 0, damages: [{ description: "Paint", amountCents: 101 }], arrearsDeductionCents: 0 })).toThrow(/more than the deposit/);
      expect(() => planDepositRefund({ heldCents: 100, balanceOwingCents: 0, damages: [{ description: "", amountCents: 10 }], arrearsDeductionCents: 0 })).toThrow();
    });
  });

  it("parses, formats and compares inspection rows", () => {
    const ingoing = parseInspectionRows("Kitchen | Stove | Good\nBathroom | Shower door | Fair | chip bottom left\n\nBedroom | Walls | Good | fresh paint\nLounge | Blinds | Good");
    expect(ingoing).toHaveLength(4);
    expect(ingoing[1]).toEqual({ room: "Bathroom", item: "Shower door", condition: "Fair", notes: "chip bottom left" });
    expect(parseInspectionRows(formatInspectionRows(ingoing))).toEqual(ingoing);
    expect(() => parseInspectionRows("Kitchen | Stove")).toThrow(LeaseError);
    const outgoing = parseInspectionRows("kitchen | stove | Poor | burnt plate\nBathroom | Shower door | Fair\nBedroom | Walls | Excellent\nGarage | Remote | Good");
    const cmp = compareInspections(ingoing, outgoing);
    expect(cmp.map((r) => r.change)).toEqual(["WORSE", "SAME", "BETTER", "MISSING", "NEW"]);
  });
});

describe("penalties", () => {
  it("treats zero as a warning", () => {
    expect(initialPenaltyStatus(0)).toBe("WARNING");
    expect(initialPenaltyStatus(50_000)).toBe("ISSUED");
    expect(() => initialPenaltyStatus(-1)).toThrow();
  });
  it("only bills issued fines with an amount", () => {
    expect(canBill({ status: "ISSUED", amountCents: 50_000 })).toBe(true);
    expect(canBill({ status: "WARNING", amountCents: 0 })).toBe(false);
    expect(canBill({ status: "BILLED", amountCents: 50_000 })).toBe(false);
    expect(canWithdraw({ status: "BILLED" })).toBe(true);
    expect(canWithdraw({ status: "WITHDRAWN" })).toBe(false);
  });
});

describe("parties", () => {
  it("derives roles", () => {
    expect(rolesOf({ ownerships: 1, leases: 0, trusteeships: 1, landlordOf: 0, applications: 0, isSupplier: false })).toEqual(["OWNER", "TRUSTEE"]);
    expect(rolesOf({ ownerships: 0, leases: 0, trusteeships: 0, landlordOf: 0, applications: 0, isSupplier: true })).toEqual(["SUPPLIER"]);
  });
  it("warns about small or non-owner trustee boards", () => {
    expect(trusteeWarnings([{ isOwner: true }, { isOwner: true }])).toEqual([]);
    expect(trusteeWarnings([{ isOwner: true }])).toHaveLength(1);
    expect(trusteeWarnings([{ isOwner: true }, { isOwner: false }])[0]).toMatch(/majority/);
    expect(trusteeWarnings([{ isOwner: true }, { isOwner: true }, { isOwner: false }])).toEqual([]);
    expect(trusteeWarnings([])[0]).toMatch(/at least two/);
  });
  it("makes readable temporary passwords", () => {
    const pw = tempPassword();
    expect(pw).toHaveLength(12);
    expect(pw).not.toMatch(/[0O1l]/);
    expect(tempPassword()).not.toBe(pw);
  });
});

describe("messaging", () => {
  const c = (id: string, name: string, extra: Partial<Contact> = {}): Contact => ({ id, name, email: `${id}@mail.na`, phone: "0811234567", whatsapp: null, ...extra });
  const anna = c("anna", "Anna Botha");
  const ben = c("ben", "Ben Iipinge", { email: null, whatsapp: "+264 81 765 4321" });
  const tina = c("tina", "Tina Tenant");
  const units: UnitRow[] = [
    { unitId: "u1", label: "Unit 1", reference: "KWV001", balanceCents: 250_000, owner: anna, tenant: null },
    { unitId: "u2", label: "Unit 2", reference: "KWV002", balanceCents: 0, owner: ben, tenant: tina },
    { unitId: "u3", label: "Unit 3", reference: "KWV003", balanceCents: 100_050, owner: anna, tenant: null },
    { unitId: "u4", label: "Unit 4", reference: "KWV004", balanceCents: -5_000, owner: null, tenant: null },
  ];

  it("renders merge fields and leaves unknown ones visible", () => {
    const r = selectRecipients({ audience: "ARREARS", units, rental: false })[0];
    const text = renderTemplate(TEMPLATES.arrears.body, varsFor(r, "Klein Windhoek Villas"));
    expect(text).toContain("Dear Anna Botha");
    expect(text).toContain("N$3 500.50 on Unit 1, Unit 3 at Klein Windhoek Villas");
    expect(text).toContain("payment reference KWV001, KWV003");
    expect(renderTemplate("Hi {name}, {mystery}", { name: "X" })).toBe("Hi X, {mystery}");
    expect(unfilledFields("Hi {name}, {mystery} {mystery}")).toEqual(["name", "mystery"]);
    expect(renderTemplate("{reference}", { reference: "" })).toBe("{reference}");
  });

  it("selects owners once per person, combining units", () => {
    const owners = selectRecipients({ audience: "OWNERS", units, rental: false });
    expect(owners.map((o) => o.id)).toEqual(["anna", "ben"]);
    expect(owners[0].units).toEqual(["Unit 1", "Unit 3"]);
    expect(owners[0].balanceCents).toBe(350_050);
  });

  it("selects tenants, trustees and single parties", () => {
    expect(selectRecipients({ audience: "TENANTS", units, rental: true }).map((r) => r.id)).toEqual(["tina"]);
    const trustees = selectRecipients({ audience: "TRUSTEES", units, rental: false, trustees: [ben, c("x", "Xavier Outside")] });
    expect(trustees.map((t) => [t.id, t.units])).toEqual([
      ["ben", ["Unit 2"]],
      ["x", []],
    ]);
    const single = selectRecipients({ audience: "PARTY", units, rental: true, party: tina });
    expect(single).toHaveLength(1);
    expect(single[0].units).toEqual(["Unit 2"]);
    expect(selectRecipients({ audience: "PARTY", units, rental: true, party: null })).toEqual([]);
  });

  it("targets the billed party for arrears: owner for schemes, tenant for rentals", () => {
    const rentalUnits: UnitRow[] = [{ ...units[1], balanceCents: 900_000 }, units[3]];
    expect(selectRecipients({ audience: "ARREARS", units: rentalUnits, rental: true }).map((r) => r.id)).toEqual(["tina"]);
    expect(selectRecipients({ audience: "ARREARS", units: rentalUnits, rental: false }).map((r) => r.id)).toEqual(["ben"]);
    // credit balances are never targeted
    expect(selectRecipients({ audience: "ARREARS", units: [units[3]], rental: false })).toEqual([]);
  });

  it("normalises Namibian numbers and picks channel addresses", () => {
    expect(normalisePhone("081 123 4567")).toBe("+264811234567");
    expect(normalisePhone("00264811234567")).toBe("+264811234567");
    expect(normalisePhone("264811234567")).toBe("+264811234567");
    expect(normalisePhone("+27 82 555 1234")).toBe("+27825551234");
    expect(normalisePhone("n/a")).toBeNull();
    expect(addressFor(ben, "EMAIL")).toBeNull();
    expect(addressFor(ben, "WHATSAPP")).toBe("+264817654321");
    expect(addressFor(anna, "WHATSAPP")).toBe("+264811234567"); // falls back to phone
    expect(addressFor(anna, "SMS")).toBe("+264811234567");
  });

  it("runs in log mode without provider keys", async () => {
    expect(channelMode("EMAIL", {})).toBe("log");
    expect(channelMode("WHATSAPP", { WHATSAPP_TOKEN: "t" })).toBe("log");
    expect(channelMode("WHATSAPP", { WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_ID: "1" })).toBe("live");
    const r = await dispatch({ channel: "SMS", to: "+264811234567", body: "Hi" }, {});
    expect(r).toEqual({ ok: true, mode: "log" });
  });

  it("builds provider requests", () => {
    const sms = bulkSmsRequest({ channel: "SMS", to: "+264811234567", body: "Pay KWV007" }, "id:secret");
    expect(sms.url).toBe("https://api.bulksms.com/v1/messages");
    expect((sms.init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("id:secret").toString("base64")}`);
    expect(JSON.parse(sms.init.body as string)).toEqual([{ to: "+264811234567", body: "Pay KWV007", encoding: "TEXT" }]);
    const wa = whatsappRequest({ channel: "WHATSAPP", to: "+264811234567", body: "Line one\n\nLine two", recipientName: "Anna", propertyName: "KWV" }, { WHATSAPP_TOKEN: "tok", WHATSAPP_PHONE_ID: "123" });
    expect(wa.url).toMatch(/graph\.facebook\.com\/v\d+\.\d\/123\/messages$/);
    const body = JSON.parse(wa.init.body as string);
    expect(body.to).toBe("264811234567");
    expect(body.type).toBe("template");
    expect(body.template.components[0].parameters.map((p: { text: string }) => p.text)).toEqual(["Anna", "KWV", "Line one Line two"]);
  });

  it("builds a MIME message with dot-stuffing and encoded subject", () => {
    const mime = buildMime("A <a@x.na>", "b@y.na", "Levy für Unit 1", "Hello\n.hidden\nBye", new Date("2026-12-01T00:00:00Z"));
    expect(mime).toContain("Subject: =?UTF-8?B?");
    expect(mime).toContain("\r\n..hidden\r\n");
    expect(mime.endsWith("Bye")).toBe(true);
  });
});
