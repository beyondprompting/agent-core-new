"use node";

import { ConvexError, v } from "convex/values";
import { action } from "../_generated/server";
import { internal } from "../_generated/api";
import {
  analyzePieceCopyWithAi,
  extractCopyBlocksFromDriveDoc,
  writeCopyColumnToDriveCsv,
} from "./driveCopies.node";
import { loadDriveMatrix, readFolderState } from "./driveSource.node";
import {
  evaluateCopyDeterministic,
  extractMatrixCopyColumns,
  formatCopyForCsv,
  matchPieceToCopyBlock,
  parseCopyRulesFromMatrix,
  type CopyBlock,
  type CopyItem,
} from "./model/copies";
import { linkOrders } from "./model/requirements";

const folderUrl = (id: string) =>
  `https://drive.google.com/drive/folders/${id}`;

type SyncCopiesResult = {
  ok: boolean;
  docName: string | null;
  blockCount: number;
  linkedPieces: number;
  totalPieces: number;
  csvColumnName: string;
  csvUpdatedRows: number;
  csvSynced: boolean;
  csvSyncWarning: string | null;
};

type SyncCsvColumnResult = {
  ok: boolean;
  columnName?: string;
  updatedRows: number;
  warning: string | null;
};

type AnalyzeCopiesResult = {
  analyzed: number;
  passed: number;
  withIssues: number;
};

export const syncFromDrive = action({
  args: {
    campaignId: v.id("qaVisualCampaigns"),
    writeToCsv: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    { campaignId, writeToCsv = true },
  ): Promise<SyncCopiesResult> => {
    const context = await ctx.runQuery(
      internal.qaVisual.copies.campaignSyncContext,
      { campaignId },
    );
    if (!context) throw new ConvexError("Campaña no disponible.");

    const state = await readFolderState(
      folderUrl(context.campaign.driveFolderId),
      context.campaign.sourceSelection ?? {},
    );
    if ("error" in state) {
      throw new ConvexError(state.error ?? "No se pudo leer la carpeta de Drive.");
    }

    // 1. Read matrix COPY + COMENTARIOS columns per row (ignoring REGLAS tab)
    const matrixCopyByRow = new Map<
      string,
      { copyRule: string; commentRule: string }
    >();
    let parsedMatrix: Awaited<ReturnType<typeof loadDriveMatrix>> | undefined;
    if (state.matrix) {
      parsedMatrix = await loadDriveMatrix(state.matrix);
      const extracted = extractMatrixCopyColumns(parsedMatrix.cells);
      for (const [row, val] of extracted.byRow) {
        matrixCopyByRow.set(row, val);
      }
    }

    // Map each piece to its matrix order row so we know its COPY + COMENTARIOS rules
    const overrideMap = new Map(
      context.overrides.map((o) => [o.pieceKey, o.row]),
    );
    const rowByPieceKey = new Map<string, string>();
    for (const p of context.pieces) {
      const overrideRow = overrideMap.get(p.key);
      if (overrideRow) {
        rowByPieceKey.set(p.key, overrideRow);
        continue;
      }
      if (p.production && parsedMatrix) {
        const linked = linkOrders(parsedMatrix, p.name, p.production);
        const resolvedRow =
          linked.rows.length === 1 ? linked.rows[0] : linked.byDate?.row;
        if (resolvedRow) {
          rowByPieceKey.set(p.key, resolvedRow);
        }
      }
    }

    // 2. Extract CopyBlocks from optional Drive COPIES doc (if present)
    let blocks: CopyBlock[] = [];
    const copyDoc = state.copyDoc;
    if (copyDoc) {
      blocks = await extractCopyBlocksFromDriveDoc(copyDoc);
    }

    const blockMap = new Map(blocks.map((b) => [b.blockKey, b]));
    const manualMap = new Map(
      context.manualLinks.map((m) => [m.pieceKey, m.blockKey]),
    );

    // 3. Link each piece -> block (manual > auto > CSV COPY fallback > none)
    const copyByPieceKey = new Map<string, string>();
    const pieceCopies = context.pieces.map((p) => {
      const row = rowByPieceKey.get(p.key);
      const matrixCell = row ? matrixCopyByRow.get(row) : undefined;
      const matrixCopyRule = matrixCell?.copyRule || undefined;
      const matrixCommentRule = matrixCell?.commentRule || undefined;
      const rules = parseCopyRulesFromMatrix(matrixCopyRule, matrixCommentRule);

      const manualBlockKey = manualMap.get(p.key);
      const manualBlock = manualBlockKey
        ? blockMap.get(manualBlockKey)
        : undefined;

      let chosenBlock: CopyBlock | undefined = manualBlock;
      let linkSource: "auto" | "manual" | "csv" | "none" = manualBlock
        ? "manual"
        : "none";
      let linkReason: string | undefined = manualBlock
        ? `Vinculado manualmente a «${manualBlock.heading}»`
        : undefined;
      let items: CopyItem[] = manualBlock ? manualBlock.items : [];

      if (!chosenBlock && blocks.length > 0) {
        const matched = matchPieceToCopyBlock(
          {
            pieceName: p.name,
            phase: p.production?.phase,
            channel: p.production?.channel,
            platform: p.production?.platform,
            format: p.production?.format,
            product: p.production?.product || p.product,
            dateAsset: p.production?.dateAsset || p.validity,
          },
          blocks,
        );
        if (matched) {
          chosenBlock = matched.block;
          items = matched.block.items;
          linkSource = "auto";
          linkReason = matched.reason;
        }
      }

      // Fallback: if no COPIES doc matched, read existing COPY/COPIES column from the CSV
      if (!items.length && p.production?.copy?.trim()) {
        items = [
          {
            id: `csv_${p.key}`,
            kind: "Copy",
            text: p.production.copy.trim(),
          },
        ];
        linkSource = "csv";
        linkReason = "Leído desde la columna COPY del CSV";
      }

      const formattedCsvText = formatCopyForCsv(items);
      if (formattedCsvText) {
        copyByPieceKey.set(p.key, formattedCsvText);
      }

      const detFindings = items.length
        ? evaluateCopyDeterministic(items, rules)
        : [];
      const qaStatus: "pending" | "passed" | "issues" | "no_copy" = !items.length
        ? "no_copy"
        : detFindings.length > 0
          ? "issues"
          : "pending";

      return {
        pieceKey: p.key,
        pieceName: p.name,
        ...(chosenBlock ? { blockKey: chosenBlock.blockKey } : {}),
        linkSource,
        ...(linkReason ? { linkReason } : {}),
        items,
        formattedCsvText,
        ...(matrixCopyRule ? { matrixCopyRule } : {}),
        ...(matrixCommentRule ? { matrixCommentRule } : {}),
        qaStatus,
        qaFindings: detFindings,
      };
    });

    // 4. Write COPY column into Drive CSV (if requested and CSV exists and we have copies)
    let csvSyncedAt: number | undefined;
    let csvSyncWarning: string | undefined;
    let csvUpdatedRows = 0;
    let csvColumnName = "COPY";

    if (writeToCsv && state.csv && copyByPieceKey.size > 0) {
      const writeResult = await writeCopyColumnToDriveCsv(
        state.csv,
        copyByPieceKey,
      );
      csvColumnName = writeResult.columnName;
      csvUpdatedRows = writeResult.updatedRows;
      if (writeResult.ok) {
        csvSyncedAt = Date.now();
      } else {
        csvSyncWarning = writeResult.warning;
      }
    }

    // 5. Persist blocks + piece copies in Convex
    await ctx.runMutation(internal.qaVisual.copies.saveSyncedCopies, {
      campaignId,
      blocks: blocks.map((b) => ({
        ...b,
        ...(copyDoc ? { sourceFileId: copyDoc.id } : {}),
        ...(copyDoc ? { sourceFileName: copyDoc.name } : {}),
        ...(copyDoc?.version ? { sourceVersion: copyDoc.version } : {}),
      })),
      pieceCopies,
      ...(csvSyncedAt ? { csvSyncedAt } : {}),
      ...(csvSyncWarning ? { csvSyncWarning } : {}),
    });

    return {
      ok: true,
      docName: copyDoc?.name ?? null,
      blockCount: blocks.length,
      linkedPieces: pieceCopies.filter((p) => p.items.length > 0).length,
      totalPieces: pieceCopies.length,
      csvColumnName,
      csvUpdatedRows,
      csvSynced: Boolean(csvSyncedAt),
      csvSyncWarning: csvSyncWarning ?? null,
    };
  },
});

/** Writes the currently stored piece copies from Convex into Drive's CSV `COPY` column. */
export const syncCsvColumn = action({
  args: { campaignId: v.id("qaVisualCampaigns") },
  handler: async (ctx, { campaignId }): Promise<SyncCsvColumnResult> => {
    const context = await ctx.runQuery(
      internal.qaVisual.copies.campaignSyncContext,
      { campaignId },
    );
    if (!context) throw new ConvexError("Campaña no disponible.");

    const copies = await ctx.runQuery(internal.qaVisual.copies.pieceQaContext, {
      campaignId,
    });
    if (!copies?.length) {
      return { ok: true, updatedRows: 0, warning: "No hay copies vinculados para escribir en el CSV." };
    }

    const state = await readFolderState(
      folderUrl(context.campaign.driveFolderId),
      context.campaign.sourceSelection ?? {},
    );
    if ("error" in state || !state.csv) {
      throw new ConvexError("No se encontró el CSV de producción en Drive.");
    }

    const copyByPieceKey = new Map<string, string>();
    for (const c of copies) {
      const formatted = formatCopyForCsv(c.items);
      if (formatted) copyByPieceKey.set(c.pieceKey, formatted);
    }

    const writeResult = await writeCopyColumnToDriveCsv(
      state.csv,
      copyByPieceKey,
    );
    await ctx.runMutation(internal.qaVisual.copies.markCsvSyncStatus, {
      campaignId,
      ...(writeResult.ok ? { csvSyncedAt: Date.now() } : {}),
      csvSyncWarning: writeResult.warning,
    });

    return {
      ok: writeResult.ok,
      columnName: writeResult.columnName,
      updatedRows: writeResult.updatedRows,
      warning: writeResult.warning ?? null,
    };
  },
});

/** Runs deterministic + AI Copy QA on a single piece or all linked pieces of a campaign. */
export const analyzeCopies = action({
  args: {
    campaignId: v.id("qaVisualCampaigns"),
    pieceName: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { campaignId, pieceName },
  ): Promise<AnalyzeCopiesResult> => {
    const targets = await ctx.runQuery(internal.qaVisual.copies.pieceQaContext, {
      campaignId,
      ...(pieceName ? { pieceName } : {}),
    });
    if (!targets) throw new ConvexError("Campaña no disponible.");
    if (!targets.length) {
      return { analyzed: 0, passed: 0, withIssues: 0 };
    }

    let passed = 0;
    let withIssues = 0;

    // Process in small parallel batches of 4 to avoid rate limits
    for (let i = 0; i < targets.length; i += 4) {
      const batch = targets.slice(i, i + 4);
      await Promise.all(
        batch.map(async (target) => {
          const rules = parseCopyRulesFromMatrix(
            target.matrixCopyRule,
            target.matrixCommentRule,
          );
          const detFindings = evaluateCopyDeterministic(target.items, rules);
          const aiResult = await analyzePieceCopyWithAi({
            pieceName: target.pieceName,
            items: target.items,
            rules,
            expected: target.expected,
            blockNotes: target.blockNotes,
          });
          const allFindings = [...detFindings, ...aiResult.findings];
          const qaStatus: "passed" | "issues" =
            allFindings.length > 0 ? "issues" : "passed";
          if (qaStatus === "passed") passed++;
          else withIssues++;

          await ctx.runMutation(internal.qaVisual.copies.savePieceQaResult, {
            copyDocId: target.copyDocId,
            qaStatus,
            qaFindings: allFindings,
            qaSummary:
              aiResult.summary ||
              (qaStatus === "passed"
                ? "El copy cumple con los límites y reglas de la matriz."
                : `Se encontraron ${allFindings.length} observaciones en el copy.`),
          });
        }),
      );
    }

    return {
      analyzed: targets.length,
      passed,
      withIssues,
    };
  },
});
