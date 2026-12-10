import { createHash } from "node:crypto";
import type {
  QaFile,
  QaInventory,
  QaPieceFile,
} from "../../app/lib/qa-visual/source";
import { productionByPiece } from "./model/productionCsv";
import { pieceKey } from "./model/normalize";
import type { LinkOverride } from "./model/contracts";
import {
  mappingReport,
  type MappingImage,
  type MappingReport,
} from "./model/mapping";
import { parseClientMatrix } from "./clientMatrix.node";
import {
  campaignFolders,
  DriveRequestError,
  resolveFolderShortcut,
  csvLimit,
  downloadDriveFile,
  folderMime,
  isCampaignFolder,
  isDriveFolder,
  getDriveFile,
  listDriveFolder,
  matrixLimit,
  imageLimit,
  type CampaignFolder,
  type DriveFile,
} from "./driveClient";

export function toQaFile(file: DriveFile): QaFile {
  return {
    name: file.name,
    bytes: Number(file.size ?? 0),
    updatedAt: Date.parse(file.modifiedTime ?? "") || 0,
  };
}

export function imageMime(file: DriveFile) {
  if (
    ["image/png", "image/jpeg"].includes(file.mimeType) &&
    /\.png$/i.test(file.name)
  )
    return "image/png";
  if (
    ["image/png", "image/jpeg"].includes(file.mimeType) &&
    /\.jpe?g$/i.test(file.name)
  )
    return "image/jpeg";
  return null;
}

async function readCampaignRoot(id: string) {
  const root = await resolveFolderShortcut(await getDriveFile(id));
  if (!root)
    throw new DriveRequestError(
      "No tenemos acceso a la carpeta. Compartila como Lector con la cuenta de servicio de QA Visual.",
      404,
    );
  if (root.trashed)
    throw new DriveFolderError("La carpeta está en la papelera de Drive.");
  if (root.mimeType !== folderMime)
    throw new DriveFolderError(
      "El enlace es de un archivo; pegá el de la carpeta de la campaña.",
    );
  if (!root.capabilities?.canListChildren)
    throw new DriveRequestError(
      "No tenemos acceso a la carpeta. Compartila como Lector con la cuenta de servicio de QA Visual.",
      403,
    );
  return { root, children: await listDriveFolder(root.id) };
}

/** The matrix as it is read for the mapping (without its bytes). */
export type ParsedMatrix = Omit<
  Awaited<ReturnType<typeof parseClientMatrix>>,
  "bytes"
>;
/**
 * Where the mapping reads the CSV and the matrix from. `driveSources` downloads them every
 * time; a campaign uses `campaignSources` (sourceCache.node.ts), which keeps each Drive
 * version in Convex and only downloads a version it has not seen.
 */
export type SourceCache = {
  csvBytes(file: DriveFile): Promise<Buffer>;
  matrix(file: DriveFile): Promise<ParsedMatrix>;
  /** The CSV QA Visual just wrote: its new version does not have to be downloaded. */
  rememberCsv(file: DriveFile, bytes: Buffer): Promise<void>;
};
export const driveSources: SourceCache = {
  csvBytes: (file) => downloadDriveFile(file, csvLimit),
  matrix: async (file) => {
    const { bytes: _, ...matrix } = await loadDriveMatrix(file);
    return matrix;
  },
  rememberCsv: async () => {},
};

export class DriveFolderError extends Error {
  constructor(
    message: string,
    readonly code?: "sources" | "csv_missing",
  ) {
    super(message);
  }
}

export type SourceSelection = {
  excelFileId?: string;
  csvFileId?: string;
  /** Folders chosen by the user when the campaign does not use the usual names. */
  resourcesFolderId?: string;
  editablesFolderId?: string;
  deploymentFolderId?: string;
};

const isGoogleDocOrShortcut = (file: DriveFile) =>
  file.mimeType === "application/vnd.google-apps.spreadsheet" ||
  file.mimeType === "application/vnd.google-apps.shortcut";

function matrixCandidates(files: DriveFile[]) {
  return files.filter(
    (file) =>
      !file.name.startsWith("~$") &&
      !isGoogleDocOrShortcut(file) &&
      /\.xlsx$/i.test(file.name),
  );
}
function unsupportedMatrix(files: DriveFile[]) {
  return files.some(
    (f) =>
      /\.xls$/i.test(f.name) ||
      f.mimeType === "application/vnd.google-apps.spreadsheet",
  );
}
/** Every CSV of the production folder is a candidate, whatever its name (like the matrices). */
function csvCandidatesOf(files: DriveFile[]) {
  return files.filter(
    (file) =>
      !file.name.startsWith("~$") &&
      !isGoogleDocOrShortcut(file) &&
      /\.csv$/i.test(file.name),
  );
}
function pick(candidates: DriveFile[], chosen?: string) {
  if (chosen) return candidates.find((file) => file.id === chosen) ?? null;
  if (candidates.length === 1) return candidates[0];
  return null;
}

export type FolderCheck = {
  key: "folder" | CampaignFolder | "duplicates" | "ignored";
  status: "ok" | "missing" | "choose" | "info";
  title: string;
  detail?: string;
  /** Folder used for this source, preselected in the folder picker. */
  folderId?: string;
};
export type DuplicateIdentical = { name: string; paths: string[] };
export type DuplicateConflict = {
  name: string;
  files: { path: string; modifiedTime?: string; size?: number }[];
};
export type DeploymentSummary = {
  subfolders: { path: string; count: number }[];
  identicalDuplicates: DuplicateIdentical[];
  conflictingDuplicates: DuplicateConflict[];
};
export type FolderOption = { id: string; name: string };
export type FolderInspection =
  | { ok: false; error: string }
  | {
      ok: boolean;
      folder: { id: string; name: string };
      checks: FolderCheck[];
      /** Folders the user can pick for each source: the shared folder and up to 3 levels below. */
      folders: FolderOption[];
      matrices: { id: string; name: string }[];
      csvs: { id: string; name: string }[];
      images: number;
      selection: SourceSelection;
      /** Subfolder breakdown and duplicate detection across the pieces folder tree. */
      deploymentSummary?: DeploymentSummary;
      /** Pieces ↔ CSV ↔ matrix check, once the three sources are found (§5.5). */
      mapping?: FolderMapping;
    };

/** Keys of {@link SourceSelection} that pin the folder of each source. */
export const folderSelectionKey = {
  RECURSOS: "resourcesFolderId",
  EDITABLES: "editablesFolderId",
  DESPLIEGUE: "deploymentFolderId",
} as const satisfies Record<CampaignFolder, keyof SourceSelection>;
const roleName: Record<CampaignFolder, string> = {
  RECURSOS: "RECURSOS",
  EDITABLES: "EDITABLES",
  DESPLIEGUE: "DESPLIEGUE o VISUALES",
};
const roleContent: Record<CampaignFolder, string> = {
  RECURSOS: "la matriz Excel",
  EDITABLES: "el CSV de producción",
  DESPLIEGUE: "las piezas a revisar",
};

type RoleFolder =
  | {
      ok: true;
      id: string;
      name: string;
      chosen: boolean;
      canAddChildren: boolean;
    }
  | {
      ok: false;
      problem:
        | "missing"
        | "ambiguous"
        | "unreadable"
        | "trashed"
        | "chosen_gone";
      count?: number;
    };

const byName = (a: DriveFile, b: DriveFile) =>
  a.name.localeCompare(b.name, "es");

/** Folder listings are shared when the same folder holds more than one source. */
function folderLister() {
  const full = new Map<string, Promise<DriveFile[]>>();
  const folders = new Map<string, Promise<DriveFile[]>>();
  return (id: string, foldersOnly = false) => {
    const existing = full.get(id);
    if (existing) return existing;
    if (foldersOnly) {
      let cached = folders.get(id);
      if (!cached) {
        cached = listDriveFolder(id, true).then((list) => list.sort(byName));
        folders.set(id, cached);
      }
      return cached;
    }
    const files = listDriveFolder(id).then((list) => list.sort(byName));
    full.set(id, files);
    return files;
  };
}

async function openFolder(
  file: DriveFile,
): Promise<DriveFile | "unreadable" | "trashed"> {
  let folder: DriveFile | null;
  try {
    folder = await resolveFolderShortcut(file);
  } catch {
    return "unreadable";
  }
  if (folder?.trashed) return "trashed";
  if (folder?.mimeType !== folderMime || !folder.capabilities?.canListChildren)
    return "unreadable";
  return folder;
}

/**
 * Finds the folder of a source. A folder chosen by the user wins; it must be the shared folder,
 * one of its subfolders or a folder inside one of them, so a campaign never reads outside its
 * own tree. Without a choice, the subfolder is found by its name (RECURSOS, EDITABLES,
 * DESPLIEGUE or VISUALES).
 */
async function resolveRoleFolder(
  root: DriveFile,
  children: DriveFile[],
  role: CampaignFolder,
  chosenId?: string,
): Promise<RoleFolder> {
  const found = (folder: DriveFile, chosen: boolean, name: string) => ({
    ok: true as const,
    id: folder.id,
    name,
    chosen,
    canAddChildren: Boolean(folder.capabilities?.canAddChildren),
  });
  const subfolders = children.filter(isDriveFolder);
  if (chosenId) {
    if (chosenId === root.id) return found(root, true, root.name);
    let candidate = subfolders.find(
      (f) => f.id === chosenId || f.shortcutDetails?.targetId === chosenId,
    );
    let label = candidate?.name;
    if (!candidate) {
      let file: DriveFile | null = null;
      try {
        file = await getDriveFile(chosenId);
      } catch (error) {
        if (
          !(error instanceof DriveRequestError) ||
          ![403, 404].includes(error.status)
        )
          throw error;
      }
      if (file && isDriveFolder(file)) {
        // Walk up to 4 levels to verify `file` is inside `root` (or one of its top-level shortcuts).
        const chain: string[] = [file.name];
        let current: DriveFile | null = file;
        let matched = false;
        for (let depth = 0; depth < 4 && current?.parents?.length; depth++) {
          const directTop = subfolders.find((f) =>
            current!.parents!.includes(f.shortcutDetails?.targetId ?? f.id),
          );
          if (directTop) {
            chain.unshift(directTop.name);
            matched = true;
            break;
          }
          if (current.parents.includes(root.id)) {
            matched = true;
            break;
          }
          const parentId = current.parents[0];
          let parent: DriveFile | null = null;
          try {
            parent = await getDriveFile(parentId);
          } catch (error) {
            if (
              !(error instanceof DriveRequestError) ||
              ![403, 404].includes(error.status)
            )
              throw error;
          }
          if (!parent || parent.trashed) break;
          chain.unshift(parent.name);
          current = parent;
        }
        if (matched) {
          candidate = file;
          label = chain.join(" / ");
        }
      }
    }
    if (!candidate) return { ok: false, problem: "chosen_gone" };
    const folder = await openFolder(candidate);
    if (typeof folder === "string") return { ok: false, problem: folder };
    return found(folder, true, label!);
  }
  const matches = subfolders.filter((file) => isCampaignFolder(file, role));
  if (matches.length !== 1)
    return {
      ok: false,
      problem: matches.length ? "ambiguous" : "missing",
      count: matches.length,
    };
  const folder = await openFolder(matches[0]);
  if (typeof folder === "string") return { ok: false, problem: folder };
  return found(folder, false, matches[0].name);
}

function folderProblem(
  role: CampaignFolder,
  result: Extract<RoleFolder, { ok: false }>,
) {
  const content = roleContent[role];
  switch (result.problem) {
    case "missing":
      return {
        title: `No se encontró la carpeta ${roleName[role]}`,
        detail: `Elegí la carpeta donde está ${content}.`,
      };
    case "ambiguous":
      return {
        title: `Hay ${result.count} carpetas ${roleName[role]}`,
        detail: `Elegí cuál tiene ${content}.`,
      };
    case "chosen_gone":
      return {
        title: `La carpeta elegida para ${content} ya no está disponible`,
        detail: "Elegí otra carpeta de la campaña.",
      };
    case "trashed":
      return {
        title: `La carpeta de ${content} está en la papelera de Drive`,
        detail: "Restaurala o elegí otra carpeta.",
      };
    default:
      return {
        title: `No se puede leer la carpeta de ${content}`,
        detail:
          "Revisá que esté compartida con la cuenta de servicio o elegí otra carpeta.",
      };
  }
}

async function inBatches<T, R>(
  items: T[],
  size: number,
  run: (item: T) => Promise<R>,
) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size)
    results.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return results;
}

async function folderOptions(
  root: DriveFile,
  children: DriveFile[],
  list: (id: string, foldersOnly?: boolean) => Promise<DriveFile[]>,
): Promise<FolderOption[]> {
  const options: FolderOption[] = [
    { id: root.id, name: `${root.name} (carpeta compartida)` },
  ];
  const subfolders = children.filter(isDriveFolder).sort(byName).slice(0, 60);
  const level2 = await inBatches(subfolders, 8, async (folder) => {
    const id = folder.shortcutDetails?.targetId ?? folder.id;
    const files = await list(id, true).catch(() => [] as DriveFile[]);
    return {
      folder,
      id,
      inner: files.filter(isDriveFolder).slice(0, 40),
    };
  });
  const level2Entries = level2.flatMap(({ folder, inner }) =>
    inner.map((sub) => ({
      parentName: folder.name,
      sub,
      subId: sub.shortcutDetails?.targetId ?? sub.id,
    })),
  );
  const level3ByParent = new Map<string, DriveFile[]>();
  const level3Results = await inBatches(
    level2Entries.slice(0, 60),
    8,
    async (entry) => {
      const files = await list(entry.subId, true).catch(() => [] as DriveFile[]);
      return { id: entry.subId, inner: files.filter(isDriveFolder).slice(0, 30) };
    },
  );
  for (const item of level3Results) level3ByParent.set(item.id, item.inner);

  for (const { folder, id, inner } of level2) {
    options.push({ id, name: folder.name });
    for (const sub of inner) {
      const subId = sub.shortcutDetails?.targetId ?? sub.id;
      const prefix = `${folder.name} / ${sub.name}`;
      options.push({ id: subId, name: prefix });
      for (const leaf of level3ByParent.get(subId) ?? []) {
        const leafId = leaf.shortcutDetails?.targetId ?? leaf.id;
        options.push({ id: leafId, name: `${prefix} / ${leaf.name}` });
      }
    }
  }
  return options.slice(0, 300);
}

const MAX_DEPLOYMENT_DEPTH = 5;
const MAX_DEPLOYMENT_SUBFOLDERS = 120;

/**
 * Recursively collects all PNG/JPEG pieces inside the deployment folder tree.
 * Identical copies (same filename key and identical MD5) are deduplicated cleanly;
 * same-name files with different content are flagged explicitly as conflicts.
 */
export async function collectDeploymentTree(
  folderId: string,
  list: (id: string, foldersOnly?: boolean) => Promise<DriveFile[]> = folderLister(),
): Promise<{
  files: DriveFile[];
  uniqueImages: DriveFile[];
  ignored: { file: DriveFile; path: string }[];
  summary: DeploymentSummary;
}> {
  const visited = new Set<string>([folderId]);
  let folderCount = 0;
  const collected: { file: DriveFile; path: string }[] = [];
  const ignored: { file: DriveFile; path: string }[] = [];
  const folderCounts = new Map<string, number>();

  async function walk(id: string, prefix: string, depth: number) {
    const items = await list(id);
    const subfolders: { folder: DriveFile; path: string }[] = [];
    for (const item of items) {
      if (isDriveFolder(item)) {
        if (depth < MAX_DEPLOYMENT_DEPTH && folderCount < MAX_DEPLOYMENT_SUBFOLDERS) {
          folderCount++;
          subfolders.push({
            folder: item,
            path: prefix ? `${prefix} / ${item.name}` : item.name,
          });
        }
        continue;
      }
      if (item.version && imageMime(item)) {
        collected.push({ file: item, path: prefix });
        if (prefix) folderCounts.set(prefix, (folderCounts.get(prefix) ?? 0) + 1);
      } else {
        ignored.push({ file: item, path: prefix });
      }
    }
    await inBatches(subfolders, 6, async ({ folder, path }) => {
      const opened = await openFolder(folder);
      if (typeof opened === "string" || visited.has(opened.id)) return;
      visited.add(opened.id);
      await walk(opened.id, path, depth + 1);
    });
  }

  await walk(folderId, "", 0);

  const byKey = new Map<string, { file: DriveFile; path: string }[]>();
  for (const entry of collected) {
    const key = pieceKey(entry.file.name);
    const group = byKey.get(key);
    if (group) group.push(entry);
    else byKey.set(key, [entry]);
  }

  const files: DriveFile[] = [];
  const uniqueImages: DriveFile[] = [];
  const identicalDuplicates: DuplicateIdentical[] = [];
  const conflictingDuplicates: DuplicateConflict[] = [];

  for (const group of byKey.values()) {
    if (group.length === 1) {
      files.push(group[0].file);
      uniqueImages.push(group[0].file);
      continue;
    }
    const uniqueIds = new Set(group.map((g) => g.file.id));
    const md5s = group.map((g) => g.file.md5Checksum);
    const allSameContent =
      uniqueIds.size === 1 ||
      (md5s.every(Boolean) && new Set(md5s).size === 1);
    if (allSameContent) {
      const sorted = [...group].sort(
        (a, b) =>
          a.path.localeCompare(b.path, "es") ||
          a.file.id.localeCompare(b.file.id),
      );
      files.push(sorted[0].file);
      uniqueImages.push(sorted[0].file);
      identicalDuplicates.push({
        name: sorted[0].file.name,
        paths: sorted.map((g) => g.path || "(carpeta principal)"),
      });
    } else {
      const sorted = [...group].sort(
        (a, b) =>
          (Date.parse(b.file.modifiedTime ?? "") || 0) -
            (Date.parse(a.file.modifiedTime ?? "") || 0) ||
          a.path.localeCompare(b.path, "es") ||
          a.file.id.localeCompare(b.file.id),
      );
      uniqueImages.push(sorted[0].file);
      const seenIds = new Set<string>();
      for (const entry of sorted) {
        if (seenIds.has(entry.file.id)) continue;
        seenIds.add(entry.file.id);
        files.push(entry.file);
      }
      conflictingDuplicates.push({
        name: sorted[0].file.name,
        files: sorted.map((g) => ({
          path: g.path || "(carpeta principal)",
          ...(g.file.modifiedTime ? { modifiedTime: g.file.modifiedTime } : {}),
          ...(Number(g.file.size) > 0 ? { size: Number(g.file.size) } : {}),
        })),
      });
    }
  }

  const subfolders = [...folderCounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "es"))
    .map(([path, count]) => ({ path, count }));

  return {
    files,
    uniqueImages,
    ignored,
    summary: {
      subfolders,
      identicalDuplicates: identicalDuplicates.sort((a, b) =>
        a.name.localeCompare(b.name, "es"),
      ),
      conflictingDuplicates: conflictingDuplicates.sort((a, b) =>
        a.name.localeCompare(b.name, "es"),
      ),
    },
  };
}

export async function readFolderState(url: string, selection: SourceSelection) {
  let id: string;
  try {
    id = parseFolderUrl(url);
  } catch (error) {
    return { error: (error as Error).message };
  }
  let root: DriveFile, children: DriveFile[];
  try {
    ({ root, children } = await readCampaignRoot(id));
  } catch (error) {
    if (error instanceof DriveFolderError) return { error: error.message };
    if (error instanceof DriveRequestError && [403, 404].includes(error.status))
      return {
        error:
          "No tenemos acceso. Compartí la carpeta como Lector con la cuenta de servicio de QA Visual.",
      };
    throw error;
  }
  const list = folderLister();
  const roles = {} as Record<CampaignFolder, RoleFolder>;
  const listings = new Map<CampaignFolder, DriveFile[]>();
  let deploymentTree: Awaited<ReturnType<typeof collectDeploymentTree>> | undefined;
  await Promise.all(
    campaignFolders.map(async (role) => {
      const result = await resolveRoleFolder(
        root,
        children,
        role,
        selection[folderSelectionKey[role]],
      );
      roles[role] = result;
      if (!result.ok) return;
      try {
        if (role === "DESPLIEGUE") {
          deploymentTree = await collectDeploymentTree(result.id, list);
          listings.set(role, deploymentTree.uniqueImages);
        } else {
          listings.set(role, await list(result.id));
        }
      } catch {
        roles[role] = { ok: false, problem: "unreadable" };
      }
    }),
  );
  const matrices = matrixCandidates(listings.get("RECURSOS") ?? []);
  const csvs = csvCandidatesOf(listings.get("EDITABLES") ?? []);
  const deployment = deploymentTree?.uniqueImages ?? [];
  return {
    root,
    children,
    list,
    roles,
    listings,
    matrices,
    csvs,
    deployment,
    deploymentTree,
    matrix: pick(matrices, selection.excelFileId),
    csv: pick(csvs, selection.csvFileId),
  };
}

/** Read-only preview used by the two-step registration dialog. Nothing is written. */
export async function inspectDriveFolder(
  url: string,
  selection: SourceSelection = {},
  excluded: Set<string> = new Set(),
  overrides: LinkOverride[] = [],
  sources: SourceCache = driveSources,
): Promise<FolderInspection> {
  const state = await readFolderState(url, selection);
  if ("error" in state) return { ok: false, error: state.error! };
  const {
    root,
    roles,
    listings,
    matrices,
    csvs,
    deployment,
    deploymentTree,
    matrix,
    csv,
  } = state;
  const checks: FolderCheck[] = [
    {
      key: "folder",
      status: "ok",
      title: root.name,
      detail:
        "Accesible para QA Visual. Solo se escribe en Drive si pedís corregir el CSV de producción; la matriz del cliente nunca se modifica.",
    },
  ];
  for (const role of campaignFolders) {
    const result = roles[role];
    if (!result.ok)
      checks.push({
        key: role,
        status:
          result.problem === "unreadable" || result.problem === "trashed"
            ? "missing"
            : "choose",
        ...folderProblem(role, result),
      });
  }
  const images = deployment.filter((file) => file.version && imageMime(file));
  const named = (role: CampaignFolder) => {
    const result = roles[role];
    return result.ok ? result.name : roleName[role];
  };
  const folderId = (role: CampaignFolder) => {
    const result = roles[role];
    return result.ok ? result.id : undefined;
  };
  if (listings.has("RECURSOS"))
    checks.push({
      key: "RECURSOS",
      folderId: folderId("RECURSOS"),
      ...(matrices.length === 0
        ? {
            status: "missing" as const,
            title: `${named("RECURSOS")} · falta la matriz Excel`,
            detail: unsupportedMatrix(listings.get("RECURSOS") ?? [])
              ? "Formato no admitido: convertí la matriz a .xlsx."
              : "Subí la matriz del cliente en formato .xlsx o elegí otra carpeta.",
          }
        : matrix
          ? {
              status: "ok" as const,
              title: `${named("RECURSOS")} · matriz del cliente`,
              detail: matrix.name,
            }
          : {
              status: "choose" as const,
              title: selection.excelFileId
                ? `${named("RECURSOS")} · la matriz elegida ya no está disponible`
                : `${named("RECURSOS")} · ${matrices.length} matrices Excel`,
              detail: "Elegí la que corresponde al pedido de esta campaña.",
            }),
    });
  if (listings.has("EDITABLES"))
    checks.push({
      key: "EDITABLES",
      folderId: folderId("EDITABLES"),
      ...(csvs.length === 0
        ? {
            status: "missing" as const,
            title: `${named("EDITABLES")} · falta el CSV de producción`,
            detail: "Subí el CSV de producción en formato .csv o elegí otra carpeta.",
          }
        : csv
          ? {
              status: "ok" as const,
              title: `${named("EDITABLES")} · CSV de producción`,
              detail: csv.name,
            }
          : {
              status: "choose" as const,
              title: selection.csvFileId
                ? `${named("EDITABLES")} · el CSV elegido ya no está disponible`
                : `${named("EDITABLES")} · ${csvs.length} CSV`,
              detail: "Elegí el CSV de producción de esta campaña.",
            }),
    });
  const summary = deploymentTree?.summary;
  const importableCount = deploymentTree?.files.length ?? images.length;
  if (listings.has("DESPLIEGUE")) {
    const subfolderSummary = summary?.subfolders.length
      ? `Incluye ${summary.subfolders.length} ${summary.subfolders.length === 1 ? "subcarpeta" : "subcarpetas"}: ${summary.subfolders
          .slice(0, 6)
          .map((s) => `${s.path} (${s.count})`)
          .join(", ")}${summary.subfolders.length > 6 ? ` y ${summary.subfolders.length - 6} más` : ""}.`
      : undefined;
    checks.push({
      key: "DESPLIEGUE",
      folderId: folderId("DESPLIEGUE"),
      ...(images.length
        ? {
            status:
              importableCount > 1000 ? ("missing" as const) : ("ok" as const),
            title: `${named("DESPLIEGUE")} · ${images.length} ${images.length === 1 ? "imagen" : "imágenes"} PNG o JPEG`,
            detail:
              importableCount > 1000
                ? "Supera el límite de 1000 piezas por campaña."
                : subfolderSummary ??
                  "Se preparan miniaturas e imágenes de análisis después de importar.",
          }
        : {
            status: "info" as const,
            title: `${named("DESPLIEGUE")} · todavía no hay imágenes`,
            detail:
              "Podés registrar la campaña igual; las piezas aparecen al actualizar desde Drive.",
          }),
    });
  }
  if (
    summary &&
    (summary.conflictingDuplicates.length > 0 ||
      summary.identicalDuplicates.length > 0)
  ) {
    const conflicts = summary.conflictingDuplicates.length;
    const identical = summary.identicalDuplicates.length;
    const parts: string[] = [];
    if (conflicts > 0)
      parts.push(
        `${conflicts} ${conflicts === 1 ? "pieza tiene versiones distintas" : "piezas tienen versiones distintas"} en más de una subcarpeta (se toma la más reciente para mapear; revisalas en Drive para evitar analizar la versión equivocada).`,
      );
    if (identical > 0)
      parts.push(
        `${identical} ${identical === 1 ? "archivo está copiado idéntico" : "archivos están copiados idénticos"} en más de una subcarpeta y se unifican automáticamente.`,
      );
    checks.push({
      key: "duplicates",
      status: "info",
      title:
        conflicts > 0
          ? `${conflicts} ${conflicts === 1 ? "archivo repetido con contenido distinto" : "archivos repetidos con contenido distinto"} entre subcarpetas`
          : `${identical} ${identical === 1 ? "copia idéntica" : "copias idénticas"} entre subcarpetas`,
      detail: parts.join(" "),
    });
  }
  const ignored = deploymentTree?.ignored ?? [];
  if (ignored.length)
    checks.push({
      key: "ignored",
      status: "info",
      title: `${ignored.length} ${ignored.length === 1 ? "archivo" : "archivos"} de ${named("DESPLIEGUE")} no se analizan`,
      detail: "Solo se revisan imágenes PNG y JPEG; otros formatos se ignoran.",
    });
  const chosenFolders: SourceSelection = {};
  for (const role of campaignFolders) {
    const result = roles[role];
    if (result.ok && result.chosen)
      chosenFolders[folderSelectionKey[role]] = result.id;
  }
  return {
    ok:
      checks.every(
        (check) => check.status === "ok" || check.status === "info",
      ) && importableCount <= 1000,
    folder: { id: root.id, name: root.name },
    checks,
    folders: await folderOptions(root, state.children, state.list),
    matrices: matrices.map(({ id, name }) => ({ id, name })),
    csvs: csvs.map(({ id, name }) => ({ id, name })),
    images: images.length,
    selection: {
      ...chosenFolders,
      ...(matrix ? { excelFileId: matrix.id } : {}),
      ...(csv ? { csvFileId: csv.id } : {}),
    },
    ...(summary ? { deploymentSummary: summary } : {}),
    mapping: await folderMapping(state, excluded, overrides, sources),
  };
}

export function parseFolderUrl(url: string) {
  let id: string | undefined;
  try {
    if (url.length > 2048) throw new Error();
    const link = new URL(url.trim());
    if (
      link.origin === "https://drive.google.com" &&
      !link.username &&
      !link.password
    ) {
      id =
        link.pathname.match(
          /^\/(?:a\/[^/]+\/)?drive\/(?:(?:u\/\d+|mobile)\/)?folders\/([a-zA-Z0-9_-]{1,150})\/?$/,
        )?.[1] ??
        (link.pathname === "/open"
          ? link.searchParams.get("id")?.match(/^[a-zA-Z0-9_-]{1,150}$/)?.[0]
          : undefined);
    }
  } catch {
    // Invalid URLs use the same message as unsupported Drive links.
  }
  if (!id)
    throw new DriveFolderError("Pegá un enlace de carpeta de Google Drive.");
  return id;
}

export async function validateDriveFolder(url: string) {
  const id = parseFolderUrl(url);
  const { root } = await readCampaignRoot(id);
  return { name: root.name, driveFolderId: root.id };
}

/** Message stored on the campaign when a source folder cannot be resolved during a sync. */
function folderNotice(
  role: CampaignFolder,
  result: Extract<RoleFolder, { ok: false }>,
) {
  const { title, detail } = folderProblem(role, result);
  return result.problem === "unreadable" || result.problem === "trashed"
    ? `${title}. ${detail}`
    : `${title}. ${detail.replace(/\.$/, "")} desde «Elegir fuentes».`;
}

export async function listDriveCampaign(
  id: string,
  selection: SourceSelection = {},
  strict = false,
) {
  const { root, children } = await readCampaignRoot(id);
  const notices: string[] = [];
  let folderNeedsSources = false;
  const list = folderLister();
  const results = await Promise.allSettled(
    campaignFolders.map(async (role) => {
      const result = await resolveRoleFolder(
        root,
        children,
        role,
        selection[folderSelectionKey[role]],
      );
      if (!result.ok) {
        const message = folderNotice(role, result);
        if (result.problem === "unreadable")
          throw new DriveRequestError(message, 403);
        throw new DriveFolderError(
          message,
          result.problem === "trashed" ? undefined : "sources",
        );
      }
      if (role === "DESPLIEGUE") {
        const tree = await collectDeploymentTree(result.id, list);
        return {
          folderId: result.id,
          name: result.name,
          files: tree.files,
          ignored: tree.ignored,
        };
      }
      return {
        folderId: result.id,
        name: result.name,
        files: await list(result.id),
        ignored: [] as { file: DriveFile; path: string }[],
      };
    }),
  );
  const [resources, editables, deployment] = results.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    if (strict) throw result.reason;
    console.warn(`QA Visual: ${campaignFolders[index]}`, result.reason);
    if (
      result.reason instanceof DriveFolderError &&
      result.reason.code === "sources"
    )
      folderNeedsSources = true;
    notices.push(
      result.reason instanceof DriveFolderError ||
        result.reason instanceof DriveRequestError
        ? result.reason.message
        : `No se pudo leer ${roleName[campaignFolders[index]]} en Google Drive.`,
    );
    return null;
  });

  const matrices = matrixCandidates(resources?.files ?? []);
  const csvCandidates = csvCandidatesOf(editables?.files ?? []);
  const matrix = pick(matrices, selection.excelFileId);
  const csv = pick(csvCandidates, selection.csvFileId);
  if (resources && !matrix)
    notices.push(
      matrices.length
        ? selection.excelFileId
          ? `La matriz elegida ya no está en «${resources.name}». Elegí cuál usar desde «Elegir fuentes».`
          : `Hay más de una matriz Excel en «${resources.name}». Elegí cuál usar desde «Elegir fuentes».`
        : unsupportedMatrix(resources.files)
          ? "Formato no admitido: convertí la matriz a .xlsx."
          : `No se encontró una matriz Excel en «${resources.name}». Subila o elegí otra carpeta desde «Elegir fuentes».`,
    );
  if (editables && !csv)
    notices.push(
      csvCandidates.length
        ? selection.csvFileId
          ? `El CSV elegido ya no está en «${editables.name}». Elegí cuál usar desde «Elegir fuentes».`
          : `Hay más de un CSV en «${editables.name}». Elegí cuál usar desde «Elegir fuentes».`
        : `No se encontró el CSV de producción en «${editables.name}». Subilo en formato .csv o elegí otra carpeta desde «Elegir fuentes».`,
    );

  if (strict && editables && !csvCandidates.length)
    throw new DriveFolderError(
      `No se encontró el CSV de producción en «${editables.name}». Subilo en formato .csv o elegí otra carpeta desde «Elegir fuentes».`,
      "csv_missing",
    );
  const pieces = await deploymentPieces(deployment?.files ?? []);

  const inventory: QaInventory = {
    campaignName: root.name,
    matrix: matrix && toQaFile(matrix),
    csv: csv && toQaFile(csv),
    pieces,
    notices,
  };
  const needsSources = Boolean(
    folderNeedsSources ||
    (resources && !matrix && !unsupportedMatrix(resources.files)) ||
    (editables && !csv),
  );
  return {
    folderId: root.id,
    ignoredFiles: (deployment?.ignored ?? []).map(({ file, path }) => ({
      name: path ? `${path} / ${file.name}` : file.name,
      reason: "Solo se analizan PNG y JPEG.",
    })),
    inventory,
    matrix,
    csv,
    deployment: deployment && {
      folderId: deployment.folderId,
      files: deployment.files,
    },
    needsSources,
  };
}

/** Mapping check and CSV repair (§5.5): reading side. */
export type CsvEncoding = "utf-8" | "windows-1252";

export function decodeCsv(bytes: Buffer): {
  text: string;
  encoding: CsvEncoding;
} {
  try {
    // ignoreBOM keeps the BOM in the text, so writing it back keeps the same bytes.
    return {
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      ),
      encoding: "utf-8",
    };
  } catch {
    return {
      text: new TextDecoder("windows-1252").decode(bytes),
      encoding: "windows-1252",
    };
  }
}

let cp1252: Map<string, number> | undefined;
export function encodeCsv(text: string, encoding: CsvEncoding) {
  if (encoding === "utf-8") return Buffer.from(text, "utf8");
  if (!cp1252) {
    const decoder = new TextDecoder("windows-1252");
    cp1252 = new Map(
      Array.from({ length: 256 }, (_, byte) => [
        decoder.decode(Uint8Array.of(byte)),
        byte,
      ]),
    );
  }
  const bytes = Buffer.alloc(text.length);
  for (let i = 0; i < text.length; i++) {
    const byte = cp1252.get(text[i]);
    if (byte === undefined)
      throw new Error(
        `El CSV usa Windows-1252 y «${text[i]}» no se puede escribir en esa codificación.`,
      );
    bytes[i] = byte;
  }
  return bytes;
}

/**
 * Unique images in DESPLIEGUE for the mapping panel: Drive allows two files with the same
 * name, which would otherwise emit duplicate edits for the same CSV cell.
 */
export const pieceImages = (files: DriveFile[]): MappingImage[] => {
  const seen = new Set<string>();
  const unique: MappingImage[] = [];
  for (const file of files) {
    if (!file.version || !imageMime(file)) continue;
    const key = pieceKey(file.name);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({
      name: file.name,
      width: file.imageMediaMetadata?.width,
      height: file.imageMediaMetadata?.height,
    });
  }
  return unique;
};

type FolderState = Exclude<
  Awaited<ReturnType<typeof readFolderState>>,
  { error: string }
>;

export async function readMappingSources(
  state: FolderState,
  sources: SourceCache = driveSources,
) {
  if (!state.csv || !state.matrix) return null;
  const [csvBytes, matrix] = await Promise.all([
    sources.csvBytes(state.csv),
    sources.matrix(state.matrix),
  ]);
  return {
    csv: state.csv,
    csvBytes,
    ...decodeCsv(csvBytes),
    matrix,
    images: pieceImages(state.deployment),
  };
}

/**
 * Hash of the content of the CSV. The panel sends back the one it showed and a change is
 * refused if the content changed; the Drive version is not used because Drive also changes
 * it for permissions, a rename or a move.
 */
export const contentHash = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

export type FolderMapping =
  | ({ status: "ready" } & MappingReport & {
        csv: {
          name: string;
          canEdit: boolean;
          version: string;
          contentHash: string;
        };
      })
  | { status: "error"; error: string };

/** Mapping report shown in the folder checklist. Needs the three sources. */
export async function folderMapping(
  state: FolderState,
  excluded: Set<string>,
  overrides: LinkOverride[] = [],
  cache: SourceCache = driveSources,
): Promise<FolderMapping | undefined> {
  if (!state.csv || !state.matrix || !state.listings.has("DESPLIEGUE"))
    return undefined;
  try {
    const sources = await readMappingSources(state, cache);
    if (!sources?.images.length) return undefined;
    return {
      status: "ready",
      ...mappingReport({
        images: sources.images,
        csvText: sources.text,
        matrix: sources.matrix,
        excluded,
        overrides,
      }),
      csv: {
        name: sources.csv.name,
        canEdit: Boolean(sources.csv.capabilities?.canEdit),
        version: sources.csv.version ?? "",
        contentHash: contentHash(sources.csvBytes),
      },
    };
  } catch (error) {
    console.warn("QA Visual: no se pudo revisar el mapeo", error);
    return {
      status: "error",
      error:
        error instanceof Error &&
        /CSV|ID_PIEZA|Plantilla|PRODUCCION|XML de matriz/.test(error.message)
          ? error.message
          : "No se pudo leer el CSV o la matriz para revisar el mapeo.",
    };
  }
}

export async function loadDriveCsv(csv: DriveFile) {
  const bytes = await downloadDriveFile(csv, csvLimit);
  return parseDriveCsv(bytes);
}

export function parseDriveCsv(bytes: Buffer) {
  let text: string, encodingNotice: string | undefined;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes);
    encodingNotice =
      "El CSV usa Windows-1252; se convirtió a UTF-8 para interpretar sus datos.";
  }
  return { bytes, production: productionByPiece(text), encodingNotice };
}

export async function loadDriveMatrix(matrix: DriveFile) {
  return parseClientMatrix(
    matrix.name,
    await downloadDriveFile(matrix, matrixLimit),
  );
}

export async function deploymentPieces(files: DriveFile[]) {
  const pieces: QaPieceFile[] = [];
  // Same-name files are kept (§6.1): the oldest keeps the base identity.
  const images = files
    .filter((file) => file.version && imageMime(file))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, "es") ||
        (Date.parse(a.createdTime ?? "") || 0) -
          (Date.parse(b.createdTime ?? "") || 0) ||
        a.id.localeCompare(b.id),
    );
  if (images.length > 1000)
    throw new DriveFolderError("La campaña supera el límite de 1000 piezas.");
  for (const file of images) {
    if (!file.version) continue;
    const contentHash =
      file.md5Checksum ??
      (Number(file.size) > imageLimit
        ? `oversized:${file.id}:${file.version}`
        : undefined) ??
      createHash("sha256")
        .update(await downloadDriveFile(file, imageLimit))
        .digest("hex");
    pieces.push({
      ...toQaFile(file),
      createdAt: Date.parse(file.createdTime ?? "") || 0,
      mimeType: file.mimeType,
      driveId: file.id,
      driveVersion: file.version,
      contentHash,
    });
  }

  return pieces;
}
