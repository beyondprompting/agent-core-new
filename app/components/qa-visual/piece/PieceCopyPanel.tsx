"use client";

import { useMemo, useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import {
  FileSpreadsheet,
  Loader2,
  RefreshCw,
  Sparkles,
  AlertTriangle,
} from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { parseCopyRulesFromMatrix } from "@/convex/qaVisual/model/copies";
import { CopyItemCard } from "./CopyItemCard";
import { CopyFindingList } from "./CopyFindingList";

export function PieceCopyPanel({
  campaignId,
  pieceName,
}: {
  campaignId: string;
  pieceName: string;
}) {
  const typedCampaignId = campaignId as Id<"qaVisualCampaigns">;
  const data = useQuery(api.qaVisual.copies.forPiece, {
    campaignId: typedCampaignId,
    pieceName,
  });
  const syncFromDrive = useAction(api.qaVisual.copiesActions.syncFromDrive);
  const analyzeCopies = useAction(api.qaVisual.copiesActions.analyzeCopies);
  const syncCsvColumn = useAction(api.qaVisual.copiesActions.syncCsvColumn);
  const linkPieceBlock = useMutation(api.qaVisual.copies.linkPieceBlock);

  const [busy, setBusy] = useState<null | "sync" | "analyze" | "analyzeAll" | "csv">(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pieceCopy = data?.pieceCopy ?? null;
  const blocks = data?.blocks ?? [];

  const rules = useMemo(
    () =>
      parseCopyRulesFromMatrix(
        pieceCopy?.matrixCopyRule,
        pieceCopy?.matrixCommentRule,
      ),
    [pieceCopy?.matrixCopyRule, pieceCopy?.matrixCommentRule],
  );

  async function handleSync() {
    setBusy("sync");
    setError(null);
    setFeedback(null);
    try {
      const res = await syncFromDrive({
        campaignId: typedCampaignId,
        writeToCsv: true,
      });
      setFeedback(
        res.csvSyncWarning
          ? `Sincronizado (${res.linkedPieces}/${res.totalPieces} piezas con copy). ${res.csvSyncWarning}`
          : `Sincronizado: ${res.linkedPieces}/${res.totalPieces} piezas con copy${res.csvSynced ? ` · columna ${res.csvColumnName} actualizada en el CSV (${res.csvUpdatedRows} filas)` : ""}.`,
      );
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "No se pudieron sincronizar los copies.",
      );
    } finally {
      setBusy(null);
    }
  }

  async function handleAnalyze(all: boolean) {
    setBusy(all ? "analyzeAll" : "analyze");
    setError(null);
    setFeedback(null);
    try {
      const res = await analyzeCopies({
        campaignId: typedCampaignId,
        ...(all ? {} : { pieceName }),
      });
      setFeedback(
        `Revisión completa: ${res.analyzed} ${res.analyzed === 1 ? "pieza analizada" : "piezas analizadas"} (${res.passed} OK, ${res.withIssues} con observaciones).`,
      );
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "No se pudo completar el análisis de copies.",
      );
    } finally {
      setBusy(null);
    }
  }

  async function handleSyncCsv() {
    setBusy("csv");
    setError(null);
    setFeedback(null);
    try {
      const res = await syncCsvColumn({ campaignId: typedCampaignId });
      if (res.warning) setFeedback(res.warning);
      else
        setFeedback(
          `Columna ${res.columnName ?? "COPY"} actualizada en el CSV de Drive (${res.updatedRows} filas).`,
        );
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "No se pudo actualizar el CSV en Drive.",
      );
    } finally {
      setBusy(null);
    }
  }

  async function handleManualBlockChange(blockKey: string) {
    setError(null);
    setFeedback(null);
    try {
      await linkPieceBlock({
        campaignId: typedCampaignId,
        pieceName,
        ...(blockKey ? { blockKey } : {}),
      });
      setFeedback(
        blockKey
          ? "Bloque vinculado manualmente. Podés sincronizar la columna COPY del CSV cuando termines."
          : "Copy desvinculado de esta pieza.",
      );
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "No se pudo actualizar el vínculo.",
      );
    }
  }

  if (data === undefined) {
    return (
      <div style={{ padding: 16, fontSize: 13, opacity: 0.7 }}>
        Cargando copies…
      </div>
    );
  }

  return (
    <div
      style={{
        padding: 14,
        display: "flex",
        flexDirection: "column",
        gap: 14,
        overflowY: "auto",
        flex: 1,
      }}
    >
      {/* Actions bar */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        <button
          type="button"
          className="secondary-btn"
          disabled={busy !== null}
          onClick={handleSync}
          style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}
        >
          {busy === "sync" ? (
            <Loader2 size={13} className="spin" />
          ) : (
            <RefreshCw size={13} />
          )}
          Sincronizar copies
        </button>

        {pieceCopy && pieceCopy.items.length > 0 && (
          <button
            type="button"
            className="primary-btn"
            disabled={busy !== null}
            onClick={() => handleAnalyze(false)}
            style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}
          >
            {busy === "analyze" ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <Sparkles size={13} />
            )}
            Analizar copy
          </button>
        )}

        {blocks.length > 0 && (
          <button
            type="button"
            className="secondary-btn"
            disabled={busy !== null}
            onClick={handleSyncCsv}
            title="Escribir/actualizar la columna COPY en el CSV de producción en Drive"
            style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}
          >
            {busy === "csv" ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <FileSpreadsheet size={13} />
            )}
            Guardar en CSV
          </button>
        )}
      </div>

      {feedback && (
        <div
          role="status"
          style={{
            fontSize: 12,
            padding: "8px 10px",
            borderRadius: 6,
            background: "rgba(59, 130, 246, 0.08)",
            border: "1px solid rgba(59, 130, 246, 0.25)",
          }}
        >
          {feedback}
        </div>
      )}

      {error && (
        <div
          role="alert"
          style={{
            fontSize: 12,
            padding: "8px 10px",
            borderRadius: 6,
            background: "rgba(239, 68, 68, 0.08)",
            border: "1px solid rgba(239, 68, 68, 0.3)",
            color: "#dc2626",
          }}
        >
          {error}
        </div>
      )}

      {pieceCopy?.csvSyncWarning && (
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 6,
            fontSize: 11,
            padding: "7px 10px",
            borderRadius: 6,
            background: "rgba(234, 179, 8, 0.08)",
            border: "1px solid rgba(234, 179, 8, 0.3)",
          }}
        >
          <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{pieceCopy.csvSyncWarning}</span>
        </div>
      )}

      {/* Manual block selector */}
      {blocks.length > 0 && (
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, opacity: 0.8 }}>Bloque de copy vinculado</span>
          <select
            value={pieceCopy?.blockKey ?? ""}
            disabled={busy !== null}
            onChange={(e) => handleManualBlockChange(e.target.value)}
            style={{
              fontSize: 12,
              padding: "6px 8px",
              borderRadius: 6,
              border: "1px solid rgba(148, 163, 184, 0.35)",
              background: "transparent",
            }}
          >
            <option value="">Sin copy vinculado</option>
            {blocks.map((b) => (
              <option key={b.blockKey} value={b.blockKey}>
                {b.heading}
                {b.moment ? ` · ${b.moment}` : ""} ({b.itemCount})
              </option>
            ))}
          </select>
          {pieceCopy?.linkReason && (
            <span style={{ fontSize: 11, opacity: 0.65 }}>{pieceCopy.linkReason}</span>
          )}
        </label>
      )}

      {/* Matrix rules (COPY primary + COMENTARIOS secondary, copy-only) */}
      {(rules.copyRuleLines.length > 0 || rules.commentRuleLines.length > 0) && (
        <section style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <h4 style={{ margin: 0, fontSize: 11, letterSpacing: "0.04em", opacity: 0.7 }}>
            REGLAS DE COPY · MATRIZ EXCEL
          </h4>
          {rules.copyRuleLines.length > 0 && (
            <div style={{ fontSize: 12, padding: "8px 10px", borderRadius: 6, background: "rgba(148, 163, 184, 0.08)" }}>
              <strong style={{ fontSize: 11, display: "block", marginBottom: 3 }}>
                Columna COPY (principal)
              </strong>
              <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.4 }}>
                {rules.copyRuleLines.join("\n")}
              </div>
            </div>
          )}
          {rules.commentRuleLines.length > 0 && (
            <div style={{ fontSize: 12, padding: "8px 10px", borderRadius: 6, background: "rgba(148, 163, 184, 0.05)" }}>
              <strong style={{ fontSize: 11, display: "block", marginBottom: 3 }}>
                Columna COMENTARIOS (secundaria)
              </strong>
              <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.4, opacity: 0.85 }}>
                {rules.commentRuleLines.join("\n")}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Copy items with live char counters */}
      {pieceCopy && pieceCopy.items.length > 0 ? (
        <>
          <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <h4 style={{ margin: 0, fontSize: 11, letterSpacing: "0.04em", opacity: 0.7 }}>
              TEXTOS DEL COPY ({pieceCopy.items.length})
            </h4>
            {pieceCopy.items.map((item) => (
              <CopyItemCard key={item.id} item={item} rules={rules} />
            ))}
          </section>

          <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <h4 style={{ margin: 0, fontSize: 11, letterSpacing: "0.04em", opacity: 0.7 }}>
              REVISIÓN DE COPY
            </h4>
            <CopyFindingList
              findings={pieceCopy.qaFindings}
              qaStatus={pieceCopy.qaStatus}
              qaSummary={pieceCopy.qaSummary}
            />
          </section>
        </>
      ) : (
        <div
          style={{
            padding: 14,
            borderRadius: 8,
            border: "1px dashed rgba(148, 163, 184, 0.35)",
            fontSize: 12,
            opacity: 0.8,
            lineHeight: 1.5,
          }}
        >
          {blocks.length > 0 ? (
            <>
              Esta pieza todavía no tiene un bloque de copy vinculado. Elegí uno en el selector de arriba o hacé clic en <strong>Sincronizar copies</strong>.
            </>
          ) : (
            <>
              Todavía no se sincronizaron los copies de esta campaña. Hacé clic en <strong>Sincronizar copies</strong> para leer la carpeta opcional <strong>COPIES</strong> de Drive (o la columna <strong>COPY</strong> del CSV), vincularlos a cada pieza y actualizar el CSV.
            </>
          )}
        </div>
      )}
    </div>
  );
}
