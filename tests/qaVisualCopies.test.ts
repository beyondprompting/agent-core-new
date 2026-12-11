import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyCopyColumnToCsv,
  evaluateCopyDeterministic,
  extractMatrixCopyColumns,
  formatCopyForCsv,
  matchPieceToCopyBlock,
  parseCopyRulesFromMatrix,
  type CopyBlock,
  type CopyItem,
} from "../convex/qaVisual/model/copies";
import { productionByPiece } from "../convex/qaVisual/model/productionCsv";

describe("qaVisual/model/copies", () => {
  it("parses character limits and style rules from Excel COPY + COMENTARIOS while ignoring non-copy graphic/video specs", () => {
    const rules = parseCopyRulesFromMatrix(
      [
        "15 Títulos maximo 30 caracteres",
        "5 Títulos largos maximo 90 caracteres",
        "5 Descripciones maximo 90 caracteres",
        "Duración: De 15 o 30 segundos.",
        "Tamaño del archivo: Hasta 300MB",
        "Los textos no deben tener signos de exclamación ni de interrogación.",
      ].join("\n"),
      [
        "Las imágenes deben ser sin Fondo y sin precio",
        "Enviar links de YouTube.",
        "*Hacer uso de todos los caracteres solicitados, los textos no deben contener palabras completamente en mayúsculas ni emojis",
        "CTA: Descarga KFC APP",
      ].join("\n"),
    );

    assert.equal(rules.limits.title, 30);
    assert.equal(rules.limits.long_title, 90);
    assert.equal(rules.limits.description, 90);
    assert.equal(rules.noExclamation, true);
    assert.equal(rules.noQuestion, true);
    assert.equal(rules.noAllCaps, true);
    assert.equal(rules.noEmojis, true);
    assert.doesNotMatch(rules.copyRuleLines.join("\n"), /300MB|Duración/i);
    assert.doesNotMatch(rules.commentRuleLines.join("\n"), /sin Fondo|YouTube/i);
    assert.ok(rules.commentRuleLines.join("\n").includes("Descarga KFC APP"));
  });

  it("handles real 45% OFF typo 'Titutlo: 25 Caracteres'", () => {
    const rules = parseCopyRulesFromMatrix(
      "Máximo 40 Caracteres incluido espacios\nTitutlo: 25 Caracteres incluidos espacios",
    );
    assert.equal(rules.limits.body, 40);
    assert.equal(rules.limits.title, 25);
  });

  it("detects exact character limit overages and forbidden punctuation/caps/emojis deterministically", () => {
    const rules = parseCopyRulesFromMatrix(
      "Máximo 150 caracteres\nTitulo Máximo 40 caracteres\nLos textos no deben tener signos de exclamación ni de interrogación.",
      "Los textos no deben contener palabras completamente en mayúsculas ni emojis",
    );

    const items: CopyItem[] = [
      {
        id: "t1",
        kind: "Título",
        version: "Versión 1",
        text: "El mejor pollo del mundo, la mejor promo.", // 41 chars (> 40)
      },
      {
        id: "c1",
        kind: "Copy",
        version: "Versión 1",
        text: "¡Pide en KFC APP ahora INCREIBLE! 🍗",
      },
    ];

    const findings = evaluateCopyDeterministic(items, rules);
    assert.ok(findings.some((f) => f.kind === "char_limit" && f.itemId === "t1"));
    assert.ok(findings.some((f) => f.id === "no_exclamation:c1"));
    assert.ok(findings.some((f) => f.id === "no_emojis:c1"));
    assert.ok(findings.some((f) => f.id === "no_all_caps:c1"));

    const cleanItems: CopyItem[] = [
      { id: "ok", kind: "Copy", text: "Pide en KFC APP tu combo hoy." },
    ];
    assert.equal(evaluateCopyDeterministic(cleanItems, rules).length, 0);
  });

  it("formats multiline copies and appends/updates the COPY column in CSV preserving BOM, separator and round-trip", () => {
    const originalCsv =
      "\uFEFFID_PIEZA;TXT_PRODUCTO;TXT_PRECIO\r\n" +
      "PIEZA_A;Combo Doom;$16,50\r\n" +
      "PIEZA_B;Festin Doom;$24,99\r\n";

    const formattedA = formatCopyForCsv([
      { id: "1", kind: "Título", version: "Versión 1", text: "Combo Doom" },
      { id: "2", kind: "Copy", version: "Versión 1", text: "Pide en KFC APP a $16,50." },
    ]);
    assert.ok(formattedA.includes("\n"));

    const map = new Map<string, string>([["pieza_a", formattedA]]);
    const first = applyCopyColumnToCsv(originalCsv, map);

    assert.equal(first.changed, true);
    assert.equal(first.columnName, "COPY");
    assert.equal(first.updatedRows, 1);
    assert.equal(first.updatedCsv.startsWith("\uFEFF"), true);
    assert.equal(
      first.updatedCsv.slice(1).split("\r\n")[0],
      "ID_PIEZA;TXT_PRODUCTO;TXT_PRECIO;COPY",
    );

    const parsed = productionByPiece(first.updatedCsv);
    assert.equal(parsed.pieza_a.copy, formattedA);
    assert.equal(parsed.pieza_b.copy, undefined);

    const second = applyCopyColumnToCsv(first.updatedCsv, map);
    assert.equal(second.changed, false);
    assert.equal(second.updatedCsv, first.updatedCsv);

    const withCopiesHeader = "ID_PIEZA,COPIES\nPIEZA_A,viejo\n";
    const third = applyCopyColumnToCsv(withCopiesHeader, map);
    assert.equal(third.columnName, "COPIES");
    assert.equal(third.updatedCsv.split("\n")[0], "ID_PIEZA,COPIES");
    assert.equal(productionByPiece(third.updatedCsv).pieza_a.copy, formattedA);
  });

  it("matches pieces to CopyBlocks and breaks ties using date/moment (HOY vs Expectativa)", () => {
    const blocks: CopyBlock[] = [
      {
        blockKey: "b0",
        order: 0,
        heading: "META · OFFLINE BRAND · Post Estático · Combo 45% OFF",
        platform: "META",
        channel: "OFFLINE BRAND",
        format: "Post Estático",
        product: "Combo 45% OFF",
        moment: "Este miércoles 25",
        items: [{ id: "b0_i0", kind: "Copy", text: "Este miércoles 25 llega 45% OFF" }],
      },
      {
        blockKey: "b1",
        order: 1,
        heading: "META · OFFLINE BRAND · Post Estático · Combo 45% OFF",
        platform: "META",
        channel: "OFFLINE BRAND",
        format: "Post Estático",
        product: "Combo 45% OFF",
        moment: "HOY",
        items: [{ id: "b1_i0", kind: "Copy", text: "Hoy 45% OFF en KFC" }],
      },
    ];

    const m1 = matchPieceToCopyBlock(
      {
        pieceName: "MATRIZ_45_OFF_META_POST_COMBO_25.png",
        platform: "META",
        channel: "OFFLINE BRAND",
        format: "Post Estático",
        product: "Combo 45% OFF",
        dateAsset: "NOVIEMBRE_25.ai",
      },
      blocks,
    );
    assert.equal(m1?.block.blockKey, "b0");

    const m2 = matchPieceToCopyBlock(
      {
        pieceName: "MATRIZ_45_OFF_META_POST_COMBO_HOY.png",
        platform: "META",
        channel: "OFFLINE BRAND",
        format: "Post Estático",
        product: "Combo 45% OFF",
        dateAsset: "HOY.ai",
      },
      blocks,
    );
    assert.equal(m2?.block.blockKey, "b1");
  });

  it("extracts COPY/COPIES and COMENTARIOS columns dynamically from PRODUCCION sheet", () => {
    const res = extractMatrixCopyColumns([
      { sheet: "PRODUCCION", cell: "A5", text: "CAMPAÑA" },
      { sheet: "PRODUCCION", cell: "P5", text: "COPY" },
      { sheet: "PRODUCCION", cell: "Q5", text: "COMENTARIOS" },
      { sheet: "PRODUCCION", cell: "A6", text: "AVENGERS" },
      { sheet: "PRODUCCION", cell: "P6", text: "Máximo 150 caracteres" },
      { sheet: "PRODUCCION", cell: "Q6", text: "CTA: Descarga KFC APP" },
    ]);
    assert.equal(res.copyColumn, "P");
    assert.equal(res.commentColumn, "Q");
    assert.deepEqual(res.byRow.get("6"), {
      copyRule: "Máximo 150 caracteres",
      commentRule: "CTA: Descarga KFC APP",
    });
  });
});
