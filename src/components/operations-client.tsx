"use client";
// Small interactive bits for the operations module.
import { useActionState } from "react";
import { Button, Notice } from "./ui";

export type InviteState = { ok: true; email: string; password: string | null; message: string } | { ok: false; error: string } | null;

/** "Invite to portal" button. The temporary password is shown once, only in this response. */
export function InviteForm({ action, partyId, label = "Invite to portal" }: { action: (prev: InviteState, fd: FormData) => Promise<InviteState>; partyId: string; label?: string }) {
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <div className="space-y-3">
      {state?.ok === false && <Notice tone="red">{state.error}</Notice>}
      {state?.ok && (
        <Notice tone="green">
          <p>{state.message}</p>
          {state.password && (
            <p className="mt-2">
              Login: <strong>{state.email}</strong>
              <br />
              Temporary password: <code className="rounded bg-white px-1 py-0.5 font-mono text-base">{state.password}</code>
              <br />
              <span className="text-xs">Copy it now and share it securely. It will not be shown again.</span>
            </p>
          )}
        </Notice>
      )}
      {!state?.ok && (
        <form action={formAction}>
          <input type="hidden" name="partyId" value={partyId} />
          <Button type="submit" disabled={pending}>
            {pending ? "Creating login..." : label}
          </Button>
        </form>
      )}
    </div>
  );
}
