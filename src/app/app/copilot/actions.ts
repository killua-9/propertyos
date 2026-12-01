"use server";
import { audit, requireStaff } from "@/lib/auth";
import { askCopilot, sanitizeHistory, type CopilotAnswer } from "@/lib/copilot";

/** Ask the copilot. Read-only: it only reads the staff member's own organisation. */
export async function askCopilotAction(question: string, history: unknown): Promise<CopilotAnswer> {
  const v = await requireStaff();
  const q = String(question ?? "").trim().slice(0, 2000);
  if (!q) return { answer: "Please type a question.", mode: "fallback" };
  const res = await askCopilot({ orgId: v.staff.orgId, orgName: v.staff.orgName, question: q, history: sanitizeHistory(history) });
  // Log the question (not the answer) for traceability of AI use.
  await audit(v.staff.orgId, v.user.id, "copilot.ask", "Copilot", undefined, { question: q.slice(0, 500), mode: res.mode });
  return res;
}
