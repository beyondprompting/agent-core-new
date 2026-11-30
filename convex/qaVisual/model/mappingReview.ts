import { v, type Infer } from "convex/values";
import type { ColumnValue, MappingProblem } from "./mapping";
import { rankRows } from "./similarity";

export const REVIEW_BATCH = 5;
/**
 * Free rows sent to the model for each piece without a row: the most similar ones. Sending
 * every free row with every piece made the request too long for large campaigns.
 */
export const ROWS_PER_PIECE = 8;
/** Changes when what the model receives or how it is asked changes: old answers expire. */
const REVIEW_INPUT_VERSION = 1;

export const mappingSources = v.object({
  excelFileId: v.optional(v.string()),
  csvFileId: v.optional(v.string()),
  resourcesFolderId: v.optional(v.string()),
  editablesFolderId: v.optional(v.string()),
  deploymentFolderId: v.optional(v.string()),
});

/** Same sources, same key: used to know if a saved folder check still applies. */
export const sourceSelectionKey = (s: Infer<typeof mappingSources> = {}) =>
  JSON.stringify([
    s.excelFileId ?? "",
    s.csvFileId ?? "",
    s.resourcesFolderId ?? "",
    s.editablesFolderId ?? "",
    s.deploymentFolderId ?? "",
  ]);

export const mappingProposal = v.object({
  piece: v.string(),
  source: v.union(v.literal("ai"), v.literal("code")),
  explanation: v.string(),
  csvLine: v.optional(v.number()),
  order: v.optional(v.string()),
  hasEdits: v.boolean(),
  rejected: v.optional(v.string()),
  /** {@link reviewInputKey} of what the model saw for this piece. */
  inputKey: v.optional(v.string()),
});

export type Proposal = Infer<typeof mappingProposal>;

type KeyRow = { csvLine: number; id: string; values: ColumnValue[] };
const valueOf = (values: ColumnValue[], column: string) =>
  values.find((item) => item.column === column)?.value ?? "";

/** Size written in a CSV row, to rank the rows offered to a piece. */
export const freeRowSize = (row: KeyRow) => {
  const width = Number(valueOf(row.values, "ANCHO_PX"));
  const height = Number(valueOf(row.values, "ALTO_PX"));
  return width && height ? { width, height } : undefined;
};

/** The free rows offered to a piece without a row: the model only chooses among them. */
export function offeredRows<T extends KeyRow>(
  problem: Pick<MappingProblem, "piece" | "width" | "height">,
  freeRows: T[],
) {
  return rankRows(
    { name: problem.piece, width: problem.width, height: problem.height },
    freeRows,
    freeRowSize,
  )
    .slice(0, ROWS_PER_PIECE)
    .map(({ row }) => row);
}

/** cyrb53: a short, stable hash that runs the same in the browser and in Convex. */
function hash(text: string) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const pairs = (values: ColumnValue[] = []) =>
  values.map(({ column, value }) => [column, value]);

/**
 * Fingerprint of everything the model receives about one piece: its problem, its CSV row,
 * the candidate orders and the free rows offered to it. A saved answer of Gemini is shown
 * while the fingerprint is the same, even after closing the dialog or after the CSV changed
 * in other rows; when the data of the piece changes, the piece has to be reviewed again.
 */
export function reviewInputKey(
  problem: Pick<
    MappingProblem,
    "piece" | "status" | "width" | "height" | "csvLines" | "csv" | "candidates"
  >,
  freeRows: KeyRow[],
) {
  const rowProblem =
    problem.status === "csv_missing" || problem.status === "csv_duplicate";
  return hash(
    JSON.stringify([
      REVIEW_INPUT_VERSION,
      problem.piece,
      problem.status,
      problem.width ?? 0,
      problem.height ?? 0,
      problem.csvLines ?? [],
      pairs(problem.csv),
      (problem.candidates ?? []).map((c) => [
        c.row,
        pairs(c.values),
        c.width ?? 0,
        c.height ?? 0,
        c.date ?? "",
        c.differences.map((d) => [d.column, d.csvValue, d.matrixValue]),
      ]),
      rowProblem
        ? offeredRows(problem, freeRows).map((row) => [
            row.csvLine,
            row.id,
            pairs(row.values),
          ])
        : [],
    ]),
  );
}
