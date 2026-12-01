import { requireStaff } from "@/lib/auth";
import { Card, Notice, PageHeader } from "@/components/ui";
import { CopilotChat } from "@/components/copilot-chat";

export default async function CopilotPage() {
  await requireStaff();
  const hasKey = !!process.env.ANTHROPIC_API_KEY;
  return (
    <div className="max-w-3xl">
      <PageHeader title="AI copilot" subtitle="Ask about your portfolio in plain language. The copilot reads a snapshot of your data and never changes anything." />
      {!hasKey && (
        <div className="mb-4">
          <Notice tone="amber">Running in basic mode: it answers common questions (arrears, bank balances, invoices, compliance, leases, arrears letters). Add ANTHROPIC_API_KEY on the server for full AI answers.</Notice>
        </div>
      )}
      <Card>
        <CopilotChat />
      </Card>
    </div>
  );
}
