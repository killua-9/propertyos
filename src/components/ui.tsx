// Small shared UI kit. Server-component friendly (no client hooks).
// Use these everywhere so the app looks consistent.
import Link from "next/link";
import { formatNAD } from "@/lib/money";

export function cn(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-neutral-600">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Card({ title, children, className, actions }: { title?: string; children: React.ReactNode; className?: string; actions?: React.ReactNode }) {
  return (
    <section className={cn("min-w-0 rounded-xl border border-neutral-200 bg-white p-4 shadow-sm sm:p-5", className)}>
      {(title || actions) && (
        <div className="mb-4 flex items-center justify-between gap-2">
          {title && <h2 className="text-sm font-semibold uppercase tracking-wide text-neutral-500">{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: "good" | "warn" | "bad" }) {
  const toneCls = tone === "good" ? "text-emerald-700" : tone === "warn" ? "text-amber-700" : tone === "bad" ? "text-red-700" : "text-neutral-900";
  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-4 shadow-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-neutral-500">{label}</div>
      <div className={cn("mt-1 text-xl font-semibold tabular break-words sm:text-2xl", toneCls)}>{value}</div>
      {hint && <div className="mt-1 text-xs text-neutral-500">{hint}</div>}
    </div>
  );
}

export function Money({ cents, className }: { cents: number; className?: string }) {
  return <span className={cn("tabular whitespace-nowrap", cents < 0 && "text-red-700", className)}>{formatNAD(cents)}</span>;
}

const badgeTones: Record<string, string> = {
  green: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  amber: "bg-amber-50 text-amber-800 ring-amber-200",
  red: "bg-red-50 text-red-700 ring-red-200",
  blue: "bg-sky-50 text-sky-700 ring-sky-200",
  gray: "bg-neutral-100 text-neutral-700 ring-neutral-200",
};

export function Badge({ children, tone = "gray" }: { children: React.ReactNode; tone?: keyof typeof badgeTones }) {
  return <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset", badgeTones[tone])}>{children}</span>;
}

/** Map common status strings to badge colours. */
export function StatusBadge({ status }: { status: string }) {
  const s = status.toUpperCase();
  const tone =
    ["DONE", "PAID", "APPROVED", "PASSED", "MATCHED", "ACTIVE", "CLOSED", "SENT"].includes(s)
      ? "green"
      : ["OVERDUE", "REJECTED", "FAILED", "URGENT", "DECLINED", "CANCELLED"].includes(s)
        ? "red"
        : ["PENDING_APPROVAL", "UPCOMING", "OPEN", "SUGGESTED", "NOTICE", "QUOTING", "HIGH", "SCREENING", "IN_PROGRESS", "NOTICE_SENT"].includes(s)
          ? "amber"
          : "gray";
  return <Badge tone={tone}>{status.replace(/_/g, " ").toLowerCase()}</Badge>;
}

export function Table({ head, children, empty }: { head: React.ReactNode[]; children: React.ReactNode; empty?: string }) {
  const hasRows = Array.isArray(children) ? children.flat().filter(Boolean).length > 0 : Boolean(children);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-neutral-200 text-left text-xs uppercase tracking-wide text-neutral-500">
            {head.map((h, i) => (
              <th key={i} className="px-3 py-2 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-100">
          {hasRows ? (
            children
          ) : (
            <tr>
              <td colSpan={head.length} className="px-3 py-6 text-center text-neutral-500">
                {empty ?? "Nothing here yet."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export function Td({ children, className, right }: { children?: React.ReactNode; className?: string; right?: boolean }) {
  return <td className={cn("px-3 py-2 align-top", right && "text-right", className)}>{children}</td>;
}

const btn = {
  primary: "bg-brand-500 text-white hover:bg-brand-600",
  secondary: "bg-white text-neutral-800 ring-1 ring-inset ring-neutral-300 hover:bg-neutral-50",
  danger: "bg-red-600 text-white hover:bg-red-700",
};

export function buttonClass(variant: keyof typeof btn = "primary") {
  return cn("inline-flex items-center justify-center gap-1 rounded-lg px-3 py-2 text-sm font-medium shadow-sm transition disabled:opacity-50", btn[variant]);
}

export function Button({ variant = "primary", className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: keyof typeof btn }) {
  return <button className={cn(buttonClass(variant), className)} {...props} />;
}

export function LinkButton({ href, variant = "primary", children }: { href: string; variant?: keyof typeof btn; children: React.ReactNode }) {
  return (
    <Link href={href} className={buttonClass(variant)}>
      {children}
    </Link>
  );
}

export const inputClass =
  "block w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm shadow-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500";

export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-neutral-700">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-neutral-500">{hint}</span>}
    </label>
  );
}

export function Notice({ tone = "blue", children }: { tone?: "blue" | "amber" | "red" | "green"; children: React.ReactNode }) {
  const cls = {
    blue: "bg-sky-50 text-sky-900 border-sky-200",
    amber: "bg-amber-50 text-amber-900 border-amber-200",
    red: "bg-red-50 text-red-900 border-red-200",
    green: "bg-emerald-50 text-emerald-900 border-emerald-200",
  }[tone];
  return <div className={cn("rounded-lg border px-4 py-3 text-sm", cls)}>{children}</div>;
}

export function fmtDate(d: Date | string | null | undefined) {
  if (!d) return "";
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-NA", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Windhoek" });
}

export const propertyKindLabel: Record<string, string> = {
  SECTIONAL_TITLE: "Sectional title",
  HOA: "HOA / estate",
  RENTAL_RESIDENTIAL: "Residential rental",
  RENTAL_COMMERCIAL: "Commercial rental",
};
