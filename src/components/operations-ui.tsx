// Small shared pieces for the operations module (maintenance, leases, fines, people, messages).
import { Badge, Notice } from "./ui";
import { slaFor, type SlaInput } from "@/lib/maintenance";

/** Build a URL back to a page carrying a one-off ok / error message. */
export function flashUrl(path: string, kind: "ok" | "error" | "warn", msg: string) {
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}${kind}=${encodeURIComponent(msg)}`;
}

export function errorMessage(e: unknown) {
  if (e instanceof Error) {
    // Prisma "not found" and similar should not leak internals
    if (e.name.startsWith("PrismaClient")) return "Something went wrong saving that. Please check the details and try again.";
    return e.message;
  }
  return "Something went wrong";
}

/** Shows ?ok= / ?error= / ?warn= messages after a server action redirect. */
export function Flash({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : undefined);
  const ok = one("ok");
  const error = one("error");
  const warn = one("warn");
  if (!ok && !error && !warn) return null;
  return (
    <div className="mb-4 space-y-2">
      {error && <Notice tone="red">{error}</Notice>}
      {warn && <Notice tone="amber">{warn}</Notice>}
      {ok && <Notice tone="green">{ok}</Notice>}
    </div>
  );
}

export function PriorityBadge({ priority }: { priority: string }) {
  const tone = priority === "URGENT" ? "red" : priority === "HIGH" ? "amber" : priority === "LOW" ? "gray" : "blue";
  return <Badge tone={tone}>{priority.toLowerCase()}</Badge>;
}

export function SlaBadge({ wo, now }: { wo: SlaInput; now?: Date }) {
  const s = slaFor(wo, now);
  if (wo.status === "CANCELLED") return <span className="text-xs text-neutral-400">cancelled</span>;
  if (wo.status === "DONE") {
    return <Badge tone={s.metSla ? "green" : "amber"}>{s.metSla ? `done in ${s.ageDays}d` : `done late (${s.ageDays}d)`}</Badge>;
  }
  if (s.overdue) return <Badge tone="red">{`${s.ageDays}d open · ${s.overdueByDays}d overdue`}</Badge>;
  return <Badge tone="gray">{`${s.ageDays}d open · SLA ${s.slaDays}d`}</Badge>;
}

export function str(fd: FormData, k: string) {
  return String(fd.get(k) ?? "").trim();
}

export function optStr(fd: FormData, k: string) {
  const v = str(fd, k);
  return v === "" ? null : v;
}

/** Parse a yyyy-mm-dd input as midday UTC (avoids timezone edge shifts). */
export function parseDateInput(v: string | null | undefined, fallback?: Date): Date {
  if (!v) {
    if (fallback) return fallback;
    throw new Error("Please enter a date");
  }
  const d = new Date(`${v}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${v}`);
  return d;
}

export function dateInputValue(d: Date | null | undefined) {
  return d ? d.toISOString().slice(0, 10) : "";
}
