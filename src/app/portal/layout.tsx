import Link from "next/link";
import { requirePortalUser } from "@/lib/auth";
import { PortalNav, type PortalNavItem } from "@/components/portal-client";

export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const v = await requirePortalUser();
  const items: PortalNavItem[] = [
    { href: "/portal", label: "Home", icon: "home", exact: true },
    { href: "/portal/statements", label: "Statements", icon: "statement" },
    { href: "/portal/maintenance", label: "Maintenance", icon: "wrench" },
    { href: "/portal/documents", label: "Documents", icon: "doc" },
    { href: "/portal/meetings", label: "Meetings", icon: "people" },
  ];
  if (v.trusteePropertyIds.length > 0) items.push({ href: "/portal/trustee", label: "Trustee", icon: "shield" });
  const firstName = v.user.name.split(" ")[0];
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-neutral-200 bg-white/95 backdrop-blur print:static print:border-0">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
          <Link href="/portal" className="text-lg font-semibold tracking-tight text-brand-600">
            PropertyOS
          </Link>
          <PortalNav items={items} variant="top" />
          <div className="flex items-center gap-3 text-sm print:hidden">
            <span className="hidden text-neutral-600 sm:inline" title={v.user.email}>
              {v.user.name}
            </span>
            <span className="text-neutral-600 sm:hidden">{firstName}</span>
            {v.staff && (
              <Link href="/app" className="text-brand-700 hover:underline">
                Back office
              </Link>
            )}
            <form action="/logout" method="post">
              <button className="rounded-lg px-2 py-1 text-neutral-500 ring-1 ring-inset ring-neutral-200 hover:bg-neutral-50 hover:text-neutral-900">Sign out</button>
            </form>
          </div>
        </div>
      </header>
      <PortalNav items={items} variant="bottom" />
      <main className="mx-auto max-w-5xl px-4 pb-28 pt-5 md:pt-8 lg:pb-12 print:p-0">{children}</main>
    </div>
  );
}
