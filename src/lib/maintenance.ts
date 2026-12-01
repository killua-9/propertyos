// Maintenance work orders: status workflow and SLA ageing. Pure logic, no DB access.

export const WORK_ORDER_STATUSES = ["OPEN", "QUOTING", "APPROVED", "IN_PROGRESS", "DONE", "CANCELLED"] as const;
export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number];

export const ACTIVE_STATUSES: WorkOrderStatus[] = ["OPEN", "QUOTING", "APPROVED", "IN_PROGRESS"];

export const PRIORITIES = ["URGENT", "HIGH", "NORMAL", "LOW"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const CATEGORIES = ["PLUMBING", "ELECTRICAL", "GARDEN", "SECURITY", "ROOF", "PAINT", "GENERAL"] as const;

/** Days a job may stay open before it counts as overdue. */
export const SLA_DAYS: Record<Priority, number> = { URGENT: 1, HIGH: 3, NORMAL: 10, LOW: 30 };

export const STATUS_LABEL: Record<WorkOrderStatus, string> = {
  OPEN: "Open",
  QUOTING: "Getting quotes",
  APPROVED: "Approved",
  IN_PROGRESS: "In progress",
  DONE: "Done",
  CANCELLED: "Cancelled",
};

/** Allowed next statuses. DONE and CANCELLED can be reopened. */
const TRANSITIONS: Record<WorkOrderStatus, WorkOrderStatus[]> = {
  OPEN: ["QUOTING", "APPROVED", "IN_PROGRESS", "CANCELLED"],
  QUOTING: ["APPROVED", "OPEN", "CANCELLED"],
  APPROVED: ["IN_PROGRESS", "QUOTING", "CANCELLED"],
  IN_PROGRESS: ["DONE", "CANCELLED"],
  DONE: ["IN_PROGRESS"],
  CANCELLED: ["OPEN"],
};

export function isStatus(s: string): s is WorkOrderStatus {
  return (WORK_ORDER_STATUSES as readonly string[]).includes(s);
}

export function isPriority(s: string): s is Priority {
  return (PRIORITIES as readonly string[]).includes(s);
}

export function nextStatuses(status: string): WorkOrderStatus[] {
  return isStatus(status) ? TRANSITIONS[status] : [];
}

export function canTransition(from: string, to: string) {
  return nextStatuses(from).includes(to as WorkOrderStatus);
}

const DAY = 86_400_000;

/** Whole days between two instants (floored, never negative). */
export function daysBetween(from: Date, to: Date) {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / DAY));
}

export type SlaInput = { createdAt: Date; completedAt?: Date | null; priority: string; status: string };

export type SlaResult = {
  /** days the job has been (or was) open */
  ageDays: number;
  slaDays: number;
  /** when the job should be done by */
  dueAt: Date;
  overdue: boolean;
  /** days past the SLA (0 when within SLA) */
  overdueByDays: number;
  /** closed jobs: was it finished within SLA? */
  metSla: boolean | null;
};

/**
 * SLA age for a work order. Open jobs age until now; done jobs age until completion.
 * Cancelled jobs are never overdue.
 */
export function slaFor(wo: SlaInput, now: Date = new Date()): SlaResult {
  const slaDays = SLA_DAYS[isPriority(wo.priority) ? wo.priority : "NORMAL"];
  const end = wo.status === "DONE" && wo.completedAt ? wo.completedAt : now;
  const elapsedMs = Math.max(0, end.getTime() - wo.createdAt.getTime());
  const ageDays = Math.floor(elapsedMs / DAY);
  const dueAt = new Date(wo.createdAt.getTime() + slaDays * DAY);
  const late = elapsedMs > slaDays * DAY;
  const active = ACTIVE_STATUSES.includes(wo.status as WorkOrderStatus);
  const overdue = active && late;
  return {
    ageDays,
    slaDays,
    dueAt,
    overdue,
    overdueByDays: overdue ? Math.max(1, Math.ceil((elapsedMs - slaDays * DAY) / DAY)) : 0,
    metSla: wo.status === "DONE" ? !late : null,
  };
}

/** Sort for work queues: overdue first, then priority, then oldest. */
export function queueOrder<T extends SlaInput>(items: T[], now: Date = new Date()): T[] {
  const rank = (p: string) => (isPriority(p) ? PRIORITIES.indexOf(p) : 2);
  return [...items].sort((a, b) => {
    const oa = slaFor(a, now).overdue ? 0 : 1;
    const ob = slaFor(b, now).overdue ? 0 : 1;
    return oa - ob || rank(a.priority) - rank(b.priority) || a.createdAt.getTime() - b.createdAt.getTime();
  });
}

/** Counts for dashboards. */
export function slaSummary(items: SlaInput[], now: Date = new Date()) {
  let open = 0;
  let overdue = 0;
  let urgent = 0;
  for (const wo of items) {
    if (!ACTIVE_STATUSES.includes(wo.status as WorkOrderStatus)) continue;
    open++;
    if (slaFor(wo, now).overdue) overdue++;
    if (wo.priority === "URGENT") urgent++;
  }
  return { open, overdue, urgent };
}

/** Update text written to the timeline when the status changes. */
export function statusChangeNote(from: string, to: string) {
  const f = isStatus(from) ? STATUS_LABEL[from] : from;
  const t = isStatus(to) ? STATUS_LABEL[to] : to;
  return `Status changed from ${f} to ${t}.`;
}
