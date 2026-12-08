import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test, type TestContext } from "node:test";
import JSZip from "jszip";
import { folderMime, type DriveFile } from "../convex/qaVisual/driveClient";
import {
  inspectDriveFolder,
  listDriveCampaign,
} from "../convex/qaVisual/driveSource.node";
import { authorizeMedia } from "../convex/qaVisual/drive";

const cells = {
  A1: "CAMPAÑA",
  A6: "Semana",
  B6: "NOTORIEDAD",
  C6: "OFFLINE",
  D6: "META",
  E6: "Post Estático",
  G6: "PNG",
  I6: "1080",
  J6: "1080",
  K6: "1. DOMICILIO HOY FESTIN DE LOCURA\n2. EXPRESS 21 de octubre COMBO FAMILIAR",
  L6: "1. $8,99\n2. $12,50",
  A7: "Semana",
  B7: "NOTORIEDAD",
  C7: "OFFLINE",
  D7: "META",
  E7: "Stories Estáticas",
  G7: "PNG",
  I7: "1080",
  J7: "1920",
  K7: "1. DOMICILIO HOY FESTIN DE LOCURA",
  L7: "1. $8,99",
  A8: "Semana",
  B8: "CONVERSION",
  C8: "OFFLINE",
  D8: "META",
  E8: "Post Estático",
  G8: "PNG",
  I8: "1080",
  J8: "1080",
  K8: "1. AUTORAPIDO HOY ALITAS",
  L8: "1. $4,50",
};
const images = [
  {
    name: "post_domicilio_festin_de_locura_hoy.png",
    width: 1080,
    height: 1080,
  },
  { name: "story_domicilio_festin_de_locura.png", width: 1080, height: 1920 },
  { name: "combo_familiar_express_octubre_21.png" },
  { name: "expectativa.png" },
];

const privateKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
}).privateKey.export({ type: "pkcs8", format: "pem" });
const folder = (id: string, name: string, parents?: string[]): DriveFile => ({
  id,
  name,
  mimeType: folderMime,
  parents,
  capabilities: { canListChildren: true, canAddChildren: true },
});
const url = "https://drive.google.com/drive/folders/root";

async function workbook() {
  const zip = new JSZip();
  zip.file(
    "xl/workbook.xml",
    '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="PRODUCCION" r:id="r1"/></sheets></workbook>',
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<worksheet><sheetData>${Object.entries(cells)
      .map(
        ([r, value]) =>
          `<c r="${r}" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`,
      )
      .join("")}</sheetData></worksheet>`,
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

/** A campaign whose folders do not use the usual names. */
async function drive(t: TestContext) {
  const previous = process.env.QA_VISUAL_GOOGLE_SERVICE_ACCOUNT_JSON;
  process.env.QA_VISUAL_GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
    client_email: "qa@example.test",
    private_key: privateKey,
  });
  t.after(() => {
    if (previous === undefined)
      delete process.env.QA_VISUAL_GOOGLE_SERVICE_ACCOUNT_JSON;
    else process.env.QA_VISUAL_GOOGLE_SERVICE_ACCOUNT_JSON = previous;
  });
  const excelBytes = await workbook();
  const excel: DriveFile = {
    id: "excel",
    name: "MATRIZ.xlsx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    version: "1",
    size: String(excelBytes.length),
  };
  const listings: Record<string, DriveFile[]> = {
    root: [
      folder("client", "Material cliente"),
      folder("production", "Producción"),
      folder("visuals", "Visuales"),
    ],
    client: [excel],
    production: [folder("csv-folder", "CSV", ["production"])],
    "csv-folder": [],
    visuals: images.map((image, i) => ({
      id: `image-${i}`,
      name: image.name,
      mimeType: "image/png",
      version: "1",
      md5Checksum: `hash-${i}`,
      size: "10",
      parents: ["visuals"],
      ...(image.width
        ? { imageMediaMetadata: { width: image.width, height: image.height } }
        : {}),
    })),
  };
  const metadata: Record<string, DriveFile> = {
    root: folder("root", "Campaña sin nombres"),
    "csv-folder": folder("csv-folder", "CSV", ["production"]),
    foreign: folder("foreign", "Otra campaña", ["elsewhere"]),
  };
  const uploads: { url: URL; body: string }[] = [];
  let uploadResponse: () => Response = () => Response.json({ id: "new-csv" });
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL, init?: RequestInit) => {
      const request = new URL(String(input));
      if (request.hostname === "oauth2.googleapis.com")
        return Response.json({ access_token: "test-only", expires_in: 3600 });
      if (init?.method === "POST") {
        assert.equal(request.pathname, "/upload/drive/v3/files");
        uploads.push({
          url: request,
          body: Buffer.from(init.body as Uint8Array).toString("utf8"),
        });
        return uploadResponse();
      }
      const id = decodeURIComponent(request.pathname.split("/").at(-1)!);
      if (request.searchParams.get("alt") === "media") {
        assert.equal(id, "excel");
        return new Response(Uint8Array.from(excelBytes));
      }
      if (metadata[id]) return Response.json(metadata[id]);
      const parent = request.searchParams.get("q")?.match(/^'([^']+)'/)?.[1];
      if (!parent) return Response.json({ error: {} }, { status: 404 });
      assert.ok(parent in listings, `unexpected listing ${parent}`);
      return Response.json({ files: listings[parent] });
    },
  );
  return {
    listings,
    uploads,
    respond: (fn: () => Response) => (uploadResponse = fn),
  };
}

test("VISUALES is detected as the pieces folder and other sources can be any folder of the campaign", async (t) => {
  await drive(t);
  const detected = await inspectDriveFolder(url);
  assert.ok("folder" in detected);
  assert.equal(detected.ok, false);
  const status = (key: string) =>
    detected.checks.find((check) => check.key === key)?.status;
  assert.equal(status("DESPLIEGUE"), "ok");
  assert.equal(status("RECURSOS"), "choose");
  assert.equal(status("EDITABLES"), "choose");
  assert.deepEqual(
    detected.folders.map((f) => f.name),
    [
      "Campaña sin nombres (carpeta compartida)",
      "Material cliente",
      "Producción",
      "Producción / CSV",
      "Visuales",
    ],
  );

  const chosen = await inspectDriveFolder(url, {
    resourcesFolderId: "client",
    editablesFolderId: "csv-folder",
  });
  assert.ok("folder" in chosen);
  assert.deepEqual(chosen.selection, {
    resourcesFolderId: "client",
    editablesFolderId: "csv-folder",
    excelFileId: "excel",
  });
  assert.equal(
    chosen.checks.find((c) => c.key === "EDITABLES")?.status,
    "missing",
  );

  // Google Sheets named *.xlsx are rejected as unsupported spreadsheets, not listed as .xlsx.
  const d = await drive(t);
  d.listings.client = [
    {
      id: "sheet-as-xlsx",
      name: "MATRIZ.xlsx",
      mimeType: "application/vnd.google-apps.spreadsheet",
      version: "1",
    },
  ];
  const sheetCheck = await inspectDriveFolder(url, {
    resourcesFolderId: "client",
    editablesFolderId: "csv-folder",
  });
  assert.ok("folder" in sheetCheck);
  assert.equal(sheetCheck.matrices.length, 0);
  assert.match(
    sheetCheck.checks.find((c) => c.key === "RECURSOS")?.detail ?? "",
    /convertí la matriz a \.xlsx/i,
  );

  // Mobile, Workspace domain and /open?id= Drive URLs are accepted.
  for (const variant of [
    "https://drive.google.com/drive/mobile/folders/root",
    "https://drive.google.com/a/example.com/drive/folders/root",
    "https://drive.google.com/open?id=root",
  ]) {
    const res = await inspectDriveFolder(variant);
    assert.ok("folder" in res && res.folder.id === "root", variant);
  }

  // Folders outside the shared folder are never read, even if the account can see them.
  const outside = await inspectDriveFolder(url, {
    resourcesFolderId: "foreign",
  });
  assert.ok("folder" in outside);
  assert.match(
    outside.checks.find((c) => c.key === "RECURSOS")!.title,
    /ya no está disponible/,
  );
});

test("a sync without the chosen folders asks for sources; with them it reads every source", async (t) => {
  const d = await drive(t);
  const missing = await listDriveCampaign("root");
  assert.equal(missing.needsSources, true);
  assert.ok(
    missing.inventory.notices.some((n) => /RECURSOS.*Elegir fuentes/.test(n)),
  );
  await assert.rejects(listDriveCampaign("root", {}, true), /RECURSOS/);

  d.listings["csv-folder"].push({
    id: "csv",
    name: "PEDIDO.csv",
    mimeType: "text/csv",
    version: "1",
  });
  const listed = await listDriveCampaign("root", {
    resourcesFolderId: "client",
    editablesFolderId: "csv-folder",
  });
  assert.deepEqual(listed.inventory.notices, []);
  assert.equal(listed.needsSources, false);
  assert.equal(listed.matrix?.id, "excel");
  assert.equal(listed.csv?.id, "csv");
  assert.equal(listed.deployment?.folderId, "visuals");
  assert.equal(listed.inventory.pieces.length, 4);
});

test("original images are served from the chosen pieces folder", async (t) => {
  await drive(t);
  const handler = (
    authorizeMedia as unknown as {
      _handler(ctx: unknown, args: Record<string, string>): Promise<unknown>;
    }
  )._handler;
  const image = {
    id: "image-0",
    name: "pieza.png",
    mimeType: "image/png",
    version: "1",
    size: "10",
    parents: ["custom"],
  };
  const metadata = new Map<string, DriveFile>([
    ["image-0", image],
    ["custom", folder("custom", "Finales", ["root"])],
  ]);
  const fetch = globalThis.fetch;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL, init?: RequestInit) => {
      const id = new URL(String(input)).pathname.split("/").at(-1)!;
      return metadata.has(id)
        ? Response.json(metadata.get(id))
        : fetch(input, init);
    },
  );
  const args = { driveFolderId: "root", id: "image-0", version: "1" };
  assert.equal(
    await handler({}, args),
    null,
    "a folder that is not DESPLIEGUE needs to be chosen",
  );
  assert.ok(await handler({}, { ...args, deploymentFolderId: "custom" }));
});
