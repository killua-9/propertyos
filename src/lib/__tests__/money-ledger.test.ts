import { describe, expect, it } from "vitest";
import { allocateByWeights, formatNAD, parseToCents } from "../money";
import { ageItems, validateLines, LedgerError } from "../ledger";
import { escalatedRent, financialYearFor } from "../billing";

describe("money", () => {
  it("formats NAD", () => {
    expect(formatNAD(123456789)).toBe("N$1 234 567.89");
    expect(formatNAD(-5)).toBe("-N$0.05");
  });
  it("parses common bank formats", () => {
    expect(parseToCents("1 234.56")).toBe(123456);
    expect(parseToCents("1,234.56")).toBe(123456);
    expect(parseToCents("1234,5")).toBe(123450);
    expect(parseToCents("N$ 50")).toBe(5000);
    expect(parseToCents("(18.75)")).toBe(-1875);
    expect(parseToCents("-200.00")).toBe(-20000);
    expect(() => parseToCents("abc")).toThrow();
  });
  it("allocates by weights exactly", () => {
    const parts = allocateByWeights(5_000_000, [7.8, 7.8, 9.1, 9.1, 8.2, 8.2, 8.2, 8.2, 7.4, 7.4, 9.3, 9.3]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(5_000_000);
    expect(parts[2]).toBeGreaterThan(parts[0]);
    const odd = allocateByWeights(100, [1, 1, 1]);
    expect(odd).toEqual([34, 33, 33]);
    expect(allocateByWeights(-100, [1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(-100);
  });
});

describe("ledger validation", () => {
  it("rejects unbalanced entries", () => {
    expect(() => validateLines([{ accountId: "a", amountCents: 100 }, { accountId: "b", amountCents: -99 }])).toThrow(LedgerError);
  });
  it("rejects single-line, zero and fractional amounts", () => {
    expect(() => validateLines([{ accountId: "a", amountCents: 0 }])).toThrow();
    expect(() => validateLines([{ accountId: "a", amountCents: 1.5 }, { accountId: "b", amountCents: -1.5 }])).toThrow();
    expect(() => validateLines([{ accountId: "a", amountCents: 0 }, { accountId: "b", amountCents: 0 }])).toThrow();
  });
  it("accepts balanced entries", () => {
    expect(() => validateLines([{ accountId: "a", amountCents: 100 }, { accountId: "b", amountCents: -60 }, { accountId: "c", amountCents: -40 }])).not.toThrow();
  });
});

describe("age analysis", () => {
  const asOf = new Date("2026-12-01T00:00:00Z");
  it("applies payments to oldest charges first", () => {
    const b = ageItems(
      [
        { date: new Date("2026-08-01"), amountCents: 1000 },
        { date: new Date("2026-09-01"), amountCents: 1000 },
        { date: new Date("2026-10-15"), amountCents: 1000 },
        { date: new Date("2026-11-20"), amountCents: 1000 },
        { date: new Date("2026-11-25"), amountCents: -1500 },
      ],
      asOf,
    );
    expect(b.total).toBe(2500);
    expect(b.d90).toBe(500); // Sept charge, half paid (91 days)
    expect(b.d120plus).toBe(0); // Aug charge fully paid
    expect(b.d30).toBe(1000);
    expect(b.current).toBe(1000);
  });
  it("shows overpayment as negative current", () => {
    const b = ageItems([{ date: new Date("2026-11-01"), amountCents: 1000 }, { date: new Date("2026-11-02"), amountCents: -1500 }], asOf);
    expect(b.total).toBe(-500);
    expect(b.current).toBe(-500);
  });
});

describe("billing helpers", () => {
  it("escalates rent on each anniversary", () => {
    const start = new Date("2025-04-01T00:00:00Z");
    expect(escalatedRent(1_000_000, 800, start, new Date("2026-03-01T00:00:00Z"))).toBe(1_000_000);
    expect(escalatedRent(1_000_000, 800, start, new Date("2026-04-01T00:00:00Z"))).toBe(1_080_000);
    expect(escalatedRent(1_000_000, 800, start, new Date("2027-05-01T00:00:00Z"))).toBe(1_166_400);
  });
  it("finds the financial year label with a February year-end", () => {
    expect(financialYearFor(new Date("2026-02-15T00:00:00Z"), 2)).toBe(2026);
    expect(financialYearFor(new Date("2026-03-01T00:00:00Z"), 2)).toBe(2027);
  });
});
