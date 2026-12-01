import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { createSession, getViewer, verifyPassword } from "@/lib/auth";
import { Button, Field, inputClass, Notice } from "@/components/ui";
import { DemoAccounts } from "@/components/demo-accounts";

async function login(formData: FormData) {
  "use server";
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  const user = await db.user.findUnique({ where: { email }, include: { memberships: true } });
  if (!user || !(await verifyPassword(password, user.passwordHash))) redirect("/login?error=invalid");
  await createSession(user.id);
  redirect(user.memberships.length ? "/app" : "/portal");
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const v = await getViewer();
  if (v) redirect(v.staff ? "/app" : "/portal");
  const { error } = await searchParams;
  return (
    <main className="mx-auto flex min-h-screen max-w-6xl flex-col gap-10 p-4 py-10 sm:p-6 lg:flex-row lg:items-start lg:py-16">
      <div className="w-full shrink-0 lg:sticky lg:top-16 lg:max-w-sm">
        <div className="mb-8 text-center">
          <div className="text-3xl font-semibold tracking-tight text-brand-600">PropertyOS</div>
          <p className="mt-2 text-sm text-neutral-600">Bodies corporate, HOAs and rentals, made for Namibia</p>
        </div>
        <form id="login-form" action={login} className="space-y-4 rounded-xl border border-neutral-200 bg-white p-6 shadow-sm">
          {error && <Notice tone="red">{error === "no-access" ? "This login has no access yet." : "Email or password is incorrect."}</Notice>}
          <Field label="Email">
            <input name="email" type="email" required autoComplete="email" className={inputClass} />
          </Field>
          <Field label="Password">
            <input name="password" type="password" required autoComplete="current-password" className={inputClass} />
          </Field>
          <Button type="submit" className="w-full">
            Sign in
          </Button>
        </form>
        <p className="mt-4 text-center text-xs text-neutral-500">New here? Pick a demo account and press &quot;Use this login&quot;.</p>
      </div>
      <div className="min-w-0 flex-1">
        <DemoAccounts />
      </div>
    </main>
  );
}
