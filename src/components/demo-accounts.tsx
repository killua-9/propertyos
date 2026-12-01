"use client";

// Demo account guide on the login page: what each login can see and what to try with it.
// "Use this login" fills the sign-in form above.

export type DemoAccount = {
  email: string;
  title: string;
  who: string;
  access: string[];
  tryThis: string[];
};

export const DEMO_PASSWORD = "demo1234";

export const DEMO_ACCOUNTS: DemoAccount[] = [
  {
    email: "agent@demo.na",
    title: "Managing agent",
    who: "Ndeshi Amukoto, admin at Demo Property Management. Sees all four demo properties.",
    access: [
      "Back office for schemes, the HOA and rentals",
      "Billing, finance, bank matching, budgets, debtors and supplier invoices",
      "Leases, rental applications, maintenance and penalties",
      "Meetings, compliance calendar and documents",
      "Messages by SMS, WhatsApp and email, plus the AI copilot",
    ],
    tryThis: [
      "Klein Windhoek Villas, Bank: match the 3 unmatched bank lines",
      "Debtors: see who is in arrears, then send an arrears reminder from Messages",
      "Meetings: send the notice for the draft special general meeting (SGM) about the roof levy",
      "Ludwigsdorf Flats, Leases: open a lease and review the rental applications",
      "AI copilot: ask \"Which units are most in arrears?\"",
    ],
  },
  {
    email: "bookkeeper@demo.na",
    title: "Bookkeeper",
    who: "Jan Coetzee, a second staff member at the same agency.",
    access: [
      "The same back office as the managing agent",
      "Separate bookkeeper permissions are not switched on in this demo yet",
    ],
    tryThis: [
      "Finance: run interest on arrears and check the trial balance",
      "Debtors: open a unit, capture a payment and see it on the statement",
    ],
  },
  {
    email: "trustee@demo.na",
    title: "Trustee (chairperson)",
    who: "Maria Shikongo, chair of Klein Windhoek Villas and owner of Unit 1.",
    access: [
      "Trustee portal: live balances, arrears and the levy roll",
      "Supplier invoice approvals (two trustee signatures needed)",
      "Compliance, open work orders, transfers and penalties",
      "Everything an owner sees for her own unit",
    ],
    tryThis: [
      "Trustee, Invoices: give the second approval on plumbing invoice KP-1187. It then posts to the books",
      "Approve or decline roof invoice DRW-2291, then log in as trustee2 to give the other signature",
      "Levy roll: see which owners are in arrears and can't vote",
    ],
  },
  {
    email: "trustee2@demo.na",
    title: "Trustee",
    who: "Werner Muller, trustee of Klein Windhoek Villas and owner of Unit 5.",
    access: ["The same trustee portal as the chairperson", "His own owner statement for Unit 5"],
    tryThis: [
      "Use with trustee@ to test two-signature approval on invoice DRW-2291",
      "Has already approved KP-1187, so that invoice only needs the chair",
    ],
  },
  {
    email: "owner@demo.na",
    title: "Owner",
    who: "Petrus Iipinge, owner of Unit 3 at Klein Windhoek Villas.",
    access: [
      "Own levy statement, balance and payment reference",
      "Report maintenance and follow it",
      "Scheme documents such as AGM minutes",
      "Meetings: notices, voting and proxies",
    ],
    tryThis: [
      "Statements: check the balance and payment reference",
      "Maintenance: report a problem, then see it appear for the agent",
      "Meetings: once the agent sends the SGM notice, vote or give a proxy",
    ],
  },
  {
    email: "tenant@demo.na",
    title: "Tenant",
    who: "Selma Nakale, renting Flat 2 at Ludwigsdorf Flats.",
    access: ["Own rent statement and payment reference", "Report maintenance and follow it", "Documents shared with tenants"],
    tryThis: [
      "Maintenance: follow the open \"Kitchen tap leaking\" job, or report a new one",
      "Statements: see rent charged and paid",
    ],
  },
];

export function DemoAccounts() {
  function use(email: string) {
    const form = document.getElementById("login-form");
    const e = form?.querySelector<HTMLInputElement>('input[name="email"]');
    const p = form?.querySelector<HTMLInputElement>('input[name="password"]');
    if (!e || !p) return;
    e.value = email;
    p.value = DEMO_PASSWORD;
    form?.scrollIntoView({ behavior: "smooth", block: "center" });
    form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
  }

  return (
    <section aria-labelledby="demo-accounts">
      <h2 id="demo-accounts" className="text-lg font-semibold tracking-tight">
        Demo accounts
      </h2>
      <p className="mt-1 text-sm text-neutral-600">
        Every login uses the password <span className="font-mono font-medium text-neutral-900">{DEMO_PASSWORD}</span>. Pick the one for what you want to test.
      </p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {DEMO_ACCOUNTS.map((a) => (
          <article key={a.email} className="flex min-w-0 flex-col rounded-xl border border-neutral-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-semibold">{a.title}</h3>
                <div className="break-all font-mono text-xs text-neutral-600">{a.email}</div>
              </div>
              <button
                type="button"
                onClick={() => use(a.email)}
                className="shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium text-brand-700 ring-1 ring-inset ring-brand-500/40 hover:bg-brand-500/10"
              >
                Use this login
              </button>
            </div>
            <p className="mt-2 text-sm text-neutral-600">{a.who}</p>
            <h4 className="mt-3 text-xs font-medium uppercase tracking-wide text-neutral-500">Can access</h4>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
              {a.access.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
            <h4 className="mt-3 text-xs font-medium uppercase tracking-wide text-neutral-500">Try this</h4>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
              {a.tryThis.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </section>
  );
}
