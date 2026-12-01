// Server-friendly portal building blocks (payment instructions, request progress).
import { Badge, Money, cn } from "./ui";
import { workOrderProgress } from "@/lib/portal-access";

export function HowToPay({ bankName, bankAccount, reference, payee, balanceCents }: { bankName: string | null; bankAccount: string | null; reference: string; payee: string; balanceCents: number }) {
  return (
    <div className="rounded-lg bg-neutral-50 p-4 text-sm">
      <div className="mb-2 font-medium text-neutral-800">How to pay</div>
      {bankName && bankAccount ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          <dt className="text-neutral-500">Account name</dt>
          <dd className="font-medium">{payee}</dd>
          <dt className="text-neutral-500">Bank</dt>
          <dd className="font-medium">{bankName}</dd>
          <dt className="text-neutral-500">Account number</dt>
          <dd className="font-mono font-medium">{bankAccount}</dd>
          <dt className="text-neutral-500">Reference</dt>
          <dd className="font-mono text-base font-semibold text-brand-700">{reference}</dd>
          {balanceCents > 0 && (
            <>
              <dt className="text-neutral-500">Amount</dt>
              <dd className="font-medium">
                <Money cents={balanceCents} />
              </dd>
            </>
          )}
        </dl>
      ) : (
        <p className="text-neutral-600">
          Bank details are not loaded yet. Please ask your managing agent, and always use reference <span className="font-mono font-semibold">{reference}</span>.
        </p>
      )}
      <p className="mt-3 text-xs text-neutral-500">Always use your reference so your payment is allocated to your account automatically.</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" disabled className="cursor-not-allowed rounded-lg bg-brand-500 px-3 py-2 text-sm font-medium text-white opacity-50">
          Pay online
        </button>
        <span className="text-xs text-neutral-500">Coming soon: card and instant EFT</span>
      </div>
    </div>
  );
}

export function RequestProgress({ status }: { status: string }) {
  if (status === "CANCELLED") return <Badge tone="gray">cancelled</Badge>;
  const steps = workOrderProgress(status);
  return (
    <ol className="flex items-center gap-1" aria-label="Progress">
      {steps.map((s, i) => (
        <li key={s.key} className="flex flex-1 items-center gap-1">
          <span
            title={s.label}
            className={cn(
              "h-2 flex-1 rounded-full",
              s.state === "done" ? "bg-brand-500" : s.state === "current" ? "bg-amber-400" : "bg-neutral-200",
            )}
          />
          {i === steps.length - 1 && <span className="sr-only">{s.label}</span>}
        </li>
      ))}
    </ol>
  );
}

export function progressLabel(status: string) {
  const cur = workOrderProgress(status).find((s) => s.state === "current" || (s.key === "DONE" && s.state === "done"));
  return status === "CANCELLED" ? "Cancelled" : (cur?.label ?? status);
}

export function EmptyState({ children }: { children: React.ReactNode }) {
  return <p className="rounded-lg border border-dashed border-neutral-300 px-4 py-6 text-center text-sm text-neutral-500">{children}</p>;
}
