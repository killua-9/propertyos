// All money is integer cents. Never use floats for amounts.

export function formatNAD(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const frac = (abs % 100).toString().padStart(2, "0");
  return `${sign}N$${whole}.${frac}`;
}

/** Parse "1 234.56", "1234,56", "N$1,234.56", "(50.00)", "-50" into cents. */
export function parseToCents(input: string | number): number {
  if (typeof input === "number") return Math.round(input * 100);
  let s = input.trim().replace(/N\$|NAD/gi, "").replace(/\s/g, "");
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  }
  if (s.endsWith("-")) {
    negative = true;
    s = s.slice(0, -1);
  }
  // Decimal separator = last "," or "." followed by 1-2 digits at the end.
  const m = s.match(/[.,](\d{1,2})$/);
  let whole = s;
  let frac = "00";
  if (m && m.index !== undefined) {
    whole = s.slice(0, m.index);
    frac = m[1].padEnd(2, "0");
  }
  whole = whole.replace(/[.,]/g, "");
  if (!/^\d*$/.test(whole) || !/^\d+$/.test(frac) || (whole === "" && !m)) {
    throw new Error(`Invalid amount: ${input}`);
  }
  const cents = Number(whole || "0") * 100 + Number(frac);
  return negative ? -cents : cents;
}

/**
 * Split a total across weights so the parts sum exactly to the total
 * (largest-remainder method). Used to split levies by participation quota.
 */
export function allocateByWeights(totalCents: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) throw new Error("Weights must sum to more than zero");
  if (!Number.isInteger(totalCents)) throw new Error("Total must be integer cents");
  const sign = totalCents < 0 ? -1 : 1;
  const total = Math.abs(totalCents);
  const raw = weights.map((w) => (total * w) / sum);
  const parts = raw.map((r) => Math.floor(r));
  let remainder = total - parts.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  let k = 0;
  while (remainder > 0) {
    parts[order[k % order.length].i] += 1;
    remainder--;
    k++;
  }
  return parts.map((p) => p * sign);
}
