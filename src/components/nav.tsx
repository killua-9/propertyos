"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "./ui";

export type NavItem = { href: string; label: string; exact?: boolean; show?: boolean };

/** Vertical sidebar navigation with active state. */
export function SideNav({ items }: { items: NavItem[] }) {
  const path = usePathname();
  return (
    <nav className="space-y-1">
      {items
        .filter((i) => i.show !== false)
        .map((i) => {
          const active = i.exact ? path === i.href : path === i.href || path.startsWith(i.href + "/");
          return (
            <Link
              key={i.href}
              href={i.href}
              className={cn(
                "block rounded-lg px-3 py-2 text-sm font-medium",
                active ? "bg-brand-50 text-brand-700" : "text-neutral-700 hover:bg-neutral-100",
              )}
            >
              {i.label}
            </Link>
          );
        })}
    </nav>
  );
}

/** Horizontal tab bar (used inside a property). */
export function TabNav({ items }: { items: NavItem[] }) {
  const path = usePathname();
  return (
    <nav className="-mx-1 mb-6 flex gap-1 overflow-x-auto border-b border-neutral-200">
      {items
        .filter((i) => i.show !== false)
        .map((i) => {
          const active = i.exact ? path === i.href : path === i.href || path.startsWith(i.href + "/");
          return (
            <Link
              key={i.href}
              href={i.href}
              className={cn(
                "whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium",
                active ? "border-brand-500 text-brand-700" : "border-transparent text-neutral-600 hover:text-neutral-900",
              )}
            >
              {i.label}
            </Link>
          );
        })}
    </nav>
  );
}
