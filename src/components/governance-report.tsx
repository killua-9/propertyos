// Monthly community report view, shared by the back office and (later) the owner portal.
import type { CommunityReport } from "@/lib/community-report";
import { fmtDate, Money, StatusBadge } from "./ui";

const MEETING_LABEL: Record<string, string> = { AGM: "AGM", SGM: "Special general meeting", TRUSTEE: "Trustee meeting" };

export const printCss = `
@media print {
  @page { size: A4; margin: 14mm; }
  aside, nav, .no-print { display: none !important; }
  main { padding: 0 !important; }
  body { background: #fff !important; }
  .report-section { break-inside: avoid; box-shadow: none !important; }
}`;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="report-section rounded-xl border border-neutral-200 bg-white p-5 shadow-sm">
      <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-brand-700">{title}</h3>
      {children}
    </section>
  );
}

function Kpi({ label, value, tone }: { label: string; value: React.ReactNode; tone?: "good" | "warn" | "bad" }) {
  const cls = tone === "good" ? "text-emerald-700" : tone === "warn" ? "text-amber-700" : tone === "bad" ? "text-red-700" : "";
  return (
    <div className="rounded-lg bg-neutral-50 p-3">
      <div className="text-xs text-neutral-500">{label}</div>
      <div className={`mt-1 text-lg font-semibold tabular ${cls}`}>{value}</div>
    </div>
  );
}

export function CommunityReportView({ report, showUnits = true }: { report: CommunityReport; showUnits?: boolean }) {
  const { compliance: c, finances: f, operations: o, meetings: m } = report;
  const score = c.score.pct;
  return (
    <div className="space-y-5">
      <header className="report-section rounded-xl bg-brand-700 p-6 text-white">
        <div className="text-xs uppercase tracking-widest opacity-80">Monthly community report</div>
        <h2 className="mt-1 text-2xl font-semibold">{report.property.name}</h2>
        <div className="mt-1 text-sm opacity-90">
          {report.label}
          {report.property.schemeNumber ? ` · Scheme ${report.property.schemeNumber}` : ""} · Prepared by {report.property.orgName}
        </div>
      </header>

      <div className="grid gap-5 md:grid-cols-2">
        {report.scheme && (
          <Section title="Compliance">
            <div className="grid grid-cols-3 gap-3">
              <Kpi label="Score" value={score === null ? "n/a" : `${score}%`} tone={score === null ? undefined : score >= 90 ? "good" : score >= 60 ? "warn" : "bad"} />
              <Kpi label="Overdue" value={c.overdue.length} tone={c.overdue.length ? "bad" : "good"} />
              <Kpi label="Done this month" value={c.doneThisMonth.length} />
            </div>
            {c.overdue.length > 0 && (
              <ul className="mt-3 space-y-1 text-sm">
                {c.overdue.map((i) => (
                  <li key={i.id} className="flex justify-between gap-2">
                    <span>{i.title}</span>
                    <span className="whitespace-nowrap text-xs text-red-700">due {fmtDate(i.dueDate)}</span>
                  </li>
                ))}
              </ul>
            )}
            {c.upcoming.length > 0 && (
              <>
                <div className="mt-3 text-xs font-medium uppercase text-neutral-500">Coming up (90 days)</div>
                <ul className="mt-1 space-y-1 text-sm">
                  {c.upcoming.map((i) => (
                    <li key={i.id} className="flex justify-between gap-2">
                      <span>{i.title}</span>
                      <span className="whitespace-nowrap text-xs text-neutral-500">{fmtDate(i.dueDate)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Section>
        )}

        <Section title="Finances">
          <div className="grid grid-cols-2 gap-3">
            <Kpi label="Bank balance" value={<Money cents={f.bank} />} />
            {report.scheme ? <Kpi label="Reserve investment" value={<Money cents={f.reserve} />} /> : <Kpi label="Deposits held" value={<Money cents={f.depositsHeld} />} />}
            <Kpi label="Income this month" value={<Money cents={f.monthIncome} />} />
            <Kpi label="Expenses this month" value={<Money cents={f.monthExpense} />} />
          </div>
          <div className="mt-3 text-xs text-neutral-500">Creditors outstanding: <Money cents={f.creditors} /></div>
        </Section>

        <Section title="Debtors">
          <div className="grid grid-cols-2 gap-3">
            <Kpi label="Total owed" value={<Money cents={f.debtors} />} tone={f.debtors > 0 ? "warn" : "good"} />
            <Kpi label="Units in arrears" value={f.unitsInArrears} />
          </div>
          <table className="mt-3 w-full text-sm">
            <tbody className="divide-y divide-neutral-100">
              {[
                ["Current", f.buckets.current],
                ["30 days", f.buckets.d30],
                ["60 days", f.buckets.d60],
                ["90 days", f.buckets.d90],
                ["120+ days", f.buckets.d120plus],
              ].map(([l, v]) => (
                <tr key={l as string}>
                  <td className="py-1 text-neutral-600">{l}</td>
                  <td className="py-1 text-right">
                    <Money cents={v as number} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {showUnits && f.topArrears.length > 0 && (
            <div className="mt-3 text-xs text-neutral-500">Largest: {f.topArrears.map((a) => `${a.unit} (${(a.total / 100).toLocaleString("en-NA", { maximumFractionDigits: 0 })})`).join(", ")}</div>
          )}
        </Section>

        <Section title="Operations">
          <div className="grid grid-cols-3 gap-3">
            <Kpi label="Open work orders" value={o.openWorkOrders} tone={o.urgentOpen ? "warn" : undefined} />
            <Kpi label="Opened" value={o.openedThisMonth} />
            <Kpi label="Completed" value={o.completedThisMonth} />
          </div>
          {o.oldestOpen.length > 0 && (
            <ul className="mt-3 space-y-1 text-sm">
              {o.oldestOpen.map((w, i) => (
                <li key={i} className="flex justify-between gap-2">
                  <span>{w.title}</span>
                  <StatusBadge status={w.status} />
                </li>
              ))}
            </ul>
          )}
          {report.scheme && (
            <div className="mt-3 text-sm">
              <span className="font-medium">Rule enforcement:</span> {o.penalties.length === 0 ? "no penalties issued this month." : `${o.penalties.length} penalt${o.penalties.length === 1 ? "y" : "ies"} or warnings issued.`}
            </div>
          )}
          {o.transfers.length > 0 && (
            <div className="mt-2 text-sm">
              <span className="font-medium">Transfers in progress:</span> {o.transfers.map((t) => `${t.unit} (${t.status})`).join("; ")}
            </div>
          )}
        </Section>
      </div>

      {f.budget && f.budget.lines.length > 0 && (
        <Section title={`Budget vs actual, FY${f.budget.year} (${f.budget.monthsElapsed} of 12 months)`}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase text-neutral-500">
                  <th className="py-1">Account</th>
                  <th className="py-1 text-right">Budget YTD</th>
                  <th className="py-1 text-right">Actual YTD</th>
                  <th className="py-1 text-right">Variance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {f.budget.lines.map((l) => (
                  <tr key={l.account}>
                    <td className="py-1">{l.account}</td>
                    <td className="py-1 text-right">
                      <Money cents={l.budgetYtd} />
                    </td>
                    <td className="py-1 text-right">
                      <Money cents={l.actual} />
                    </td>
                    <td className="py-1 text-right">
                      <Money cents={l.variance} className={l.variance >= 0 ? "text-emerald-700" : ""} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-neutral-500">Positive variance is favourable (more income or less spending than budgeted). Budget YTD is the annual amount pro rata.</p>
        </Section>
      )}

      {report.scheme && (
        <Section title="Meetings">
          {m.upcoming.length === 0 && m.recent.length === 0 && <p className="text-sm text-neutral-500">No meetings scheduled.</p>}
          {m.upcoming.length > 0 && (
            <ul className="space-y-1 text-sm">
              {m.upcoming.map((x) => (
                <li key={x.id} className="flex flex-wrap justify-between gap-2">
                  <span>
                    <span className="font-medium">{fmtDate(x.scheduledAt)}</span> · {x.title} <span className="text-xs text-neutral-500">({MEETING_LABEL[x.type] ?? x.type})</span>
                  </span>
                  <span className="text-xs text-neutral-500">{x.noticeSentAt ? `Notice sent ${fmtDate(x.noticeSentAt)}` : "Notice not yet sent"}</span>
                </li>
              ))}
            </ul>
          )}
          {m.recent.length > 0 && (
            <div className="mt-3">
              <div className="text-xs font-medium uppercase text-neutral-500">Recent decisions</div>
              {m.recent.map((x) => (
                <div key={x.id} className="mt-1 text-sm">
                  <span className="font-medium">{x.title}</span> ({fmtDate(x.scheduledAt)}){x.minutesApproved ? "" : ", minutes pending"}:{" "}
                  {x.resolutions.length ? x.resolutions.map((r) => `${r.title} (${r.status.toLowerCase()})`).join("; ") : "no resolutions"}
                </div>
              ))}
            </div>
          )}
        </Section>
      )}

      <p className="text-center text-xs text-neutral-400">Generated {fmtDate(report.generatedAt)} by PropertyOS. Figures are from the managing agent&apos;s trust ledger at month-end.</p>
    </div>
  );
}
