"use node";

import { createHash } from "node:crypto";
import sharp from "sharp";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { action } from "../_generated/server";
import {
  DriveRequestError,
  getDriveFile,
  imageLimit,
  updateDriveFileContent,
} from "./driveClient";

export type PieceVersionUploadResult =
  | { ok: true; driveVersion?: string }
  | { ok: false; error: string };

/**
 * Validates an uploaded PNG/JPEG image from temporary Convex Storage, pushes it to Google Drive
 * as a new revision of the existing piece file (preserving Drive's version history), cleans up
 * the temporary blob, and queues a campaign sync so the new version appears automatically.
 */
export const uploadNewVersion = action({
  args: {
    pieceId: v.id("qaVisualPieces"),
    storageId: v.id("_storage"),
  },
  handler: async (
    ctx,
    { pieceId, storageId },
  ): Promise<PieceVersionUploadResult> => {
    try {
      const target = await ctx.runQuery(
        internal.qaVisual.pieceVersions.uploadTarget,
        { pieceId },
      );
      if (!target) {
        return {
          ok: false,
          error: "La pieza ya no está disponible en esta campaña.",
        };
      }

      const blob = await ctx.storage.get(storageId);
      if (!blob || blob.size <= 0) {
        return { ok: false, error: "El archivo está vacío o no se pudo leer." };
      }
      if (blob.size > imageLimit) {
        return {
          ok: false,
          error: "La imagen supera el tamaño máximo admitido (20 MB).",
        };
      }

      const bytes = Buffer.from(await blob.arrayBuffer());
      let format: string | undefined;
      try {
        const meta = await sharp(bytes, {
          limitInputPixels: 32_000_000,
        }).metadata();
        if (!meta.width || !meta.height) {
          return {
            ok: false,
            error: "El archivo no es una imagen PNG o JPEG válida.",
          };
        }
        format = meta.format;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (/pixel|limit/i.test(msg)) {
          return {
            ok: false,
            error: "La imagen supera el límite admitido de 32 megapíxeles.",
          };
        }
        return {
          ok: false,
          error: "El archivo no es una imagen PNG o JPEG válida.",
        };
      }

      if (format !== "png" && format !== "jpeg") {
        return {
          ok: false,
          error: "Solo se admiten imágenes en formato PNG o JPEG.",
        };
      }

      const expectsPng = /\.png$/i.test(target.fileName);
      const expectsJpeg = /\.jpe?g$/i.test(target.fileName);
      if (expectsPng && format !== "png") {
        return {
          ok: false,
          error:
            "Esta pieza es PNG. Subí la versión corregida en formato PNG para mantener la extensión en Drive.",
        };
      }
      if (expectsJpeg && format !== "jpeg") {
        return {
          ok: false,
          error:
            "Esta pieza es JPEG. Subí la versión corregida en formato JPG/JPEG para mantener la extensión en Drive.",
        };
      }

      const driveFile = await getDriveFile(target.driveFileId);
      if (!driveFile || driveFile.trashed) {
        return {
          ok: false,
          error:
            "El archivo ya no está disponible en Google Drive. Actualizá desde Drive para revisar la carpeta.",
        };
      }
      if (!driveFile.capabilities?.canEdit) {
        return {
          ok: false,
          error:
            "La cuenta de servicio solo tiene permiso de lectura sobre este archivo en Drive. Compartí la carpeta como Editor para subir versiones desde QA Visual.",
        };
      }

      const uploadedMd5 = createHash("md5").update(bytes).digest("hex");
      if (driveFile.md5Checksum && driveFile.md5Checksum === uploadedMd5) {
        return {
          ok: false,
          error: "Esta imagen es idéntica a la versión actual en Drive.",
        };
      }

      const mimeType = format === "png" ? "image/png" : "image/jpeg";
      const updated = await updateDriveFileContent(
        { ...driveFile, mimeType },
        bytes,
        driveFile.version,
      );

      await ctx.runMutation(
        internal.qaVisual.pieceVersions.triggerSyncAfterUpload,
        { campaignId: target.campaignId },
      );

      return { ok: true, driveVersion: updated.version };
    } catch (error) {
      if (error instanceof DriveRequestError) {
        if (error.status === 403) {
          return {
            ok: false,
            error:
              "Google Drive rechazó la escritura. Verificá que la cuenta de servicio tenga permiso de Editor.",
          };
        }
        if (error.status === 409) {
          return {
            ok: false,
            error:
              "El archivo cambió en Drive mientras subías esta versión. Actualizá desde Drive e intentá de nuevo.",
          };
        }
      }
      console.error("QA Visual: error al subir nueva versión a Drive", error);
      return {
        ok: false,
        error:
          "No se pudo subir la nueva versión a Google Drive. Intentá de nuevo en unos segundos.",
      };
    } finally {
      await ctx.storage.delete(storageId).catch(() => {});
    }
  },
});
