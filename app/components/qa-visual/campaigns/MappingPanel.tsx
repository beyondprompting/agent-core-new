import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import {
  checkAnswer,
  orderHash,
  placeChoice,
  rowHash,
  type MappingChoice,
  type Proposal,
} from "@/convex/qaVisual/model/mappingReview";
import type { FunctionArgs } from "convex/server";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleDashed,
  Download,
  EyeOff,
  LoaderCircle,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Undo2,
} from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { campaignError } from "@/app/lib/qa-visual/campaign-model";
import {
  foldName as fold,
  nameWords as words,
  rankRows,
} from "@/convex/qaVisual/model/similarity";
import type { FolderInspection, SourceSelection } from "./FolderChecklist";
import { CellChange, InlineChange, ValueChange } from "./ValueChange";
import { diffSummary, diffText } from "@/app/lib/qa-visual/text-diff";

type Mapping = NonNullable<
  Extract<FolderInspection, { folder: unknown }>["mapping"]
>;
type Ready = Extract<Mapping, { status: "ready" }>;
type Problem = Ready["problems"][number];
type Candidate = NonNullable<Problem["candidates"]>[number];
type Row = Ready["freeRows"][number];
type Suggestion = Omit<Proposal, "deps"> & {
  failed?: boolean;
  /** The answer no longer matches the rows it saw: shown, never chosen automatically. */
  outdated?: string;
  /** Why its row cannot be accepted: taken by another piece, or rows with the same data. */
  rejectedKind?: "taken" | "repeated";
  rejectedLines?: number[];
};
type Edit = FunctionArgs<
  typeof api.qaVisual.campaignRegistration.applyCsvFix
>["edits"][number];
type Choice = {
  csvLine?: number;
  order?: string;
  mode?: "csv" | "same";
  /** «Son lo mismo» for every piece of the campaign or only for this piece. */
  scope?: "campaign" | "piece";
};
type PieceState = "pending" | "chosen" | "approve" | "exclude";
/** «Hallazgos» first, then the table, then the changes to apply; and the side lists. */
type Screen =
  | "summary"
  | "table"
  | "changes"
  | "orphans"
  | "equivalences"
  | "exclusions";
/**
 * What the team has to do with a piece, as «Hallazgos» and the filters of the table say it.
 * A piece has one kind, and also `matrix` when the row it takes will differ from the matrix.
 */
type Kind =
  | "rename"
  | "repeated"
  | "taken"
  | "norow"
  | "unreviewed"
  | "matrix"
  | "ambiguous";
type Filter = Kind | "all";

/** Names of the identity columns for people. */
const columnName: Record<string, string> = {
  ID_PIEZA: "ID_PIEZA",
  CAMPAÑA: "Campaña",
  FASE: "Fase",
  CANAL: "Canal",
  MEDIO_PLATAFORMA: "Plataforma",
  FORMATO_TIPO: "Formato",
};
/** «FECHAS_HOY.ai» → «HOY»: the date slot as the team says it. */
const shortDate = (slot: string) =>
  slot.replace(/^FECHAS?_/i, "").replace(/\.ai$/i, "");
const statusName: Record<Problem["status"], string> = {
  csv_missing: "Sin fila en el CSV",
  csv_duplicate: "Nombre repetido en el CSV",
  matrix_missing: "Sin pedido en la matriz",
  matrix_ambiguous: "Varios pedidos posibles",
};

const stem = (name: string) => name.replace(/\.[^.]+$/, "");
/** Row and order values arrive as a list: Convex field names cannot be «CAMPAÑA». */
const valueOf = (
  values: { column: string; value: string }[] | undefined,
  column: string,
) => values?.find((item) => item.column === column)?.value ?? "";

const rowSize = (row: Row) => {
  const width = Number(valueOf(row.values, "ANCHO_PX"));
  const height = Number(valueOf(row.values, "ALTO_PX"));
  return width && height ? { width, height } : undefined;
};

/**
 * A file name or an ID that wraps between its words. Words that are not in `other` are
 * highlighted, so two long names can be compared at a glance.
 */
function Name({
  text,
  other,
  prefix = "",
}: {
  text: string;
  other?: Set<string>;
  prefix?: string;
}) {
  const shown =
    prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
  const parts = shown.split(/([^\p{L}\p{N}]+)/u);
  return (
    <>
      {prefix && text.startsWith(prefix) && (
        <span className="qc-name-prefix">
          {prefix.split("_").map((part, i, all) => (
            <Fragment key={i}>
              {part}
              {i < all.length - 1 && (
                <>
                  _<wbr />
                </>
              )}
            </Fragment>
          ))}
        </span>
      )}
      {parts.map((part, i) =>
        i % 2 ? (
          <Fragment key={i}>
            {part}
            <wbr />
          </Fragment>
        ) : part && other && !other.has(fold(part)) ? (
          <mark key={i} className="qc-diff-word">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

function download(name: string, content: string) {
  const url = URL.createObjectURL(
    new Blob([content], { type: "text/csv;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Same data in every column shown: two rows that nothing tells apart. */
const rowData = (row: Row) =>
  JSON.stringify(row.values.map((v) => [v.column, v.value]));

/** Changes of the CSV that the choices of the panel produce. */
function choiceEdits(
  problems: Problem[],
  choices: Record<string, Choice>,
  rows: Ready["freeRows"],
  suggestions: Map<string, Suggestion>,
): Edit[] {
  const lineOwner = new Map(
    Object.entries(choices).flatMap(([piece, c]) =>
      c.csvLine !== undefined ? [[c.csvLine, piece] as const] : [],
    ),
  );
  return problems.flatMap((problem): Edit[] => {
    const choice = choices[problem.piece];
    const suggestion = suggestions.get(problem.piece);
    if (!choice) return [];
    if (problem.status === "csv_duplicate") {
      // The chosen row keeps the ID; the other rows lose it, unless another piece takes them.
      if (choice.csvLine === undefined) return [];
      return (problem.csvLines ?? []).flatMap((line): Edit[] => {
        const row = rows.find((r) => r.csvLine === line);
        if (line === choice.csvLine || !row || lineOwner.has(line)) return [];
        return [
          {
            csvLine: line,
            column: "ID_PIEZA",
            from: row.id,
            to: "",
            piece: problem.piece,
            reason: `El ID está repetido: queda solo en la línea ${choice.csvLine}, la fila elegida para la pieza.`,
            origin: "manual",
          },
        ];
      });
    }
    if (choice.csvLine !== undefined) {
      const row = rows.find((r) => r.csvLine === choice.csvLine);
      if (!row) return [];
      const fromAi = suggestion?.csvLine === row.csvLine && suggestion.hasEdits;
      return [
        {
          csvLine: row.csvLine,
          column: "ID_PIEZA",
          from: row.id,
          to: stem(problem.piece),
          piece: problem.piece,
          reason: fromAi
            ? suggestion.explanation
            : "Fila elegida a mano en el panel.",
          origin: fromAi ? "ai" : "manual",
        },
      ];
    }
    if (choice.order && choice.mode === "csv") {
      const order = problem.candidates?.find((c) => c.row === choice.order);
      const csvLine = problem.csvLines?.[0];
      if (!order || !csvLine) return [];
      const fromAi = suggestion?.order === order.row && suggestion.hasEdits;
      return order.differences.map((d) => ({
        csvLine,
        column: d.column,
        from: d.csvValue,
        to: d.matrixValue,
        piece: problem.piece,
        reason: fromAi
          ? suggestion.explanation
          : `Se copia el valor del pedido de la fila ${order.row} de la matriz.`,
        origin: fromAi ? ("ai" as const) : ("manual" as const),
        order: order.row,
      }));
    }
    return [];
  });
}

/** One line in «Fuentes»: how many pieces are linked; the details are in «Piezas». */
export function MappingSummary({
  mapping,
  canContinue,
  onOpen,
}: {
  mapping: Mapping;
  canContinue: boolean;
  onOpen: () => void;
}) {
  const complete = mapping.status === "ready" && mapping.unmapped === 0;
  return (
    <div className="qc-mapping-summary-card">
      <span
        className={`qc-check-icon ${mapping.status === "error" ? "missing" : complete ? "ok" : "choose"}`}
      >
        {complete ? (
          <Check size={14} aria-hidden />
        ) : (
          <AlertCircle size={14} aria-hidden />
        )}
      </span>
      <div>
        <strong>
          Mapeo de piezas
          {mapping.status === "ready"
            ? ` · ${mapping.linked} de ${mapping.total} vinculadas`
            : ""}
        </strong>
        <p>
          {mapping.status === "error"
            ? mapping.error
            : complete
              ? "Cada pieza tiene su fila en el CSV y su pedido en la matriz."
              : `${mapping.unmapped} ${mapping.unmapped === 1 ? "pieza para revisar" : "piezas para revisar"} en el paso siguiente.`}
        </p>
      </div>
      {canContinue && mapping.status === "ready" && (
        <button
          type="button"
          className="qc-button secondary small"
          onClick={onOpen}
        >
          {complete ? "Ver piezas" : "Revisar piezas"}
          <ArrowRight size={14} aria-hidden />
        </button>
      )}
    </div>
  );
}

/**
 * «Mapeo de piezas» (§5.5). Code compares the pieces, the CSV and the matrix and shows every
 * difference. For each one the team can choose the CSV row or the matrix order by hand, ask
 * Gemini to explain it and propose a fix, fix the CSV in Drive and update, approve that
 * two values say the same, or exclude the piece. Every change is verified by code and needs
 * an explicit authorization. Only the internal CSV can be modified; the client's matrix never.
 *
 * Layout: the pieces to solve on the left, the selected one (or the changes to apply) on the
 * right, and a bar with what is ready to apply or exclude.
 */
export function MappingPanel({
  mapping,
  campaignId,
  draft,
  selection,
  disabled,
  loading = false,
  onBusy,
  onChanged,
}: {
  mapping: Mapping;
  campaignId: Id<"qaVisualCampaigns">;
  /** The campaign is being registered: nothing is imported until it is created. */
  draft: boolean;
  selection: SourceSelection;
  disabled: boolean;
  /** The folder is being inspected again. */
  loading?: boolean;
  onBusy: (busy: boolean) => void;
  /** The CSV, the exclusions or the equivalences changed: verify again. */
  onChanged: (inspection?: FolderInspection) => void;
}) {
  const where = { campaignId };
  const startReview = useMutation(api.qaVisual.mappingReviews.start);
  const stopReview = useMutation(api.qaVisual.mappingReviews.stop);
  const check = useAction(api.qaVisual.campaignRegistration.checkCsvFix);
  const apply = useAction(api.qaVisual.campaignRegistration.applyCsvFix);
  const approve = useAction(
    api.qaVisual.campaignRegistration.approveEquivalence,
  );
  const exclude = useMutation(api.qaVisual.overrides.excludePieces);
  const include = useMutation(api.qaVisual.overrides.includePiece);
  const revoke = useMutation(api.qaVisual.equivalences.revoke);
  const exclusions = useQuery(api.qaVisual.overrides.exclusions, {
    campaignId,
  });
  // Gemini's saved answers, one per piece; each is shown while the piece's data is the same.
  const answers = useQuery(api.qaVisual.mappingReviews.proposals, {
    campaignId,
  });
  const equivalences = useQuery(api.qaVisual.equivalences.list, {
    campaignId,
  });
  const saveChoices = useMutation(
    api.qaVisual.mappingChoices.save,
  ).withOptimisticUpdate((store, args) => {
    const key = { campaignId: args.campaignId };
    const current = store.getQuery(api.qaVisual.mappingChoices.get, key);
    if (!current) return;
    const next = new Map(current.map((c) => [c.piece, c]));
    for (const choice of args.choices)
      if (
        choice.csvLine !== undefined ||
        choice.order !== undefined ||
        choice.dismissed !== undefined
      )
        next.set(choice.piece, choice);
      else next.delete(choice.piece);
    store.setQuery(api.qaVisual.mappingChoices.get, key, [...next.values()]);
  });
  const [pending, setPending] = useState<
    | "check"
    | "apply"
    | "exclude"
    | "approve"
    | "refresh"
    | "start"
    | "stop"
    | null
  >(null);
  const [checked, setChecked] = useState<{
    key: string;
    errors?: string[];
    warnings?: string[];
    next?: string[];
  }>();
  const [authorized, setAuthorized] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [fixed, setFixed] = useState<{ name: string; content: string }>();
  const [screen, setScreen] = useState<Screen>("summary");
  const [filter, setFilter] = useState<Filter>("all");
  // The piece of the table whose decision is open, under its row.
  const [open, setOpen] = useState<string>();
  const [query, setQuery] = useState("");
  // Search and «Ver todas» of the rows offered to one piece.
  const [picker, setPicker] = useState({ piece: "", text: "", all: false });
  // Rows of the table, to keep the open one in view.
  const tableRows = useRef(new Map<string, HTMLTableRowElement>());
  useEffect(() => {
    if (screen === "table" && open)
      tableRows.current.get(open)?.scrollIntoView({ block: "nearest" });
  }, [screen, open]);
  const ready = mapping.status === "ready" ? mapping : undefined;
  // Runs, answers and choices belong to the campaign and its sources, not to a Drive version
  // of the CSV: each answer and each choice is checked against the current rows.
  const hasCsv = Boolean(ready && selection.csvFileId);
  const review = useQuery(
    api.qaVisual.mappingReviews.current,
    hasCsv ? { campaignId, selection } : "skip",
  );
  const reviewing = review?.status === "running" ? review : undefined;
  const saved = useQuery(
    api.qaVisual.mappingChoices.get,
    hasCsv ? { campaignId } : "skip",
  );
  const loadingReview =
    hasCsv &&
    (review === undefined || saved === undefined || answers === undefined);
  const busy = disabled || Boolean(pending) || loadingReview;
  const locked = busy || Boolean(reviewing);
  const mappingBusy = Boolean(pending) || Boolean(reviewing) || loadingReview;
  useEffect(() => {
    onBusy(mappingBusy);
  }, [mappingBusy, onBusy]);
  const { choices, suggestions, staleChoices } = useMemo(() => {
    const problems = new Map(ready?.problems.map((p) => [p.piece, p]));
    const freeRows = ready?.freeRows ?? [];
    const free = new Map(freeRows.map((r) => [r.csvLine, r]));
    // The saved choices, each where its row is now; a choice whose row or order changed is
    // stale: the piece shows why and waits for a new choice.
    const choices: Record<string, Choice> = Object.create(null);
    const staleChoices = new Map<string, string>();
    const suggestions = new Map<string, Suggestion>();
    const taken = new Map<number, string>();
    for (const { piece, dismissed: _, ...choice } of saved ?? []) {
      const problem = problems.get(piece);
      // Empty entries come from the automatic choices of Gemini, which no longer exist.
      if (
        !problem ||
        (choice.csvLine === undefined && choice.order === undefined)
      )
        continue;
      const place = placeChoice(choice, problem, freeRows);
      if (place.status === "gone") continue;
      const line = place.status === "ok" ? place.csvLine : undefined;
      if (place.status === "stale" || (line !== undefined && taken.has(line))) {
        staleChoices.set(
          piece,
          place.status === "stale"
            ? place.reason
            : `La fila que elegiste ya está elegida para otra pieza. Elegila de nuevo.`,
        );
        continue;
      }
      const { rowHash: _r, orderHash: _o, scope, ...rest } = choice;
      choices[piece] = {
        ...rest,
        // «Every campaign of the client» no longer exists: such a choice is for the campaign.
        ...(scope ? { scope: scope === "piece" ? "piece" : "campaign" } : {}),
        ...(line !== undefined ? { csvLine: line } : {}),
      };
      if (line !== undefined) taken.set(line, piece);
    }
    // Two free rows with the same data: the team chooses, not Gemini nor the panel.
    const twins = (line: number) => {
      const row = free.get(line);
      return row
        ? freeRows.filter(
            (r) =>
              r.csvLine !== line &&
              !taken.has(r.csvLine) &&
              rowData(r) === rowData(row),
          )
        : [];
    };
    // Gemini's answers, each compared with the rows it saw: current or outdated. They are
    // proposals: nothing is marked to apply until the team accepts them.
    for (const { model: _, deps, ...answer } of answers ?? []) {
      const problem = problems.get(answer.piece);
      if (!problem) continue;
      const state = checkAnswer(
        { deps, csvLine: answer.csvLine, order: answer.order },
        problem,
        freeRows,
      );
      if (!state.current) {
        suggestions.set(answer.piece, {
          ...answer,
          csvLine: undefined,
          order: undefined,
          rejected: undefined,
          hasEdits: false,
          outdated: state.reason,
        });
        continue;
      }
      const proposal: Suggestion = {
        ...answer,
        ...(state.csvLine !== undefined ? { csvLine: state.csvLine } : {}),
      };
      suggestions.set(proposal.piece, proposal);
      if (!proposal.hasEdits || proposal.csvLine === undefined) continue;
      const owner = taken.get(proposal.csvLine);
      if (owner && owner !== proposal.piece) {
        suggestions.set(proposal.piece, {
          ...proposal,
          csvLine: undefined,
          hasEdits: false,
          rejected: `La fila de la línea ${proposal.csvLine} ya está elegida para otra pieza. Elegí la fila a mano.`,
          rejectedKind: "taken",
          rejectedLines: [proposal.csvLine],
        });
        continue;
      }
      const same = twins(proposal.csvLine);
      if (same.length)
        suggestions.set(proposal.piece, {
          ...proposal,
          csvLine: undefined,
          hasEdits: false,
          rejected: `Las líneas ${[proposal.csvLine, ...same.map((r) => r.csvLine)].join(" y ")} tienen los mismos datos: elegí vos cuál es la de esta pieza.`,
          rejectedKind: "repeated",
          rejectedLines: [proposal.csvLine, ...same.map((r) => r.csvLine)],
        });
    }
    for (const { piece, error } of review?.failed ?? [])
      if (!suggestions.has(piece) || suggestions.get(piece)?.outdated)
        suggestions.set(piece, {
          piece,
          source: "code",
          explanation: error,
          hasEdits: false,
          failed: true,
        });
    return { choices, suggestions, staleChoices };
  }, [ready, review, saved, answers]);
  const scheduled = useMemo(() => new Set(reviewing?.scheduled), [reviewing]);
  // The free rows most similar to each piece without a row, as the table offers them.
  const similarRows = useMemo(
    () =>
      new Map(
        (ready?.problems ?? [])
          .filter((p) => p.status === "csv_missing")
          .map((p) => [
            p.piece,
            rankRows(
              { name: p.piece, width: p.width, height: p.height },
              ready!.freeRows,
              rowSize,
            ).slice(0, 8),
          ]),
      ),
    [ready],
  );
  const edits = useMemo(
    () =>
      ready
        ? choiceEdits(ready.problems, choices, ready.freeRows, suggestions)
        : [],
    [ready, choices, suggestions],
  );
  const editsKey = JSON.stringify(edits);
  const verified =
    checked?.key === editsKey && !checked.errors?.length ? checked : undefined;
  const takenLines = new Map(
    Object.entries(choices).flatMap(([piece, c]) =>
      c.csvLine !== undefined ? [[c.csvLine, piece] as const] : [],
    ),
  );

  async function run<T>(
    kind: NonNullable<typeof pending>,
    task: () => Promise<T>,
  ) {
    setPending(kind);
    setError("");
    setNotice("");
    try {
      return await task();
    } catch (cause) {
      setError(campaignError(cause));
    } finally {
      setPending(null);
    }
  }

  const saveManual = (changes: MappingChoice[]) => {
    if (!hasCsv || !changes.length) return;
    void saveChoices({ campaignId, choices: changes }).catch((cause) =>
      setError(campaignError(cause)),
    );
    setChecked(undefined);
    setAuthorized(false);
  };
  /** A choice keeps the hash of its row or order: it follows the row if lines move. */
  const anchored = (
    piece: string,
    choice: Choice | undefined,
  ): MappingChoice => {
    if (choice?.csvLine !== undefined) {
      const row = ready?.freeRows.find((r) => r.csvLine === choice.csvLine);
      return {
        piece,
        ...choice,
        ...(row ? { rowHash: rowHash(row.values) } : {}),
      };
    }
    if (choice?.order !== undefined) {
      const order = ready?.problems
        .find((p) => p.piece === piece)
        ?.candidates?.find((c) => c.row === choice.order);
      return {
        piece,
        ...choice,
        ...(order ? { orderHash: orderHash(order) } : {}),
      };
    }
    return { piece };
  };
  const choose = (piece: string, choice: Choice | undefined) =>
    saveManual([anchored(piece, choice)]);
  /** The change Gemini proposes for a piece, when it can be marked as it is. */
  const proposalOf = (piece: string): Choice | undefined => {
    const s = suggestions.get(piece);
    if (s?.source !== "ai" || s.outdated || s.rejected || !s.hasEdits) return;
    if (s.csvLine !== undefined) return { csvLine: s.csvLine };
    if (s.order) return { order: s.order, mode: "csv" };
  };
  /** Marks the proposals of Gemini for these pieces; a row already chosen is skipped. */
  const acceptProposals = (pieces: string[]) => {
    const used = new Set(takenLines.keys());
    const marked = pieces.flatMap((piece) => {
      const proposal = proposalOf(piece);
      if (!proposal || choices[piece]) return [];
      if (proposal.csvLine !== undefined) {
        if (used.has(proposal.csvLine)) return [];
        used.add(proposal.csvLine);
      }
      return [anchored(piece, proposal)];
    });
    saveManual(marked);
  };
  /** «Descartar»: no change stays marked. */
  const dismissChoices = () =>
    saveManual(Object.keys(choices).map((piece) => ({ piece })));
  /** After applying: the choices of the corrected pieces are done. */
  const discardChoices = (pieces: string[]) =>
    saveManual([...new Set(pieces)].map((piece) => ({ piece })));

  // Pieces without a current answer of Gemini (new, changed, outdated or failed).
  const isUnreviewed = (piece: string) => {
    const answer = suggestions.get(piece);
    return answer?.source !== "ai" || Boolean(answer.outdated);
  };
  const unreviewed = (ready?.problems ?? [])
    .map((p) => p.piece)
    .filter(isUnreviewed);
  /** Gemini reviews only these pieces, and only when asked: it is never automatic. */
  const askGemini = (pieces: string[]) =>
    run("start", async () => {
      if (!ready || !hasCsv || !pieces.length) return;
      const missing = pieces.filter(isUnreviewed);
      await startReview({
        campaignId,
        selection,
        pieces: missing.length ? missing : pieces,
      });
      setChecked(undefined);
      setAuthorized(false);
      setFixed(undefined);
    });

  const verifyEdits = () =>
    run("check", async () => {
      if (!ready) return;
      const result = await check({
        ...where,
        ...selection,
        csvHash: ready.csv.contentHash ?? "",
        edits,
      });
      if (result.error) return setError(result.error);
      setChecked({ key: editsKey, ...result });
    });

  const authorize = () =>
    run("apply", async () => {
      if (!ready) return;
      const model = review?.model;
      const result = await apply({
        ...where,
        ...selection,
        csvHash: ready.csv.contentHash ?? "",
        edits,
        ...(model ? { model } : {}),
      });
      if (result.error) {
        setError(result.error);
        if (result.download) setFixed(result.download);
        return;
      }
      discardChoices(edits.flatMap((edit) => (edit.piece ? [edit.piece] : [])));
      setScreen("summary");
      setOpen(undefined);
      setNotice(
        `Se aplicaron ${result.applied} ${result.applied === 1 ? "cambio" : "cambios"} en «${ready.csv.name}». Drive guarda la versión anterior.` +
          (draft
            ? ""
            : " La campaña se está actualizando con el CSV corregido."),
      );
      onChanged(result.inspection);
    });

  const approveSame = (problem: Problem, choice: Choice) =>
    run("approve", async () => {
      const order = problem.candidates?.find((c) => c.row === choice.order);
      if (!order) return;
      const result = await approve({
        campaignId,
        ...selection,
        piece: problem.piece,
        order: order.row,
        scope: choice.scope ?? "campaign",
        equivalences: order.differences,
      });
      if (result.error) return setError(result.error);
      choose(problem.piece, undefined);
      setOpen(undefined);
      setNotice(
        `Equivalencia aprobada ${choice.scope === "piece" ? "solo para esta pieza" : "para toda esta campaña"}. El CSV no se modificó.${draft ? "" : " La campaña se está actualizando."}`,
      );
      onChanged(result.inspection);
    });

  // Reads Drive again. Choices and answers stay while their rows are the same.
  const refresh = () =>
    run("refresh", async () => {
      setChecked(undefined);
      setAuthorized(false);
      onChanged();
    });

  const excludeChosen = () =>
    run("exclude", async () => {
      const { excluded } = await exclude({
        campaignId,
        fileNames: chosen,
        note: reason,
      });
      for (const piece of chosen) choose(piece, undefined);
      setChosen([]);
      setReason("");
      setNotice(
        `${excluded} ${excluded === 1 ? "pieza excluida" : "piezas excluidas"} del análisis.${draft ? "" : " La campaña se está actualizando."}`,
      );
      onChanged();
    });

  if (!ready)
    return (
      <section className="qc-mapping" aria-label="Mapeo de piezas">
        <div className="qc-callout danger" role="alert">
          <AlertCircle size={16} aria-hidden />
          <div>
            <strong>No se pudo revisar el mapeo de piezas</strong>
            <p>{mapping.status === "error" ? mapping.error : ""}</p>
          </div>
        </div>
      </section>
    );

  const complete = ready.unmapped === 0;
  const reviewedCount = ready.problems.length - unreviewed.length;
  const byPiece = new Map(ready.problems.map((p) => [p.piece, p]));
  // Pieces in the order of the groups: the table and «Siguiente» follow it.
  const ordered = ready.groups.flatMap((g) =>
    g.pieces.filter((piece) => byPiece.has(piece)),
  );
  const stateOf = (piece: string): PieceState => {
    const choice = choices[piece];
    if (chosen.includes(piece)) return "exclude";
    if (
      choice?.csvLine !== undefined ||
      (choice?.order && choice.mode === "csv")
    )
      return "chosen";
    if (choice?.mode === "same") return "approve";
    return "pending";
  };
  const pendingCount = ordered.filter((p) => stateOf(p) === "pending").length;
  const needle = fold(query.trim());
  const matches = (piece: string) => !needle || fold(piece).includes(needle);
  const duplicateLines = new Set(
    ready.problems.flatMap((p) =>
      p.status === "csv_duplicate" ? (p.csvLines ?? []) : [],
    ),
  );
  const freeAt = (line: number | undefined) =>
    line === undefined
      ? undefined
      : ready.freeRows.find((r) => r.csvLine === line);
  /** The row a piece without a row would take: chosen, or proposed by the AI. */
  const targetRow = (piece: string) =>
    freeAt(choices[piece]?.csvLine ?? proposalOf(piece)?.csvLine);
  /**
   * The free rows clearly like a piece share their ID (and how similar they are): nothing in
   * the name tells them apart, so the team chooses. Code knows it without the AI.
   */
  const tiedRows = (piece: string) => {
    // Rows that repeat the exact name of another piece are that piece's to choose.
    const free = (similarRows.get(piece) ?? []).filter(({ row }) => {
      const owner = takenLines.get(row.csvLine);
      return (!owner || owner === piece) && !duplicateLines.has(row.csvLine);
    });
    const best = free[0];
    // Only rows clearly like the piece: most of the words of the name and the same size.
    const problem = byPiece.get(piece);
    if (!best || best.score < 0.6 || (problem?.width && !best.sized)) return [];
    const ties = free.filter(
      (item) =>
        fold(item.row.id) === fold(best.row.id) && item.score === best.score,
    );
    return ties.length > 1 ? ties.map(({ row }) => row.csvLine) : [];
  };
  const kindOf = (piece: string): Kind => {
    const problem = byPiece.get(piece)!;
    if (problem.status === "csv_duplicate") return "repeated";
    if (problem.status === "matrix_missing") return "matrix";
    if (problem.status === "matrix_ambiguous") return "ambiguous";
    if (targetRow(piece)) return "rename";
    const answer = suggestions.get(piece);
    if (answer?.rejectedKind) return answer.rejectedKind;
    if (tiedRows(piece).length) return "repeated";
    return answer?.source === "ai" && !answer.outdated ? "norow" : "unreviewed";
  };
  /** The differences with the matrix of the row a piece will take, before it takes it. */
  const futureDifferences = (piece: string) => {
    if (byPiece.get(piece)?.status !== "csv_missing") return undefined;
    const target = targetRow(piece);
    // Without a row yet, repeated rows that all differ in the same way also tell it.
    const rows = target
      ? [target]
      : repeatedLines(piece).flatMap((line) => {
          const row = freeAt(line);
          return row ? [row] : [];
        });
    const [first] = rows;
    const matrix = first?.matrix;
    if (
      matrix?.status !== "missing" ||
      !matrix.differences?.length ||
      rows.some(
        (row) =>
          JSON.stringify(row.matrix?.differences) !==
          JSON.stringify(matrix.differences),
      )
    )
      return undefined;
    return matrix.differences;
  };
  const kindsOf = (piece: string): Kind[] => {
    const kind = kindOf(piece);
    return (kind === "rename" || kind === "repeated") &&
      futureDifferences(piece)
      ? [kind, "matrix"]
      : [kind];
  };
  /** The CSV lines a piece is about, when it has more than one possible row. */
  const repeatedLines = (piece: string) => {
    const problem = byPiece.get(piece)!;
    if (problem.status === "csv_duplicate") return problem.csvLines ?? [];
    return suggestions.get(piece)?.rejectedKind === "repeated"
      ? (suggestions.get(piece)?.rejectedLines ?? [])
      : tiedRows(piece);
  };
  const inFilter = (piece: string) =>
    filter === "all" || kindsOf(piece).includes(filter);
  const visible = ordered.filter((p) => inFilter(p) && matches(p));
  const others = [
    {
      kind: "orphans" as const,
      label: "Filas del CSV sin pieza",
      count: ready.orphanRows.length,
    },
    {
      kind: "equivalences" as const,
      label: "Equivalencias aprobadas",
      count: equivalences?.items.length ?? 0,
    },
    {
      kind: "exclusions" as const,
      label: "Piezas excluidas",
      count: exclusions?.length ?? 0,
    },
  ].filter((item) => item.count > 0);
  const percent = (n: number) =>
    `${ready.total ? (n / ready.total) * 100 : 0}%`;
  /** Proposals of Gemini that can be marked and are not marked yet. */
  const openProposals = (pieces: string[]) =>
    pieces.filter((piece) => !choices[piece] && proposalOf(piece));
  const showTable = (next: Filter, piece?: string) => {
    setFilter(next);
    setQuery("");
    setOpen(piece);
    setScreen("table");
  };
  /** The next piece still pending after `piece`, in the order of the table. */
  const nextPendingAfter = (piece: string) => {
    const list = sorted.includes(piece) ? sorted : ordered;
    const at = list.indexOf(piece);
    return [...list.slice(at + 1), ...list.slice(0, at)].find(
      (p) => p !== piece && stateOf(p) === "pending",
    );
  };

  const toggleChosen = (piece: string, on: boolean) =>
    setChosen((list) =>
      on ? [...list, piece] : list.filter((p) => p !== piece),
    );

  /** A free row of the CSV, as the team recognizes it: format, size and date. */
  function rowFacts(problem: Problem, row: Row) {
    const size = rowSize(row);
    const format = valueOf(row.values, "FORMATO_TIPO");
    const date = shortDate(valueOf(row.values, "SLOT_FECHA"));
    const otherSize =
      size &&
      problem.width &&
      (size.width !== problem.width || size.height !== problem.height);
    return (
      <span className="qc-tags">
        {format && <span className="qc-tag">{format}</span>}
        {size && (
          <span className={`qc-tag${otherSize ? " warn" : ""}`}>
            {size.width}×{size.height}
            {otherSize ? " · otra medida" : ""}
          </span>
        )}
        {date && <span className="qc-tag">{date}</span>}
      </span>
    );
  }

  function orderFacts(problem: Problem, order: Candidate) {
    const otherSize =
      order.width &&
      problem.width &&
      (order.width !== problem.width || order.height !== problem.height);
    return (
      <span className="qc-tags">
        {valueOf(order.values, "FORMATO_TIPO") && (
          <span className="qc-tag">
            {valueOf(order.values, "FORMATO_TIPO")}
          </span>
        )}
        {valueOf(order.values, "MEDIO_PLATAFORMA") && (
          <span className="qc-tag">
            {valueOf(order.values, "MEDIO_PLATAFORMA")}
          </span>
        )}
        {order.width && order.height ? (
          <span className={`qc-tag${otherSize ? " warn" : ""}`}>
            {order.width}×{order.height}
            {otherSize ? " · otra medida" : ""}
          </span>
        ) : null}
        {order.date && <span className="qc-tag">{order.date}</span>}
      </span>
    );
  }

  /** Rows with the same value in every column shown. */
  function sameRows(rows: Row[]) {
    return rows.every((row) => rowData(row) === rowData(rows[0]));
  }

  /** The columns in which a row differs from the others of its group, as tags. */
  function rowDifferences(row: Row, group: Row[]) {
    const columns = row.values
      .map((v) => v.column)
      .filter(
        (column) =>
          column !== "ID_PIEZA" &&
          group.some(
            (other) =>
              valueOf(other.values, column) !== valueOf(row.values, column),
          ),
      );
    // Columns empty in this row but filled in another one also tell them apart.
    for (const other of group)
      for (const v of other.values)
        if (
          v.column !== "ID_PIEZA" &&
          !columns.includes(v.column) &&
          valueOf(row.values, v.column) !== v.value
        )
          columns.push(v.column);
    if (!columns.length) return null;
    return (
      <span className="qc-tags">
        {columns.map((column) => (
          <span key={column} className="qc-tag">
            {column}: {valueOf(row.values, column) || "(vacío)"}
          </span>
        ))}
      </span>
    );
  }

  /** «¿Cuál es la fila de esta pieza?»: one suggested row and the others on demand. */
  function rowSection(problem: Problem, choice: Choice) {
    const pieceSet = new Set(words(stem(problem.piece)));
    const ranked = rankRows(
      { name: problem.piece, width: problem.width, height: problem.height },
      ready!.freeRows,
      rowSize,
    );
    if (!ranked.length)
      return (
        <div className="qc-callout warning">
          <AlertCircle size={16} aria-hidden />
          <p>
            No quedan filas libres en el CSV. Agregá la fila de esta pieza en
            Drive y tocá «Actualizar», o excluila.
          </p>
        </div>
      );
    const picked = ranked.find(({ row }) => row.csvLine === choice.csvLine);
    if (picked)
      return (
        <div className="qc-done">
          <CircleCheck size={18} aria-hidden />
          <div>
            <div className="qc-done-head">
              <strong>Línea {picked.row.csvLine} del CSV</strong>
              {rowFacts(problem, picked.row)}
              {geminiTag(problem, choice)}
            </div>
            <ValueChange
              label="Se corrige su ID_PIEZA"
              before={picked.row.id}
              after={stem(problem.piece)}
              mono
            />
          </div>
          <button
            type="button"
            className="qc-link-button"
            disabled={busy}
            onClick={() => choose(problem.piece, undefined)}
          >
            Cambiar
          </button>
        </div>
      );
    const takenBy = (row: Row) => {
      const owner = takenLines.get(row.csvLine);
      return owner && owner !== problem.piece ? owner : undefined;
    };
    const suggestion = suggestions.get(problem.piece);
    const proposed =
      suggestion?.source === "ai" && !suggestion.outdated
        ? suggestion.csvLine
        : undefined;
    const best =
      ranked.find(({ row }) => row.csvLine === proposed && !takenBy(row)) ??
      ranked.find(({ row }) => !takenBy(row));
    const byGemini = best !== undefined && best.row.csvLine === proposed;
    // Free rows with the same ID as the best one: nothing in the name tells them apart, so
    // the panel shows them together and the team chooses.
    const ties = best
      ? ranked.filter(
          (item) =>
            !takenBy(item.row) &&
            fold(item.row.id) === fold(best.row.id) &&
            item.score === best.score,
        )
      : [];
    const tied = ties.length > 1;
    const own = picker.piece === problem.piece;
    const open = own && picker.all;
    const search = fold((own ? picker.text : "").trim());
    const others = ranked
      .filter((item) => item !== best && !(tied && ties.includes(item)))
      .filter(
        ({ row }) =>
          !search ||
          fold(
            [`${row.csvLine}`, row.id, ...row.values.map((v) => v.value)].join(
              " ",
            ),
          ).includes(search),
      );
    return (
      <section className="qc-detail-section">
        <h4 className="qc-question">
          ¿Cuál es la fila de esta pieza en el CSV?
        </h4>
        {best && tied && (
          <div className="qc-suggest">
            <div className="qc-suggest-head">
              <span className="qc-tag warn">Mismo ID_PIEZA</span>
              <b>
                Líneas{" "}
                {ties
                  .map(({ row }) => row.csvLine)
                  .join(", ")
                  .replace(/, (\d+)$/, " y $1")}
              </b>
            </div>
            <p className="qc-mapping-note">
              {ties.length === 2 ? "Las dos filas" : `Las ${ties.length} filas`}{" "}
              tienen el mismo ID_PIEZA
              {sameRows(ties.map((t) => t.row))
                ? " y los mismos datos: nada indica cuál es la de esta pieza. Elegila vos. Si corresponden a fechas o versiones distintas, completalo en el CSV en Drive y tocá «Actualizar»."
                : ". Elegí la que corresponde a esta pieza según los datos en los que difieren."}
            </p>
            <ValueChange
              label="Su ID_PIEZA quedaría así"
              before={best.row.id}
              after={stem(problem.piece)}
              mono
            />
            <ul className="qc-picks qc-tie-rows">
              {ties.map(({ row }) => (
                <li key={row.csvLine}>
                  <div>
                    <span className="qc-pick-title">
                      <b>Línea {row.csvLine}</b>
                      {rowFacts(problem, row)}
                    </span>
                    {rowDifferences(
                      row,
                      ties.map((t) => t.row),
                    )}
                  </div>
                  <button
                    type="button"
                    className="qc-button secondary small"
                    disabled={busy}
                    onClick={() =>
                      choose(problem.piece, { csvLine: row.csvLine })
                    }
                  >
                    Usar la línea {row.csvLine}
                  </button>
                </li>
              ))}
            </ul>
            {!open && ranked.length > ties.length && (
              <button
                type="button"
                className="qc-link-button"
                onClick={() =>
                  setPicker({ piece: problem.piece, text: "", all: true })
                }
              >
                Ninguna: ver otras filas ({ranked.length - ties.length})
              </button>
            )}
          </div>
        )}
        {best && !tied && (
          <div className="qc-suggest">
            <div className="qc-suggest-head">
              {byGemini ? (
                <span className="qc-tag ai" title={suggestion?.explanation}>
                  <Sparkles size={11} aria-hidden />
                  Propuesta de la IA
                </span>
              ) : (
                <span className="qc-tag">La más parecida</span>
              )}
              <b>Línea {best.row.csvLine}</b>
              {rowFacts(problem, best.row)}
            </div>
            <ValueChange
              label="Su ID_PIEZA quedaría así"
              before={best.row.id}
              after={stem(problem.piece)}
              mono
            />
            <div className="qc-suggest-actions">
              <button
                type="button"
                className="qc-button primary small"
                disabled={busy}
                onClick={() =>
                  choose(problem.piece, { csvLine: best.row.csvLine })
                }
              >
                <Check size={14} aria-hidden />
                Usar esta fila y corregir su ID
              </button>
              {!open && ranked.length > 1 && (
                <button
                  type="button"
                  className="qc-link-button"
                  onClick={() =>
                    setPicker({ piece: problem.piece, text: "", all: true })
                  }
                >
                  No es esta: ver otras filas ({ranked.length - 1})
                </button>
              )}
            </div>
          </div>
        )}
        {(open || !best) && (
          <div className="qc-more">
            <label className="qc-search">
              <Search size={14} aria-hidden />
              <input
                type="search"
                value={own ? picker.text : ""}
                placeholder="Buscar por nombre, línea o formato"
                aria-label="Buscar una fila del CSV"
                onChange={(event) =>
                  setPicker({
                    piece: problem.piece,
                    text: event.target.value,
                    all: true,
                  })
                }
              />
            </label>
            <ul className="qc-picks">
              {others.map(({ row }) => {
                const owner = takenBy(row);
                return (
                  <li key={row.csvLine}>
                    <div>
                      <span className="qc-pick-title">
                        <b>Línea {row.csvLine}</b>
                        {rowFacts(problem, row)}
                      </span>
                      <code className="qc-option-id">
                        <Name text={row.id || "(sin ID)"} other={pieceSet} />
                      </code>
                    </div>
                    <button
                      type="button"
                      className="qc-button secondary small"
                      disabled={busy || Boolean(owner)}
                      title={owner ? `Elegida para ${owner}` : undefined}
                      onClick={() =>
                        choose(problem.piece, { csvLine: row.csvLine })
                      }
                    >
                      {owner ? "En uso" : "Usar"}
                    </button>
                  </li>
                );
              })}
              {!others.length && (
                <li className="qc-mapping-note">
                  Ninguna fila coincide con la búsqueda.
                </li>
              )}
            </ul>
          </div>
        )}
      </section>
    );
  }

  /**
   * The name of the piece is the ID of several rows with different data. The team chooses
   * which one is the piece's row; the others lose the ID (their data stays) so they can be
   * chosen for other pieces. Nothing is decided by the panel.
   */
  function duplicateSection(problem: Problem, choice: Choice) {
    const lines = problem.csvLines ?? [];
    const rows = lines.flatMap((line) => {
      const row = ready!.freeRows.find((r) => r.csvLine === line);
      return row ? [row] : [];
    });
    const ownerOf = (line: number) => {
      const owner = takenLines.get(line);
      return owner && owner !== problem.piece ? owner : undefined;
    };
    const kept = rows.find((row) => row.csvLine === choice.csvLine);
    if (kept)
      return (
        <div className="qc-done">
          <CircleCheck size={18} aria-hidden />
          <div>
            <div className="qc-done-head">
              <strong>Línea {kept.csvLine} del CSV</strong>
              {rowFacts(problem, kept)}
            </div>
            <ul className="qc-diffs">
              {rows
                .filter((row) => row !== kept)
                .map((row) => {
                  const owner = ownerOf(row.csvLine);
                  return (
                    <li key={row.csvLine}>
                      <b>Línea {row.csvLine}</b>
                      {owner ? (
                        <span>
                          pasa a ser la fila de{" "}
                          <code>
                            <Name text={stem(owner)} />
                          </code>
                        </span>
                      ) : (
                        <span>
                          se le quita el ID_PIEZA; sus datos quedan para otra
                          pieza
                        </span>
                      )}
                    </li>
                  );
                })}
            </ul>
          </div>
          <button
            type="button"
            className="qc-link-button"
            disabled={busy}
            onClick={() => choose(problem.piece, undefined)}
          >
            Cambiar
          </button>
        </div>
      );
    return (
      <section className="qc-detail-section">
        <h4 className="qc-question">
          ¿Cuál de estas filas es la de esta pieza?
        </h4>
        <div className="qc-suggest">
          <p className="qc-mapping-note">
            Las {rows.length} filas tienen este nombre en ID_PIEZA pero datos
            distintos, así que no se sabe contra cuál revisar la pieza. La que
            elijas queda con el ID; a las otras se les quita el ID_PIEZA (el
            resto de sus datos no cambia) y las podés elegir para otras piezas.
          </p>
          <ul className="qc-picks qc-tie-rows">
            {rows.map((row) => {
              const owner = ownerOf(row.csvLine);
              return (
                <li key={row.csvLine}>
                  <div>
                    <span className="qc-pick-title">
                      <b>Línea {row.csvLine}</b>
                      {rowFacts(problem, row)}
                    </span>
                    {rowDifferences(row, rows)}
                  </div>
                  <button
                    type="button"
                    className="qc-button secondary small"
                    disabled={busy || Boolean(owner)}
                    title={owner ? `Elegida para ${owner}` : undefined}
                    onClick={() =>
                      choose(problem.piece, { csvLine: row.csvLine })
                    }
                  >
                    {owner ? "En uso" : `Usar la línea ${row.csvLine}`}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </section>
    );
  }

  /**
   * The differences of an order with the CSV row. `compare`: what each file says, side by
   * side; `fix`: the CSV value that is replaced by the matrix value.
   */
  function differenceList(order: Candidate, mode: "compare" | "fix") {
    if (mode === "fix")
      return (
        <ul className="qc-diffs">
          {order.differences.map((d) => (
            <li key={d.column}>
              <b>{columnName[d.column] ?? d.column}</b>
              <InlineChange before={d.csvValue} after={d.matrixValue} />
            </li>
          ))}
        </ul>
      );
    return (
      <table className="qc-diff-table">
        <thead>
          <tr>
            <th scope="col">
              <span className="qc-sr-only">Columna</span>
            </th>
            <th scope="col">En el CSV</th>
            <th scope="col">En la matriz</th>
          </tr>
        </thead>
        <tbody>
          {order.differences.map((d) => (
            <tr key={d.column}>
              <th scope="row">{columnName[d.column] ?? d.column}</th>
              <td>
                <span className="qc-diff-csv">{d.csvValue || "(vacío)"}</span>
              </td>
              <td>
                <span className="qc-diff-matrix">{d.matrixValue}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  /** The piece's choice is the change Gemini proposed: the change itself explains it. */
  function acceptsGemini(problem: Problem, choice: Choice | undefined) {
    const suggestion = suggestions.get(problem.piece);
    if (!suggestion?.hasEdits || !choice) return false;
    if (choice.csvLine !== undefined)
      return suggestion.csvLine === choice.csvLine;
    return choice.mode === "csv" && suggestion.order === choice.order;
  }

  /** «Gemini» on a choice that is Gemini's proposal; its explanation on hover. */
  function geminiTag(problem: Problem, choice: Choice) {
    const suggestion = suggestions.get(problem.piece);
    if (
      !suggestion ||
      suggestion.source !== "ai" ||
      !acceptsGemini(problem, choice)
    )
      return null;
    return (
      <span className="qc-tag ai" title={suggestion.explanation}>
        <Sparkles size={11} aria-hidden />
        IA
      </span>
    );
  }

  /** Pieces whose order differs from the matrix in the same values as `order`. */
  function sameDifference(order: Candidate) {
    const key = (d: Candidate["differences"][number]) =>
      [d.column, fold(d.csvValue), fold(d.matrixValue)].join("|");
    const wanted = order.differences.map(key);
    return ready!.problems.filter(
      (p) =>
        p.status === "matrix_missing" &&
        p.candidates?.some((c) => {
          const own = new Set(c.differences.map(key));
          return wanted.every((k) => own.has(k));
        }),
    ).length;
  }

  /**
   * The CSV row and the order of the matrix do not say the same. Three ways out: they say
   * the same (for every piece of this campaign or only this one; the CSV is not changed),
   * change the CSV to the matrix value, or choose another order. The matrix never changes.
   */
  function orderSection(problem: Problem, choice: Choice) {
    const candidates = problem.candidates ?? [];
    const suggestion = suggestions.get(problem.piece);
    const line = problem.csvLines?.[0];
    if (!candidates.length)
      return (
        <div className="qc-callout warning">
          <AlertCircle size={16} aria-hidden />
          <p>
            Ningún pedido de la matriz se parece a esta fila. Revisala en Drive
            y tocá «Actualizar», o excluí la pieza.
          </p>
        </div>
      );
    const order =
      candidates.find((c) => c.row === choice.order) ??
      candidates.find((c) => c.row === suggestion?.order) ??
      candidates[0];
    const own = picker.piece === problem.piece;
    const listing = own && picker.all;
    const mode = choice.order === order.row ? choice.mode : undefined;
    const scope = choice.scope ?? "campaign";
    const shared = sameDifference(order);
    const values = order.differences
      .map((d) => `«${d.matrixValue}»`)
      .join(" y ");
    return (
      <section className="qc-detail-section">
        <h4 className="qc-question">El CSV y la matriz no dicen lo mismo</h4>
        <div className="qc-suggest">
          <div className="qc-suggest-head">
            {order.row === suggestion?.order && suggestion.source === "ai" ? (
              <span className="qc-tag ai" title={suggestion.explanation}>
                <Sparkles size={11} aria-hidden />
                Pedido propuesto por la IA
              </span>
            ) : (
              <span className="qc-tag">
                {choice.order === order.row
                  ? "Pedido elegido"
                  : "Pedido más parecido"}
              </span>
            )}
            <b>Fila {order.row} de la matriz</b>
            {orderFacts(problem, order)}
          </div>
          {differenceList(order, "compare")}
          <div className="qc-ways" role="radiogroup" aria-label="Qué hacer">
            <div className={`qc-way${mode === "same" ? " on" : ""}`}>
              <button
                type="button"
                role="radio"
                aria-checked={mode === "same"}
                disabled={busy}
                onClick={() =>
                  choose(problem.piece, {
                    order: order.row,
                    mode: "same",
                    scope,
                  })
                }
              >
                <span className="qc-way-dot" aria-hidden />
                <span>
                  <b>Son lo mismo</b>
                  <small>
                    El CSV no se cambia: los valores se toman como iguales, solo
                    en esta campaña.
                  </small>
                </span>
              </button>
              {mode === "same" && (
                <div className="qc-way-more">
                  <div
                    className="qc-segmented"
                    role="radiogroup"
                    aria-label="Para qué piezas"
                  >
                    {(
                      [
                        [
                          "campaign",
                          shared > 1
                            ? `Toda esta campaña (${shared} piezas)`
                            : "Toda esta campaña",
                        ],
                        ["piece", "Solo esta pieza"],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={scope === value}
                        disabled={locked}
                        onClick={() =>
                          choose(problem.piece, { ...choice, scope: value })
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="qc-button primary small"
                    disabled={locked}
                    onClick={() => void approveSame(problem, choice)}
                  >
                    {pending === "approve" ? (
                      <LoaderCircle size={14} className="qc-spin" aria-hidden />
                    ) : (
                      <Check size={14} aria-hidden />
                    )}
                    Aprobar
                  </button>
                </div>
              )}
            </div>
            <div className={`qc-way${mode === "csv" ? " on" : ""}`}>
              <button
                type="button"
                role="radio"
                aria-checked={mode === "csv"}
                disabled={busy}
                onClick={() =>
                  choose(
                    problem.piece,
                    mode === "csv"
                      ? { order: order.row }
                      : { order: order.row, mode: "csv" },
                  )
                }
              >
                <span className="qc-way-dot" aria-hidden />
                <span>
                  <b>Cambiar el CSV a {values}</b>
                  <small>
                    Se escribe en la línea {line} del CSV cuando apliques los
                    cambios. La matriz del cliente nunca se modifica.
                  </small>
                </span>
              </button>
              {mode === "csv" && (
                <div className="qc-way-more">
                  {differenceList(order, "fix")}
                </div>
              )}
            </div>
            {candidates.length > 1 && (
              <div className={`qc-way${listing ? " on" : ""}`}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={listing}
                  onClick={() =>
                    setPicker({
                      piece: problem.piece,
                      text: "",
                      all: !listing,
                    })
                  }
                >
                  <span className="qc-way-dot" aria-hidden />
                  <span>
                    <b>No es este pedido</b>
                    <small>
                      Elegir otro pedido de la matriz ({candidates.length - 1}).
                    </small>
                  </span>
                </button>
                {listing && (
                  <ul className="qc-picks qc-way-more">
                    {candidates
                      .filter((c) => c !== order)
                      .map((candidate) => (
                        <li key={candidate.row}>
                          <div>
                            <span className="qc-pick-title">
                              <b>Fila {candidate.row}</b>
                              {orderFacts(problem, candidate)}
                            </span>
                            <span className="qc-mapping-note">
                              Distinto en{" "}
                              {candidate.differences
                                .map((d) => columnName[d.column] ?? d.column)
                                .join(" y ")}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="qc-button secondary small"
                            disabled={busy}
                            onClick={() => {
                              choose(problem.piece, { order: candidate.row });
                              setPicker({
                                piece: problem.piece,
                                text: "",
                                all: false,
                              });
                            }}
                          >
                            Elegir
                          </button>
                        </li>
                      ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  function pieceDetail(problem: Problem) {
    const suggestion = suggestions.get(problem.piece);
    const choice = choices[problem.piece] ?? {};
    const state = stateOf(problem.piece);
    const line = problem.csvLines?.[0];
    const summary: Record<Problem["status"], string> = {
      csv_missing: "No hay ninguna fila del CSV con este nombre.",
      csv_duplicate: `Su nombre está repetido en las líneas ${problem.csvLines?.join(", ")} del CSV.`,
      matrix_missing: `Su fila del CSV (línea ${line}) no coincide con ningún pedido de la matriz.`,
      matrix_ambiguous: `Su fila del CSV (línea ${line}) coincide con más de un pedido de la matriz.`,
    };
    // The generic explanation of code repeats what the panel already says: only Gemini's is
    // shown, and not when its proposal is the choice: the change itself shows it.
    const showGeminiNote =
      suggestion &&
      (suggestion.failed ||
        suggestion.rejected ||
        (suggestion.source === "ai" && !acceptsGemini(problem, choice)));
    return (
      <article className="qc-detail" key={problem.piece}>
        <header className="qc-detail-head">
          <div className="qc-detail-meta">
            <span className="qc-tag warn">{statusName[problem.status]}</span>
            {problem.width && problem.height ? (
              <span className="qc-tag">
                {problem.width}×{problem.height}
              </span>
            ) : null}
            <span className="qc-detail-exclude">
              {!reviewing && hasCsv && state !== "exclude" && (
                <button
                  type="button"
                  className="qc-button ghost small"
                  disabled={busy}
                  title="La IA propone cómo resolverla. No cambia nada."
                  onClick={() => void askGemini([problem.piece])}
                >
                  <Sparkles size={14} aria-hidden />
                  {suggestion?.source === "ai" && !suggestion.outdated
                    ? "Volver a revisar con IA"
                    : "Revisar con IA"}
                </button>
              )}
              <button
                type="button"
                className="qc-button ghost small"
                disabled={busy}
                onClick={() => toggleChosen(problem.piece, state !== "exclude")}
              >
                <EyeOff size={14} aria-hidden />
                {state === "exclude" ? "No excluir" : "Excluir del análisis"}
              </button>
            </span>
          </div>
          <h3 className="qc-detail-name">
            <Name text={stem(problem.piece)} />
            <span className="qc-name-prefix">
              {problem.piece.slice(stem(problem.piece).length)}
            </span>
          </h3>
          <p className="qc-detail-why">{summary[problem.status]}</p>
        </header>

        {scheduled.has(problem.piece) && !suggestion && (
          <div className="qc-neon">
            <LoaderCircle size={15} className="qc-spin" aria-hidden />
            <div>
              <strong>IA</strong>
              <p>Revisando esta pieza…</p>
            </div>
          </div>
        )}
        {showGeminiNote && (
          <div
            className={`qc-neon${suggestion.source === "ai" ? "" : suggestion.failed ? " failed" : " code"}`}
          >
            {suggestion.failed ? (
              <AlertCircle size={15} aria-hidden />
            ) : (
              <Sparkles size={15} aria-hidden />
            )}
            <div>
              <strong>
                {suggestion.source === "ai" ? "IA" : "Revisión automática"}
                {suggestion.outdated && (
                  <span className="qc-tag warn qc-outdated-tag">
                    Desactualizada
                  </span>
                )}
              </strong>
              <p>{suggestion.explanation}</p>
              {suggestion.outdated && (
                <p className="qc-mapping-rejected">
                  {suggestion.outdated} Volvé a revisar la pieza con IA.
                </p>
              )}
              {suggestion.rejected && (
                <p className="qc-mapping-rejected">{suggestion.rejected}</p>
              )}
            </div>
          </div>
        )}

        {staleChoices.has(problem.piece) && state !== "exclude" && (
          <div className="qc-callout warning" role="status">
            <AlertCircle size={16} aria-hidden />
            <p>{staleChoices.get(problem.piece)}</p>
          </div>
        )}

        {state === "exclude" ? (
          <div className="qc-done muted">
            <EyeOff size={18} aria-hidden />
            <div>
              <strong>Marcada para excluir del análisis</strong>
              <p>Escribí el motivo en la barra de abajo y tocá «Excluir».</p>
            </div>
          </div>
        ) : (
          <>
            {problem.status === "csv_missing" && rowSection(problem, choice)}
            {problem.status === "csv_duplicate" &&
              duplicateSection(problem, choice)}
            {problem.status === "matrix_missing" &&
              orderSection(problem, choice)}
            {problem.status === "matrix_ambiguous" && (
              <section className="qc-detail-section">
                <p className="qc-mapping-note">
                  Estos pedidos dicen lo mismo y tampoco se distinguen por
                  medidas ni por fecha. Completá en Drive las medidas o la fecha
                  de esta pieza en el CSV y tocá «Actualizar», o excluila.
                </p>
                <ul className="qc-picks">
                  {(problem.candidates ?? []).map((candidate) => (
                    <li key={candidate.row}>
                      <span className="qc-pick-title">
                        <b>Fila {candidate.row}</b>
                        {orderFacts(problem, candidate)}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}

        <footer className="qc-detail-nav">
          <span>
            {pendingCount} {pendingCount === 1 ? "pendiente" : "pendientes"}
          </span>
          <button
            type="button"
            className="qc-button ghost small"
            onClick={() => setOpen(undefined)}
          >
            Cerrar
          </button>
          {nextPendingAfter(problem.piece) && (
            <button
              type="button"
              className={`qc-button small ${state === "pending" ? "secondary" : "primary"}`}
              onClick={() => setOpen(nextPendingAfter(problem.piece))}
            >
              {state === "pending" ? "Saltar" : "Siguiente pendiente"}
              <ArrowRight size={14} aria-hidden />
            </button>
          )}
        </footer>
      </article>
    );
  }

  function changesDetail() {
    return (
      <article className="qc-detail">
        <header className="qc-detail-head">
          <h3 className="qc-detail-title">
            {edits.length} {edits.length === 1 ? "cambio" : "cambios"} en «
            {ready!.csv.name}»
          </h3>
          <p className="qc-detail-why">
            Solo cambian estas celdas del CSV interno. La matriz del cliente no
            se modifica.
          </p>
        </header>
        {edits.length > 0 ? (
          <ol className="qc-changes">
            {edits.map((edit) => (
              <li key={`${edit.csvLine}:${edit.column}`}>
                <div className="qc-change-head">
                  <b>Línea {edit.csvLine}</b>
                  <span>{columnName[edit.column] ?? edit.column}</span>
                  <em
                    className={`qc-tag ${edit.origin === "ai" ? "ai" : ""}`}
                    title={edit.origin === "ai" ? edit.reason : undefined}
                  >
                    {edit.origin === "ai"
                      ? "Propuesta de la IA"
                      : "Elegido a mano"}
                  </em>
                  <button
                    type="button"
                    className="qc-link-button"
                    onClick={() => showTable("all", edit.piece)}
                  >
                    Ver pieza
                  </button>
                </div>
                <ValueChange
                  before={edit.from}
                  after={edit.to}
                  mono={edit.column === "ID_PIEZA"}
                />
              </li>
            ))}
          </ol>
        ) : (
          <p className="qc-mapping-note">Todavía no elegiste ningún cambio.</p>
        )}
        {checked?.key === editsKey && checked.errors?.length ? (
          <div className="qc-callout danger" role="alert">
            <AlertCircle size={16} aria-hidden />
            <div>
              <strong>Los cambios no pasaron la verificación</strong>
              <ul className="qc-plain-list">
                {checked.errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}
        {verified && (
          <div className="qc-verify">
            <div className="qc-callout success">
              <ShieldCheck size={16} aria-hidden />
              <p>
                Verificado: solo cambian estas celdas, cada pieza queda con su
                propia fila del CSV, los pedidos elegidos son los que quedan
                vinculados y ninguna pieza vinculada pierde su vínculo.
              </p>
            </div>
            {verified.warnings?.map((w) => (
              <div key={w} className="qc-callout warning">
                <AlertCircle size={16} aria-hidden />
                <p>Revisá antes de autorizar: {w}</p>
              </div>
            ))}
            {verified.next?.map((n) => (
              <div key={n} className="qc-callout info">
                <ArrowRight size={16} aria-hidden />
                <p>{n} Lo vas a poder resolver después de aplicar.</p>
              </div>
            ))}
            {!ready!.csv.canEdit && (
              <p className="qc-mapping-note">
                La cuenta de servicio no tiene permiso de <b>Editor</b> sobre «
                {ready!.csv.name}». Si Drive rechaza el cambio, vas a poder
                descargar el CSV corregido y reemplazarlo a mano.
              </p>
            )}
            <label className="qc-authorize">
              <input
                type="checkbox"
                checked={authorized}
                disabled={locked}
                onChange={(event) => setAuthorized(event.target.checked)}
              />
              <span>
                Autorizo reemplazar el contenido de «{ready!.csv.name}» en Drive
                con estos {edits.length} cambios. Drive guarda la versión
                anterior.
              </span>
            </label>
          </div>
        )}
        {edits.length > 0 && (
          <div className="qc-detail-actions">
            {!verified ? (
              <button
                type="button"
                className="qc-button primary small"
                disabled={locked}
                onClick={() => void verifyEdits()}
              >
                {pending === "check" ? (
                  <LoaderCircle size={14} className="qc-spin" aria-hidden />
                ) : (
                  <ShieldCheck size={14} aria-hidden />
                )}
                {pending === "check" ? "Verificando…" : "Verificar cambios"}
              </button>
            ) : (
              <button
                type="button"
                className="qc-button primary small"
                disabled={locked || !authorized}
                onClick={() => void authorize()}
              >
                {pending === "apply" ? (
                  <LoaderCircle size={14} className="qc-spin" aria-hidden />
                ) : (
                  <Check size={14} aria-hidden />
                )}
                {pending === "apply"
                  ? "Aplicando…"
                  : `Aplicar ${edits.length} ${edits.length === 1 ? "cambio" : "cambios"}`}
              </button>
            )}
            <button
              type="button"
              className="qc-button ghost small"
              disabled={locked}
              onClick={() => {
                dismissChoices();
                setChecked(undefined);
                setAuthorized(false);
                setScreen("table");
              }}
            >
              Descartar cambios
            </button>
          </div>
        )}
        {fixed && (
          <div className="qc-detail-actions">
            <button
              type="button"
              className="qc-button secondary small"
              onClick={() => download(fixed.name, fixed.content)}
            >
              <Download size={14} aria-hidden />
              Descargar CSV corregido
            </button>
          </div>
        )}
      </article>
    );
  }

  function listDetail(kind: "orphans" | "equivalences" | "exclusions") {
    if (kind === "orphans")
      return (
        <article className="qc-detail">
          <header className="qc-detail-head">
            <h3 className="qc-detail-title">
              {ready!.orphanRows.length}{" "}
              {ready!.orphanRows.length === 1
                ? "fila del CSV no corresponde"
                : "filas del CSV no corresponden"}{" "}
              a ninguna pieza
            </h3>
            <p className="qc-detail-why">
              Puede faltar una pieza en la carpeta o sobrar una fila en el CSV.
              Es solo un aviso: no bloquea el análisis. Estas filas se pueden
              elegir para las piezas sin fila.
            </p>
          </header>
          <ul className="qc-rows">
            {ready!.orphanRows.map((row) => (
              <li key={row.csvLine}>
                <b>Línea {row.csvLine}</b>
                <code>
                  <Name text={row.id} />
                </code>
              </li>
            ))}
          </ul>
        </article>
      );
    if (kind === "equivalences")
      return (
        <article className="qc-detail">
          <header className="qc-detail-head">
            <h3 className="qc-detail-title">Equivalencias aprobadas</h3>
            <p className="qc-detail-why">
              Valores del CSV que dicen lo mismo que la matriz. El CSV no se
              modificó.
            </p>
          </header>
          <ul className="qc-rows">
            {(equivalences?.items ?? []).map((row) => (
              <li key={row.id}>
                <b>{row.column}</b>
                <span>
                  «{row.csvValue}» = «{row.matrixValue}»
                </span>
                <small>
                  {row.scope === "piece" && row.piece
                    ? `Solo para ${stem(row.piece)}`
                    : "Para toda esta campaña"}
                </small>
                <button
                  type="button"
                  className="qc-link-button"
                  disabled={locked}
                  onClick={() =>
                    void run("approve", async () => {
                      await revoke({ campaignId, equivalenceId: row.id });
                      setNotice(
                        "Se quitó la equivalencia. La campaña se está actualizando.",
                      );
                      onChanged();
                    })
                  }
                >
                  <Undo2 size={12} aria-hidden />
                  Quitar
                </button>
              </li>
            ))}
          </ul>
        </article>
      );
    return (
      <article className="qc-detail">
        <header className="qc-detail-head">
          <h3 className="qc-detail-title">Piezas excluidas del análisis</h3>
        </header>
        <ul className="qc-rows">
          {(exclusions ?? []).map((row) => (
            <li key={row.id}>
              <code>
                <Name text={row.name} />
              </code>
              <small>{row.note}</small>
              <button
                type="button"
                className="qc-link-button"
                disabled={locked}
                onClick={() =>
                  void run("exclude", async () => {
                    await include({ overrideId: row.id });
                    setNotice(
                      `«${row.name}» vuelve a analizarse. La campaña se está actualizando.`,
                    );
                    onChanged();
                  })
                }
              >
                <Undo2 size={12} aria-hidden />
                Volver a incluir
              </button>
            </li>
          ))}
        </ul>
      </article>
    );
  }

  const rowAt = (line: number | undefined) =>
    line === undefined
      ? undefined
      : ready.freeRows.find((r) => r.csvLine === line);
  /** The order shown for a piece without its order: chosen, Gemini's or the closest. */
  const shownOrder = (problem: Problem) => {
    if (problem.status !== "matrix_missing") return undefined;
    const candidates = problem.candidates ?? [];
    const choice = choices[problem.piece];
    const suggestion = suggestions.get(problem.piece);
    return (
      candidates.find((c) => c.row === choice?.order) ??
      candidates.find((c) => c.row === suggestion?.order) ??
      candidates[0]
    );
  };
  /** The CSV row a piece would use: the chosen one or the one Gemini proposes. */
  const shownRow = (problem: Problem) => {
    const choice = choices[problem.piece];
    if (problem.status === "csv_missing")
      return rowAt(choice?.csvLine ?? proposalOf(problem.piece)?.csvLine);
    if (problem.status === "csv_duplicate") {
      const rows = (problem.csvLines ?? []).flatMap((line) => {
        const row = rowAt(line);
        return row ? [row] : [];
      });
      return (
        rows.find((r) => r.csvLine === choice?.csvLine) ??
        (rows.length && sameRows(rows) ? rows[0] : undefined)
      );
    }
    return undefined;
  };
  /** The line of the CSV a piece is shown at: its row, or the row it would take. */
  const lineOf = (problem: Problem) => {
    if (problem.status === "csv_missing") {
      const lines = repeatedLines(problem.piece);
      return (
        shownRow(problem)?.csvLine ??
        (lines.length ? Math.min(...lines) : undefined)
      );
    }
    const chosenLine = choices[problem.piece]?.csvLine;
    const lines = problem.csvLines ?? [];
    return chosenLine !== undefined && lines.includes(chosenLine)
      ? chosenLine
      : lines.length
        ? Math.min(...lines)
        : undefined;
  };
  // The table follows the CSV: by line, and the pieces without a row at the end.
  const sorted = visible
    .map((piece, i) => ({ piece, i, line: lineOf(byPiece.get(piece)!) }))
    .sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity) || a.i - b.i)
    .map(({ piece }) => piece);
  const valuesOf = (problem: Problem) => {
    if (
      problem.status === "matrix_missing" ||
      problem.status === "matrix_ambiguous"
    )
      return problem.csv;
    const row = shownRow(problem);
    if (row) return row.values;
    // Repeated rows with the same data: what they say is known.
    const rows = repeatedLines(problem.piece).flatMap((line) => {
      const found = rowAt(line);
      return found ? [found] : [];
    });
    return rows.length && sameRows(rows) ? rows[0].values : undefined;
  };
  const identityColumns = Object.keys(columnName).filter(
    (c) => c !== "ID_PIEZA",
  );
  // The columns of the table: FORMATO_TIPO always; the other identity columns when one of the
  // pieces shown differs from the matrix there.
  /** The differences with the matrix of a piece: of its row, or of the row it will take. */
  const differencesOf = (problem: Problem) =>
    shownOrder(problem)?.differences ?? futureDifferences(problem.piece);
  const tableColumns = identityColumns.filter(
    (column) =>
      column === "FORMATO_TIPO" ||
      visible.some((piece) =>
        differencesOf(byPiece.get(piece)!)?.some((d) => d.column === column),
      ),
  );

  const quoted = (items: string[]) =>
    items
      .map((item) => `«${item}»`)
      .join(", ")
      .replace(/, ([^,]+)$/, " y $1");
  /** «agregar «OFFLINE_» y «_HOY»»: how the ID of a row changes to the piece's name. */
  const idChange = (piece: string) => {
    const row = targetRow(piece);
    const summary = row && diffSummary(diffText(row.id, stem(piece)), 6);
    if (!summary) return undefined;
    return [
      summary.added.length ? `agregar ${quoted(summary.added)}` : "",
      summary.removed.length ? `quitar ${quoted(summary.removed)}` : "",
    ]
      .filter(Boolean)
      .join(" y ");
  };
  /** «Formato: «POST» en el CSV, «Post Estático» en la matriz». */
  const differenceText = (differences: Candidate["differences"]) =>
    differences
      .map(
        (d) =>
          `${columnName[d.column] ?? d.column}: «${d.csvValue || "(vacío)"}» en el CSV, «${d.matrixValue}» en la matriz`,
      )
      .join(" · ");
  /** Pieces grouped by a text, the largest groups first. */
  function groupBy(
    pieces: string[],
    keyOf: (piece: string) => string | undefined,
  ) {
    const groups = new Map<string, string[]>();
    const rest: string[] = [];
    for (const piece of pieces) {
      const key = keyOf(piece);
      if (key === undefined) rest.push(piece);
      else groups.set(key, [...(groups.get(key) ?? []), piece]);
    }
    return {
      groups: [...groups.entries()]
        .map(([label, list]) => ({ label, pieces: list }))
        .sort((a, b) => b.pieces.length - a.pieces.length),
      rest,
    };
  }

  const kindName: Record<Kind, string> = {
    rename: "Nombre distinto",
    repeated: "Filas repetidas",
    taken: "Fila ya usada",
    norow: "Sin fila en el CSV",
    unreviewed: "Sin coincidencia",
    matrix: "Distinto que la matriz",
    ambiguous: "Varios pedidos",
  };
  const kindOrder: Kind[] = [
    "rename",
    "repeated",
    "taken",
    "norow",
    "unreviewed",
    "matrix",
    "ambiguous",
  ];
  const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  const piecesOf = (kind: Kind) =>
    ordered.filter((piece) => kindsOf(piece).includes(kind));

  /** A short line under a finding, with what it groups and its own buttons. */
  function findingLine(
    key: string,
    count: number | undefined,
    text: string,
    buttons: ReactNode,
  ) {
    return (
      <li key={key}>
        {count !== undefined && (
          <b className="qc-finding-line-count">{count}</b>
        )}
        <span>{text}</span>
        {buttons}
      </li>
    );
  }

  /** The finding of one kind: how many, what happens, what to do. */
  function finding(kind: Kind) {
    const pieces = piecesOf(kind);
    if (!pieces.length) return null;
    const n = pieces.length;
    const marked = pieces.filter((p) => stateOf(p) === "chosen");
    const proposals = openProposals(pieces);
    // In «no coincide con la matriz», the AI only helps the pieces that already have a row.
    const missing = pieces.filter(
      (p) =>
        isUnreviewed(p) &&
        !(scheduled.has(p) && !suggestions.has(p)) &&
        (kind !== "matrix" || byPiece.get(p)?.status !== "csv_missing"),
    );
    const running = pieces.filter(
      (p) =>
        scheduled.has(p) &&
        (!suggestions.has(p) || suggestions.get(p)?.outdated),
    );
    const view = (piece?: string) => (
      <button
        type="button"
        className="qc-link-button"
        onClick={() => showTable(kind, piece)}
      >
        Ver
      </button>
    );
    const ai = (label: string) =>
      hasCsv && !reviewing && missing.length > 0 ? (
        <button
          type="button"
          className="qc-button secondary small"
          disabled={busy}
          title="La IA propone cómo resolverlas. No cambia nada."
          onClick={() => void askGemini(missing)}
        >
          <Sparkles size={14} aria-hidden />
          {label} ({missing.length})
        </button>
      ) : null;
    const solve = (label: string, primary: boolean) => (
      <button
        type="button"
        className={`qc-button small ${primary ? "primary" : "ghost"}`}
        onClick={() => showTable(kind)}
      >
        {label}
        <ArrowRight size={14} aria-hidden />
      </button>
    );
    let title = "";
    let detail = "";
    let lines: ReactNode[] = [];
    let actions: ReactNode[] = [];
    if (kind === "rename") {
      const byChange = groupBy(pieces, idChange);
      title = `${plural(n, "nombre está escrito", "nombres están escritos")} distinto en el CSV`;
      detail =
        byChange.groups.length === 1 && !byChange.rest.length
          ? `La fila existe, pero hay que ${byChange.groups[0].label} en su ID_PIEZA para que coincida con la pieza.`
          : "La fila existe, pero su ID_PIEZA no es igual al nombre de la pieza. Se corrige el ID en el CSV.";
      lines =
        byChange.groups.length > 1
          ? byChange.groups.map((group) => {
              const open = openProposals(group.pieces);
              return findingLine(
                group.label,
                group.pieces.length,
                `Hay que ${group.label}`,
                <>
                  {view(group.pieces[0])}
                  {open.length > 0 && (
                    <button
                      type="button"
                      className="qc-button secondary small"
                      disabled={busy}
                      onClick={() => acceptProposals(open)}
                    >
                      Aceptar {open.length}
                    </button>
                  )}
                </>,
              );
            })
          : [];
      if (byChange.groups.length > 1 && byChange.rest.length)
        lines.push(
          findingLine(
            "rest",
            byChange.rest.length,
            "Con otros cambios en el ID",
            view(byChange.rest[0]),
          ),
        );
      actions = [
        proposals.length > 0 && (
          <button
            key="accept"
            type="button"
            className="qc-button primary small"
            disabled={busy}
            title="Las marca para aplicar. Nada se escribe en el CSV hasta que confirmes."
            onClick={() => acceptProposals(proposals)}
          >
            <Check size={14} aria-hidden />
            Aceptar{" "}
            {proposals.length === 1
              ? "la propuesta"
              : `las ${proposals.length}`}
          </button>
        ),
        <span key="solve">{solve("Ver en la tabla", false)}</span>,
      ];
    } else if (kind === "repeated") {
      title = `${plural(n, "pieza tiene", "piezas tienen")} filas repetidas en el CSV`;
      detail =
        "Hay más de una fila con el mismo ID_PIEZA, así que no se sabe cuál es la de cada pieza. Elegí la fila de cada una; a las otras se les quita el ID.";
      lines = pieces.slice(0, 4).map((piece) =>
        findingLine(
          piece,
          repeatedLines(piece).length,
          `filas (líneas ${repeatedLines(piece)
            .join(", ")
            .replace(/, (\d+)$/, " y $1")}) · ${stem(piece)}`,
          view(piece),
        ),
      );
      if (n > 4)
        lines.push(
          <li key="more" className="qc-finding-more">
            y {plural(n - 4, "pieza más", "piezas más")}
          </li>,
        );
      actions = [<span key="solve">{solve("Elegir las filas", true)}</span>];
    } else if (kind === "taken") {
      title = `${plural(n, "pieza apunta", "piezas apuntan")} a una fila que ya es de otra pieza`;
      detail =
        "La IA propuso una fila que ya elegiste para otra pieza. Elegí otra fila o revisá cuál de las dos piezas es la correcta.";
      actions = [<span key="solve">{solve("Resolver", true)}</span>];
    } else if (kind === "norow") {
      title = `${plural(n, "pieza no tiene", "piezas no tienen")} ninguna fila en el CSV`;
      detail =
        "La IA no encontró ninguna fila para estas piezas. Agregalas al CSV en Drive y tocá «Actualizar», elegí una fila a mano o excluilas del análisis.";
      lines = pieces
        .slice(0, 4)
        .map((piece) =>
          findingLine(piece, undefined, stem(piece), view(piece)),
        );
      if (n > 4)
        lines.push(
          <li key="more" className="qc-finding-more">
            y {plural(n - 4, "pieza más", "piezas más")}
          </li>,
        );
      actions = [<span key="solve">{solve("Resolver", true)}</span>];
    } else if (kind === "unreviewed") {
      title = `${plural(n, "pieza no coincide", "piezas no coinciden")} con ningún nombre del CSV`;
      detail =
        running.length > 0
          ? `La IA está buscando su fila (${running.length}).`
          : "Ningún ID_PIEZA es igual a su nombre. La IA puede buscar la fila de cada una, o la elegís a mano.";
      actions = [
        <span key="ai">{ai("Buscar con IA")}</span>,
        <span key="solve">{solve("Elegir a mano", !missing.length)}</span>,
      ];
    } else if (kind === "matrix") {
      const later = pieces.filter(
        (p) => byPiece.get(p)?.status === "csv_missing",
      );
      const byDifference = groupBy(pieces, (piece) => {
        const differences = differencesOf(byPiece.get(piece)!);
        return differences?.length ? differenceText(differences) : undefined;
      });
      title = `${plural(n, "pieza no coincide", "piezas no coinciden")} con la matriz`;
      detail =
        "Su fila del CSV dice algo distinto que el pedido de la matriz. Se cambia el CSV o se aprueba que son lo mismo; la matriz del cliente no se modifica." +
        (later.length
          ? ` ${later.length === n ? "Se deciden" : `${later.length} se deciden`} cuando cada pieza tenga su fila: primero hay que resolver su nombre.`
          : "");
      lines = byDifference.groups.map((group) =>
        findingLine(
          group.label,
          group.pieces.length,
          group.label,
          view(group.pieces[0]),
        ),
      );
      if (byDifference.rest.length)
        lines.push(
          findingLine(
            "rest",
            byDifference.rest.length,
            "Sin un pedido parecido en la matriz",
            view(byDifference.rest[0]),
          ),
        );
      actions = [
        <span key="ai">{ai("Revisar con IA")}</span>,
        <span key="solve">
          {solve(
            later.length === n ? "Ver en la tabla" : "Decidir",
            later.length < n,
          )}
        </span>,
      ];
    } else {
      title = `${plural(n, "pieza coincide", "piezas coinciden")} con más de un pedido de la matriz`;
      detail =
        "Los pedidos no se distinguen por medidas ni por fecha. Completá esos datos en el CSV en Drive y tocá «Actualizar», o excluí la pieza.";
      actions = [<span key="solve">{solve("Ver en la tabla", true)}</span>];
    }
    const progress = [
      marked.length
        ? plural(marked.length, "marcada para aplicar", "marcadas para aplicar")
        : "",
      kind === "rename" && proposals.length
        ? plural(
            proposals.length,
            "propuesta por aceptar",
            "propuestas por aceptar",
          )
        : "",
      running.length && kind !== "unreviewed"
        ? `La IA está revisando ${running.length}`
        : "",
    ].filter(Boolean);
    return (
      <li key={kind} className="qc-finding">
        <span
          className={`qc-finding-count ${kind === "rename" ? "primary" : kind === "norow" ? "danger" : "warn"}`}
        >
          {n}
        </span>
        <div className="qc-finding-body">
          <strong>{title}</strong>
          <p>{detail}</p>
          {progress.length > 0 && (
            <p className="qc-finding-progress">{progress.join(" · ")}</p>
          )}
          {lines.length > 0 && <ul className="qc-finding-patterns">{lines}</ul>}
        </div>
        <div className="qc-finding-actions">{actions}</div>
      </li>
    );
  }

  /** Lists that are not findings. The orphan rows are a finding of their own when there are pieces. */
  function othersLinks(withOrphans = true) {
    const shown = others.filter(
      (item) => withOrphans || item.kind !== "orphans",
    );
    if (!shown.length) return null;
    return (
      <div className="qc-findings-others">
        {shown.map((item) => (
          <button
            key={item.kind}
            type="button"
            className="qc-link-button"
            onClick={() => setScreen(item.kind)}
          >
            {item.label} <b>{item.count}</b>
          </button>
        ))}
      </div>
    );
  }

  /** «Hallazgos»: what was found, by what has to be done, and how to do it. */
  function findingsScreen() {
    if (!ordered.length)
      return (
        <div className="qc-mapping-empty">
          <span className="qc-check-icon ok">
            <Check size={16} aria-hidden />
          </span>
          <strong>Las {ready!.total} piezas están listas</strong>
          <p>
            Cada pieza tiene su fila en el CSV y su pedido en la matriz
            {ready!.excluded
              ? `, o está excluida del análisis (${ready!.excluded})`
              : ""}
            .
          </p>
          {othersLinks()}
        </div>
      );
    const kinds = kindOrder.filter((kind) => piecesOf(kind).length);
    const orphans = ready!.orphanRows.length;
    const withoutRow = ordered.filter(
      (p) => byPiece.get(p)?.status === "csv_missing",
    ).length;
    const missing = ordered.filter(
      (p) => isUnreviewed(p) && !(scheduled.has(p) && !suggestions.has(p)),
    );
    const reviewedAll = missing.length === 0;
    return (
      <div className="qc-findings">
        <header className="qc-findings-head">
          <div>
            <h3>
              {reviewedAll
                ? `La IA revisó las ${plural(ordered.length, "pieza", "piezas")} y encontró ${plural(kinds.length, "problema", "problemas")}`
                : `Encontramos ${plural(kinds.length, "problema", "problemas")} en ${plural(ordered.length, "pieza", "piezas")}`}
            </h3>
            <p>
              Todavía no se cambió nada. Cada pieza tiene que encontrar su fila
              del CSV y, después, esa fila tiene que coincidir con un pedido de
              la matriz. Elegí por dónde empezar.
            </p>
          </div>
          {hasCsv && !reviewing && missing.length > 0 && (
            <button
              type="button"
              className="qc-button secondary small"
              disabled={busy}
              title="La IA propone cómo resolverlas. No cambia nada."
              onClick={() => void askGemini(missing)}
            >
              <Sparkles size={14} aria-hidden />
              Revisar todo con IA ({missing.length})
            </button>
          )}
        </header>
        <ul className="qc-findings-list">
          {kinds.map(finding)}
          {orphans > 0 && (
            <li className="qc-finding info">
              <span className="qc-finding-count">{orphans}</span>
              <div className="qc-finding-body">
                <strong>
                  {plural(
                    orphans,
                    "fila del CSV no es de ninguna pieza",
                    "filas del CSV no son de ninguna pieza",
                  )}
                </strong>
                <p>
                  {withoutRow
                    ? "Suelen ser las filas de las piezas cuyo nombre está escrito distinto: se resuelven al corregirlos. Las que queden pueden ser una pieza que falta en la carpeta o una fila de más."
                    : "Puede faltar una pieza en la carpeta o sobrar una fila en el CSV. Es un aviso: no bloquea el análisis."}
                </p>
              </div>
              <div className="qc-finding-actions">
                <button
                  type="button"
                  className="qc-button ghost small"
                  onClick={() => setScreen("orphans")}
                >
                  Ver las filas
                  <ArrowRight size={14} aria-hidden />
                </button>
              </div>
            </li>
          )}
        </ul>
        <div className="qc-findings-foot">
          <p className="qc-mapping-note">
            ¿Lo corregiste directamente en el CSV de Drive? Tocá «Actualizar» y
            los hallazgos se vuelven a calcular.
          </p>
          {othersLinks(false)}
        </div>
      </div>
    );
  }

  function stateChip(problem: Problem) {
    const piece = problem.piece;
    const state = stateOf(piece);
    const suggestion = suggestions.get(piece);
    if (state === "exclude")
      return (
        <span className="qc-tag">
          <EyeOff size={11} aria-hidden /> Para excluir
        </span>
      );
    if (state === "chosen")
      return (
        <span className="qc-tag ok">
          <CircleCheck size={11} aria-hidden /> Marcada para aplicar
        </span>
      );
    if (state === "approve")
      return <span className="qc-tag primary">Falta aprobar</span>;
    if (scheduled.has(piece) && (!suggestion || suggestion.outdated))
      return (
        <span className="qc-tag ai">
          <LoaderCircle size={11} className="qc-spin" aria-hidden /> IA
          revisando
        </span>
      );
    if (staleChoices.has(piece))
      return <span className="qc-tag warn">Elegir de nuevo</span>;
    if (proposalOf(piece))
      return (
        <span className="qc-tag ai">
          <Sparkles size={11} aria-hidden /> Propuesta de la IA
        </span>
      );
    if (suggestion?.failed)
      return <span className="qc-tag danger">La IA no pudo</span>;
    if (suggestion?.outdated)
      return <span className="qc-tag warn">IA: desactualizada</span>;
    const kind = kindOf(piece);
    if (kind === "repeated" || kind === "taken")
      return <span className="qc-tag warn">Elegir la fila</span>;
    if (kind === "norow")
      return <span className="qc-tag danger">Sin fila</span>;
    return (
      <span className="qc-tag">
        <CircleDashed size={11} aria-hidden /> Pendiente
      </span>
    );
  }

  /** The ID_PIEZA cell: what changes in it, or why the piece is in the table. */
  function idCell(problem: Problem) {
    const piece = problem.piece;
    const state = stateOf(piece);
    const name = (
      <code>
        <Name text={stem(piece)} />
      </code>
    );
    if (problem.status === "csv_missing") {
      const row = shownRow(problem);
      if (row)
        return (
          <td
            className={`qc-cell-id ${state === "chosen" ? "change" : "proposal"}`}
          >
            <CellChange before={row.id} after={stem(piece)} mono />
            <span className="qc-cell-why">
              {state === "chosen"
                ? "Se corrige para que coincida con la pieza."
                : "La IA propone corregirlo para que coincida con la pieza."}
            </span>
          </td>
        );
      const kind = kindOf(piece);
      const suggestion = suggestions.get(piece);
      const [tag, tone, why] =
        kind === "repeated"
          ? [
              "Filas repetidas en el CSV",
              "warn",
              `Las líneas ${repeatedLines(piece).join(", ")} tienen el mismo ID_PIEZA${suggestion?.rejectedKind === "repeated" ? " y los mismos datos" : ""}: elegí cuál es la de esta pieza.`,
            ]
          : kind === "taken"
            ? [
                "Su fila ya es de otra pieza",
                "warn",
                suggestion?.rejected ?? "Elegí otra fila.",
              ]
            : kind === "norow"
              ? [
                  "No hay fila en el CSV",
                  "danger",
                  "La IA no encontró ninguna fila para esta pieza. Agregala en Drive, elegila a mano o excluí la pieza.",
                ]
              : [
                  "Sin coincidencia en el CSV",
                  "",
                  suggestion?.failed
                    ? "La IA no pudo revisarla. Volvé a intentarlo o elegí la fila a mano."
                    : "Ningún ID_PIEZA es igual a su nombre. Buscala con IA o elegí la fila a mano.",
                ];
      return (
        <td className="qc-cell-id">
          {name}
          <span className="qc-cell-why">
            <span className={`qc-tag ${tone}`}>{tag}</span> {why}
          </span>
        </td>
      );
    }
    if (problem.status === "csv_duplicate") {
      const kept = choices[piece]?.csvLine;
      return (
        <td className={`qc-cell-id${kept !== undefined ? " change" : ""}`}>
          {name}
          <span className="qc-cell-why">
            <span className="qc-tag warn">
              Repetido en {problem.csvLines?.length ?? 0} filas
            </span>{" "}
            {kept !== undefined
              ? `Queda solo en la línea ${kept}.`
              : "Elegí cuál es la de esta pieza."}
          </span>
        </td>
      );
    }
    return <td className="qc-cell-id">{name}</td>;
  }

  /** An identity cell: equal, different from the matrix, or changed to the matrix value. */
  function identityCell(problem: Problem, column: string) {
    const order = shownOrder(problem);
    const future = futureDifferences(problem.piece);
    const difference = (order?.differences ?? future)?.find(
      (d) => d.column === column,
    );
    const value = valueOf(valuesOf(problem), column);
    if (!difference)
      return (
        <td key={column}>
          {value || <span className="qc-cell-empty">—</span>}
        </td>
      );
    const choice = choices[problem.piece];
    if (order && choice?.order === order.row && choice.mode === "csv")
      return (
        <td key={column} className="change">
          <CellChange
            before={difference.csvValue}
            after={difference.matrixValue}
          />
        </td>
      );
    return (
      <td key={column} className="differs">
        <span>{difference.csvValue || "(vacío)"}</span>
        <span className="qc-cell-why">
          No coincide: la matriz dice «{difference.matrixValue}»
          {!order && ". Se decide después de aplicar el nombre."}
        </span>
      </td>
    );
  }

  /** The table of the CSV: one row per piece to solve; its decision opens under it. */
  function tableScreen() {
    const counts = kindOrder.map((kind) => ({
      kind,
      count: piecesOf(kind).length,
    }));
    const missing = visible.filter(isUnreviewed);
    const proposals = openProposals(visible);
    const span = 6 + tableColumns.length;
    return (
      <div className="qc-grid-screen">
        <div className="qc-grid-tools">
          <div className="qc-chips" role="group" aria-label="Mostrar">
            <button
              type="button"
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              Todas <b>{ordered.length}</b>
            </button>
            {counts.map(({ kind, count }) =>
              count ? (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={filter === kind}
                  onClick={() => setFilter(kind)}
                >
                  {kindName[kind]} <b>{count}</b>
                </button>
              ) : null,
            )}
          </div>
          <label className="qc-search">
            <Search size={14} aria-hidden />
            <input
              type="search"
              value={query}
              placeholder="Buscar pieza"
              aria-label="Buscar pieza"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <span className="qc-grid-actions">
            {proposals.length > 0 && (
              <button
                type="button"
                className="qc-button secondary small"
                disabled={busy}
                onClick={() => acceptProposals(proposals)}
              >
                <Check size={14} aria-hidden />
                Marcar{" "}
                {proposals.length === 1
                  ? "la propuesta"
                  : `las ${proposals.length} propuestas`}
              </button>
            )}
            {hasCsv && !reviewing && missing.length > 0 && (
              <button
                type="button"
                className="qc-button secondary small"
                disabled={busy}
                onClick={() => void askGemini(missing)}
              >
                <Sparkles size={14} aria-hidden />
                Revisar {missing.length} con IA
              </button>
            )}
          </span>
        </div>
        <p className="qc-grid-legend">
          <span>
            <i className="proposal" aria-hidden /> Propuesta, sin marcar
          </span>
          <span>
            <i className="change" aria-hidden /> Marcada para aplicar
          </span>
          <span>
            <i className="differs" aria-hidden /> No coincide con la matriz
          </span>
          <span>
            Nada se escribe en el CSV hasta que confirmes en «Aplicar al CSV».
          </span>
        </p>
        <div className="qc-grid-wrap">
          <table className="qc-grid">
            <thead>
              <tr>
                <th scope="col" className="qc-grid-check">
                  <span className="qc-sr-only">Marcar para aplicar</span>
                </th>
                <th scope="col">Línea</th>
                <th scope="col">ID_PIEZA</th>
                {tableColumns.map((column) => (
                  <th key={column} scope="col">
                    {columnName[column]}
                  </th>
                ))}
                <th scope="col">Medida</th>
                <th scope="col">Fecha</th>
                <th scope="col">Estado</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((piece) => {
                const problem = byPiece.get(piece)!;
                const state = stateOf(piece);
                const proposal = proposalOf(piece);
                const isOpen = open === piece;
                const values = valuesOf(problem);
                const width = valueOf(values, "ANCHO_PX");
                const height = valueOf(values, "ALTO_PX");
                const date = shortDate(valueOf(values, "SLOT_FECHA"));
                const lines =
                  problem.status === "csv_missing"
                    ? (shownRow(problem)?.csvLine ??
                      (repeatedLines(piece).join(", ") || undefined))
                    : problem.csvLines?.join(", ");
                const toggle = () => setOpen(isOpen ? undefined : piece);
                return (
                  <Fragment key={piece}>
                    <tr
                      ref={(node) => {
                        if (node) tableRows.current.set(piece, node);
                        else tableRows.current.delete(piece);
                      }}
                      className={`qc-grid-row${isOpen ? " open" : ""}`}
                      onClick={toggle}
                    >
                      <td
                        className="qc-grid-check"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          aria-label={`Marcar para aplicar: ${piece}`}
                          title={
                            state === "chosen"
                              ? "Desmarcar"
                              : proposal
                                ? "Marcar la propuesta de la IA para aplicar"
                                : "Primero decidí qué hacer con esta pieza"
                          }
                          checked={state === "chosen"}
                          disabled={
                            busy ||
                            state === "exclude" ||
                            (state !== "chosen" && !proposal)
                          }
                          onChange={(event) =>
                            event.target.checked
                              ? acceptProposals([piece])
                              : choose(piece, undefined)
                          }
                        />
                      </td>
                      <td className="qc-grid-line">
                        {lines ?? <span className="qc-cell-empty">—</span>}
                      </td>
                      {idCell(problem)}
                      {tableColumns.map((column) =>
                        identityCell(problem, column),
                      )}
                      <td className="qc-grid-nowrap">
                        {width && height ? (
                          `${width}×${height}`
                        ) : problem.width && problem.height ? (
                          `${problem.width}×${problem.height}`
                        ) : (
                          <span className="qc-cell-empty">—</span>
                        )}
                      </td>
                      <td>
                        {date || <span className="qc-cell-empty">—</span>}
                      </td>
                      <td className="qc-grid-state">
                        {stateChip(problem)}
                        <button
                          type="button"
                          className="qc-link-button"
                          aria-expanded={isOpen}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggle();
                          }}
                        >
                          {isOpen
                            ? "Cerrar"
                            : state === "pending"
                              ? "Decidir"
                              : "Ver"}
                          {isOpen ? (
                            <ChevronUp size={13} aria-hidden />
                          ) : (
                            <ChevronDown size={13} aria-hidden />
                          )}
                        </button>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="qc-grid-detail">
                        <td colSpan={span}>{pieceDetail(problem)}</td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          {!visible.length && (
            <p className="qc-mapping-note qc-mapping-nomatch">
              {query
                ? `Ninguna pieza coincide con «${query}».`
                : "No hay piezas con este problema."}
            </p>
          )}
        </div>
      </div>
    );
  }

  const steps = [
    { id: "summary" as const, label: "Hallazgos", enabled: true },
    {
      id: "table" as const,
      label: "Revisar en la tabla",
      enabled: ordered.length > 0,
    },
    {
      id: "changes" as const,
      label: "Aplicar al CSV",
      enabled: edits.length > 0,
    },
  ];
  const stepOf =
    screen === "table" || screen === "changes" ? screen : "summary";

  return (
    <section className="qc-mapping" aria-labelledby="qc-mapping-title">
      <header className="qc-mapping-toolbar">
        <div className="qc-mapping-summary">
          <span className={`qc-check-icon ${complete ? "ok" : "choose"}`}>
            {complete ? (
              <Check size={14} aria-hidden />
            ) : (
              <AlertCircle size={14} aria-hidden />
            )}
          </span>
          <div>
            <strong id="qc-mapping-title">
              {ready.linked} de {ready.total} piezas vinculadas
            </strong>
            <p>
              {complete
                ? "Cada pieza tiene su fila en el CSV y su pedido en la matriz."
                : [
                    `${pendingCount} ${pendingCount === 1 ? "pendiente" : "pendientes"}`,
                    edits.length
                      ? `${edits.length} ${edits.length === 1 ? "cambio marcado" : "cambios marcados"}`
                      : "",
                    ready.excluded
                      ? `${ready.excluded} ${ready.excluded === 1 ? "excluida" : "excluidas"}`
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </p>
          </div>
          <div className="qc-progress qc-mapping-progress" aria-hidden>
            <span
              className="validated"
              style={{ width: percent(ready.linked) }}
            />
            <span
              className="partial"
              style={{ width: percent(ready.excluded) }}
            />
          </div>
        </div>
        <div className="qc-mapping-tools">
          {loading && (
            <span className="qc-loading inline" role="status">
              <LoaderCircle size={14} className="qc-spin" aria-hidden />
              Comprobando Drive…
            </span>
          )}
          {reviewing ? (
            <span className="qc-loading inline" role="status">
              <LoaderCircle size={14} className="qc-spin" aria-hidden />
              IA revisando · {reviewing.done} de {reviewing.total}
            </span>
          ) : (
            reviewedCount > 0 && (
              <span className="qc-loading inline" role="status">
                {reviewedCount} de {ready.problems.length} revisadas por IA
                {(review?.failed.length ?? 0) > 0 &&
                  ` · ${review!.failed.length} con error`}
              </span>
            )
          )}
          {reviewing && (
            <button
              type="button"
              className="qc-button secondary small"
              disabled={busy}
              onClick={() =>
                void run("stop", () => stopReview({ runId: reviewing.id }))
              }
            >
              <Square size={13} aria-hidden /> Detener revisión
            </button>
          )}
          <button
            type="button"
            className="qc-button ghost small"
            disabled={locked}
            onClick={() => void refresh()}
            title="Volver a leer el CSV y la matriz después de corregirlos en Drive"
          >
            <RefreshCw
              size={14}
              className={pending === "refresh" ? "qc-spin" : undefined}
              aria-hidden
            />
            Actualizar
          </button>
        </div>
      </header>
      {!complete && (
        <nav className="qc-mapping-steps" aria-label="Pasos del mapeo">
          {steps.map((step, i) => (
            <Fragment key={step.id}>
              {i > 0 && <span className="qc-mapping-steps-line" aria-hidden />}
              <button
                type="button"
                disabled={!step.enabled}
                aria-current={stepOf === step.id ? "step" : undefined}
                onClick={() => setScreen(step.id)}
              >
                <span className="qc-mapping-steps-dot">{i + 1}</span>
                {step.label}
              </button>
            </Fragment>
          ))}
          {reviewing && (
            <span className="qc-mapping-steps-note">
              Podés cerrar esta ventana mientras la IA revisa las piezas.
            </span>
          )}
        </nav>
      )}
      {notice && (
        <div className="qc-callout success" role="status">
          <CircleCheck size={16} aria-hidden />
          <p>{notice}</p>
        </div>
      )}
      {error && (
        <div className="qc-callout danger" role="alert">
          <AlertCircle size={16} aria-hidden />
          <p>{error}</p>
        </div>
      )}

      <div className="qc-mapping-screen">
        {screen !== "summary" && screen !== "table" && (
          <button
            type="button"
            className="qc-link-button qc-mapping-back"
            onClick={() =>
              setScreen(
                screen === "changes" && ordered.length ? "table" : "summary",
              )
            }
          >
            <ArrowLeft size={13} aria-hidden />
            {screen === "changes" && ordered.length
              ? "Volver a la tabla"
              : "Volver a los hallazgos"}
          </button>
        )}
        {screen === "changes"
          ? changesDetail()
          : screen === "orphans" ||
              screen === "equivalences" ||
              screen === "exclusions"
            ? listDetail(screen)
            : screen === "table" && ordered.length
              ? tableScreen()
              : findingsScreen()}
      </div>

      {(chosen.length > 0 || edits.length > 0) && (
        <div className="qc-mapping-bars">
          {chosen.length > 0 && (
            <div className="qc-mapping-bar">
              <EyeOff size={15} aria-hidden />
              <strong>
                {chosen.length}{" "}
                {chosen.length === 1
                  ? "pieza para excluir"
                  : "piezas para excluir"}
              </strong>
              <input
                value={reason}
                maxLength={500}
                disabled={busy}
                aria-label="Motivo de la exclusión"
                placeholder="Motivo (por ejemplo: es el logo, no se revisa)"
                onChange={(event) => setReason(event.target.value)}
              />
              <button
                type="button"
                className="qc-button ghost small"
                disabled={busy}
                onClick={() => setChosen([])}
              >
                Desmarcar
              </button>
              <button
                type="button"
                className="qc-button secondary small"
                disabled={locked || !reason.trim()}
                onClick={() => void excludeChosen()}
              >
                {pending === "exclude" ? (
                  <LoaderCircle size={14} className="qc-spin" aria-hidden />
                ) : (
                  <EyeOff size={14} aria-hidden />
                )}
                Excluir del análisis
              </button>
            </div>
          )}
          {edits.length > 0 && (
            <div className="qc-mapping-bar primary">
              <CircleCheck size={15} aria-hidden />
              <strong>
                {edits.length}{" "}
                {edits.length === 1 ? "cambio marcado" : "cambios marcados"}
              </strong>
              <span className="qc-mapping-bar-text">
                Todavía no se escribieron en «{ready.csv.name}»
              </span>
              <button
                type="button"
                className="qc-button ghost small"
                disabled={locked}
                onClick={() => {
                  dismissChoices();
                  setChecked(undefined);
                  setAuthorized(false);
                  if (screen === "changes") setScreen("table");
                }}
              >
                Descartar
              </button>
              {screen !== "changes" && (
                <button
                  type="button"
                  className="qc-button primary small"
                  disabled={busy}
                  onClick={() => setScreen("changes")}
                >
                  Revisar y aplicar
                  <ArrowRight size={14} aria-hidden />
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
