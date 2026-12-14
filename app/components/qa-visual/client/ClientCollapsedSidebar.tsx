"use client";

import Link from "next/link";
import { AgencyMark } from "@/app/components/AgencyMark";
import { UserMenu } from "@/app/components/UserMenu";
import { SwitchThemeButton } from "@/app/components/ui/SwitchThemeButton";

/**
 * Collapsed left sidebar for the client campaigns portal home, matching the
 * internal delivery user's collapsed sidebar (small tenant mark at top,
 * user menu and theme switch at bottom).
 */
export function ClientCollapsedSidebar() {
  return (
    <aside
      aria-label="Navegación del portal"
      className="sticky top-0 hidden h-dvh w-16 shrink-0 flex-col border-r border-border bg-card md:flex"
    >
      <div className="flex h-14 shrink-0 items-center justify-center border-b border-border px-3">
        <Link
          href="/workspace/reviews"
          aria-label="Revisiones"
          className="flex items-center justify-center"
        >
          <AgencyMark className="h-7 w-auto shrink-0 text-foreground" />
        </Link>
      </div>

      <div className="mt-auto flex shrink-0 flex-col items-center justify-between gap-2 border-t border-border bg-card px-1 py-3">
        <UserMenu />
        <SwitchThemeButton />
      </div>
    </aside>
  );
}
