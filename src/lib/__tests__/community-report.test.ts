import { describe, expect, it } from "vitest";
import { complianceScore, currentMonth, effectiveStatus, financialYear, monthRange, previousMonth } from "../community-report";

const d = (s: string) => new Date(s);

describe("community report helpers", () => {
  it("month ranges", () => {
    const r = monthRange("2026-11");
    expect(r.start.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(r.end.toISOString()).toBe("2026-11-30T23:59:59.999Z");
    expect(r.label).toBe("November 2026");
    expect(() => monthRange("2026-13")).toThrow();
    expect(() => monthRange("nov")).toThrow();
    expect(previousMonth("2026-01")).toBe("2025-12");
    expect(currentMonth(d("2026-12-01T10:00:00Z"))).toBe("2026-12");
  });
  it("financial year with February year-end", () => {
    const fy = financialYear(d("2026-11-30T00:00:00Z"), 2);
    expect(fy.year).toBe(2027);
    expect(fy.start.toISOString().slice(0, 10)).toBe("2026-03-01");
    expect(fy.monthsElapsed).toBe(9);
    expect(financialYear(d("2027-02-15T00:00:00Z"), 2).monthsElapsed).toBe(12);
    expect(financialYear(d("2026-03-05T00:00:00Z"), 2).monthsElapsed).toBe(1);
    const dec = financialYear(d("2026-06-30T00:00:00Z"), 12);
    expect(dec.year).toBe(2026);
    expect(dec.monthsElapsed).toBe(6);
  });
  it("compliance score counts only items due, excluding N/A", () => {
    const asOf = d("2026-12-01");
    const items = [
      { status: "DONE", dueDate: d("2026-03-31") },
      { status: "DONE", dueDate: d("2026-06-30") },
      { status: "OVERDUE", dueDate: d("2026-08-31") },
      { status: "NOT_APPLICABLE", dueDate: d("2026-08-31") },
      { status: "UPCOMING", dueDate: d("2026-11-30") },
      { status: "UPCOMING", dueDate: d("2027-02-28") },
    ];
    expect(complianceScore(items, asOf)).toEqual({ due: 4, done: 2, pct: 50 });
    expect(complianceScore([], asOf).pct).toBeNull();
    expect(effectiveStatus(items[4], asOf)).toBe("OVERDUE");
    expect(effectiveStatus(items[5], asOf)).toBe("UPCOMING");
  });
});
