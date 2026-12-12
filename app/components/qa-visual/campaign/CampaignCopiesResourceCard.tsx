"use client";

import { useState } from "react";
import { useAction, useQuery } from "convex/react";
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";

export function CampaignCopiesResourceCard({
  campaignId,
}: {
  campaignId: string;
}) {
  const typedCampaignId = campaignId as Id<"qaVisualCampaigns">;
  const data = useQuery(api.qaVisual.copies.listForCampaign, {
    campaignId: typedCampaignId,
  });
  const syncFromDrive = useAction(api.qaVisual.copiesActions.syncFromDrive);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  if (data === undefined || data === null) return null;

  const { copiesSync, blocks, hasCopiesSelection } = data;
  const docName =
    copiesSync?.docName ?? blocks[0]?.sourceFileName ?? null;

  // Hide only if the campaign has no copies folder configured and no sync info
  if (!hasCopiesSelection && !copiesSync && blocks.length === 0) {
    return (
      <div className="resource-card">
        <span className="document-icon">
          <FileText size={20} />
        </span>
        <div>
          <strong>Copies de la campaña</strong>
          <span>DOCX · COPIES (opcional)</span>
        </div>
        <p style={{ opacity: 0.7 }}>No configurado</p>
      </div>
    );
  }

  const isSyncing = copiesSync?.status === "syncing" || retrying;
  const isWarning = copiesSync?.status === "warning";
  const isError = copiesSync?.status === "error" || Boolean(retryError);
  const isReady = copiesSync?.status === "ready";
  const showRetry =
    !isSyncing &&
    (isWarning || isError || (hasCopiesSelection && !copiesSync && blocks.length === 0));

  async function handleRetry() {
    setRetrying(true);
    setRetryError(null);
    try {
      await syncFromDrive({ campaignId: typedCampaignId, writeToCsv: true });
    } catch (e) {
      setRetryError(
        e instanceof Error
          ? e.message
          : "No se pudieron sincronizar los copies.",
      );
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div className="resource-card" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <span className="document-icon">
          <FileText size={20} />
        </span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <strong>Copies de la campaña</strong>
          <span>DOCX · COPIES</span>
        </div>
      </div>

      <p style={{ margin: 0 }}>{docName ?? "Documento de copies"}</p>

      {isSyncing && (
        <div
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 12,
            opacity: 0.85,
          }}
        >
          <Loader2 size={13} className="spin" />
          <span>Sincronizando copies de la campaña…</span>
        </div>
      )}

      {!isSyncing && isReady && copiesSync?.message && (
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 6,
            fontSize: 12,
            color: "#16a34a",
          }}
        >
          <CheckCircle2 size={13} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{copiesSync.message}</span>
        </div>
      )}

      {!isSyncing && (isWarning || isError) && (
        <div
          role={isError ? "alert" : "status"}
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 6,
            fontSize: 12,
            padding: "7px 9px",
            borderRadius: 6,
            background: isError
              ? "rgba(239, 68, 68, 0.08)"
              : "rgba(234, 179, 8, 0.08)",
            border: `1px solid ${isError ? "rgba(239, 68, 68, 0.3)" : "rgba(234, 179, 8, 0.3)"}`,
            color: isError ? "#ef4444" : "inherit",
          }}
        >
          <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{retryError ?? copiesSync?.message}</span>
        </div>
      )}

      {showRetry && (
        <button
          type="button"
          className="secondary-btn"
          onClick={handleRetry}
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
            fontSize: 12,
          }}
        >
          <RefreshCw size={12} />
          {isWarning || isError ? "Reintentar sincronización" : "Sincronizar copies"}
        </button>
      )}
    </div>
  );
}
