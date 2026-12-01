import { staffProperty } from "@/lib/auth";
import { buildCommunityReport, currentMonth, monthRange, previousMonth } from "@/lib/community-report";
import { CommunityReportView, printCss } from "@/components/governance-report";
import { buttonClass } from "@/components/ui";
import { PrintButton } from "@/components/governance-print";

export default async function ReportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ month?: string }> }) {
  const { id } = await params;
  const { month: m } = await searchParams;
  await staffProperty(id);
  let month = m && /^\d{4}-\d{2}$/.test(m) ? m : previousMonth(currentMonth());
  try {
    monthRange(month);
  } catch {
    month = currentMonth();
  }
  const report = await buildCommunityReport(id, month);
  return (
    <div className="space-y-4">
      <style>{printCss}</style>
      <form className="no-print flex flex-wrap items-end gap-2">
        <label className="text-sm">
          <span className="mb-1 block font-medium text-neutral-700">Month</span>
          <input type="month" name="month" defaultValue={month} className="rounded-lg border border-neutral-300 px-3 py-2 text-sm" />
        </label>
        <button className={buttonClass("secondary")}>Show</button>
        <PrintButton />
        <span className="text-xs text-neutral-500">Use Print and choose “Save as PDF” to send it to owners.</span>
      </form>
      <CommunityReportView report={report} />
    </div>
  );
}
