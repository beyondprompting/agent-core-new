"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { BrandLogo } from "@/app/components/BrandLogo";
import { UserMenu } from "@/app/components/UserMenu";
import { SwitchThemeButton } from "@/app/components/ui/SwitchThemeButton";
import { LoadingScreen } from "@/app/components/LoadingScreen";
import { ClientCollapsedSidebar } from "./ClientCollapsedSidebar";

/** Portal frame: same tokens and components as the internal editor, without internal navigation. */
export function ClientShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const access = useQuery(api.qaVisual.clientPortal.campaigns);
  const profile = useQuery(api.data.userAccess.viewerAccessProfile);
  if (access === undefined) return <LoadingScreen />;

  // Only the client campaigns list page uses the collapsed left sidebar.
  const useCollapsedSidebar = pathname === "/workspace/reviews";

  return (
    <div className="qa-visual">
      <div className={useCollapsedSidebar ? "flex min-h-dvh" : undefined}>
        {useCollapsedSidebar && <ClientCollapsedSidebar />}
        <div
          className={`workspace qa-portal${useCollapsedSidebar ? " min-w-0 flex-1" : ""}`}
        >
          <header className="qa-portal-top">
            <Link
              href="/workspace/reviews"
              aria-label="Revisiones"
              className={useCollapsedSidebar ? "md:hidden" : undefined}
            >
              <BrandLogo />
            </Link>
            <span
              className={`qa-portal-divider${useCollapsedSidebar ? " md:hidden" : ""}`}
            />
            <b>Revisión de piezas</b>
            <span className="qa-grow" />
            {profile?.kind === "external" && profile.canAccessExternalRequests && (
              <Link href="/workspace/requests" className="qa-link">
                Mis tareas
              </Link>
            )}
            {access.mode === "preview" && (
              <span
                className="qa-chip tone-progress"
                title="Ves lo mismo que el cliente, sin poder comentar ni decidir"
              >
                Vista previa interna
              </span>
            )}
            <div
              className={
                useCollapsedSidebar
                  ? "flex items-center gap-3 md:hidden"
                  : "flex items-center gap-3"
              }
            >
              <SwitchThemeButton />
              <UserMenu />
            </div>
          </header>
          {access.mode === null ? (
            <div className="qa-portal-empty">
              <b>No tenés revisiones disponibles</b>
              <p>
                Si esperabas ver piezas, pedile a la agencia que te dé acceso a
                la revisión de piezas.
              </p>
            </div>
          ) : (
            children
          )}
        </div>
      </div>
    </div>
  );
}
