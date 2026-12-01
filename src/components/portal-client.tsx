"use client";
// Small interactive bits for the portal (navigation active state, print button).
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "./ui";

export type PortalNavItem = { href: string; label: string; icon: string; exact?: boolean };

function isActive(path: string, i: PortalNavItem) {
  return i.exact ? path === i.href : path === i.href || path.startsWith(i.href + "/");
}

const ICONS: Record<string, string> = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z",
  statement: "M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7",
  wrench: "M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z",
  doc: "M7 3h7l5 5v13H7zM14 3v5h5",
  people: "M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm8 0a2.5 2.5 0 1 0 0-5M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M17 14c2.2.3 4 2.6 4 5.5",
  shield: "M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6zM9 12l2 2 4-4",
};

function Icon({ name }: { name: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d={ICONS[name] ?? ICONS.home} />
    </svg>
  );
}

/** Bottom tab bar on phones, inline links on larger screens. */
export function PortalNav({ items, variant }: { items: PortalNavItem[]; variant: "top" | "bottom" }) {
  const path = usePathname();
  if (variant === "top")
    return (
      <nav className="hidden gap-1 lg:flex" aria-label="Portal">
        {items.map((i) => (
          <Link
            key={i.href}
            href={i.href}
            className={cn("rounded-lg px-3 py-2 text-sm font-medium", isActive(path, i) ? "bg-brand-50 text-brand-700" : "text-neutral-700 hover:bg-neutral-100")}
          >
            {i.label}
          </Link>
        ))}
      </nav>
    );
  return (
      <nav
        className="fixed inset-x-0 bottom-0 z-20 flex border-t border-neutral-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden print:hidden"
        aria-label="Portal"
      >
        {items.map((i) => (
          <Link
            key={i.href}
            href={i.href}
            className={cn("flex min-w-0 flex-1 flex-col items-center gap-0.5 py-2 text-[11px] font-medium", isActive(path, i) ? "text-brand-700" : "text-neutral-500")}
          >
            <Icon name={i.icon} />
            <span className="truncate">{i.label}</span>
          </Link>
        ))}
      </nav>
  );
}

export function PrintButton({ label = "Print or save as PDF" }: { label?: string }) {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="inline-flex items-center justify-center rounded-lg bg-white px-3 py-2 text-sm font-medium text-neutral-800 shadow-sm ring-1 ring-inset ring-neutral-300 hover:bg-neutral-50 print:hidden"
    >
      {label}
    </button>
  );
}
