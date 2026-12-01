import { requireStaff } from "@/lib/auth";
import { SideNav } from "@/components/nav";

export default async function StaffLayout({ children }: { children: React.ReactNode }) {
  const v = await requireStaff();
  return (
    <div className="flex min-h-screen">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-neutral-200 bg-white p-4 md:flex">
        <div className="mb-6 px-3">
          <div className="text-lg font-semibold text-brand-600">PropertyOS</div>
          <div className="truncate text-xs text-neutral-500">{v.staff.orgName}</div>
        </div>
        <SideNav
          items={[
            { href: "/app", label: "Dashboard", exact: true },
            { href: "/app/properties", label: "Properties" },
            { href: "/app/parties", label: "People and suppliers" },
            { href: "/app/maintenance", label: "Maintenance" },
            { href: "/app/messages", label: "Messages" },
            { href: "/app/copilot", label: "AI copilot" },
          ]}
        />
        <div className="mt-auto border-t border-neutral-200 pt-4 text-sm">
          <div className="px-3 font-medium">{v.user.name}</div>
          <div className="px-3 text-xs text-neutral-500">{v.staff.role.replace("_", " ").toLowerCase()}</div>
          <form action="/logout" method="post" className="mt-2 px-3">
            <button className="text-xs text-neutral-500 hover:text-neutral-900">Sign out</button>
          </form>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-6 md:p-8">{children}</main>
    </div>
  );
}
