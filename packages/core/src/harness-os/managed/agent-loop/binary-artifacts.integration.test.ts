/**
 * RT-BINARY-ARTIFACTS, integration: a managed agent-goal drive whose agent writes a script and RUNS it,
 * and the chart and the spreadsheet the script writes come back as run artifacts — with the media type
 * their bytes prove, the sha256 of the bytes on disk, and an independent receipt that really re-hashed
 * them. Real provider, real tools, real store, real processes; the model is scripted with the calls a
 * chat agent makes (the live test drives the same fixture with a real model).
 */

import { createHash } from "node:crypto";
import { readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createArtifactFs } from "../../../harness-os-artifact-fs.js";
import type { ModelProvider, ModelResponse } from "../../../index.js";
import { extractXlsxSpreadsheet } from "../../../spreadsheet-extractor.js";
import type { TaskStepResult } from "../types.js";
import { cleanupRealDrives, realLocalDrive, scratchDir } from "./real-drive.fixture.js";
import { pngBytes } from "./workspace-artifacts/files.fixture.js";
import { WORKSPACE_ARTIFACT_STEP, WORKSPACE_HARVEST_SOURCE } from "./workspace-artifacts/steps.js";
import { XLSX } from "./workspace-artifacts/zip-package.js";

/** Real processes run here (the script, and a verifier per artifact); a loaded host needs more than 5 s. */
const REAL_PROCESS_TIMEOUT_MS = 60_000;

afterEach(cleanupRealDrives);

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

/** Node built-ins only: a real PNG bar chart and a real XLSX workbook (stored ZIP with CRC-32s). */
const MAKE_SCRIPT = String.raw`
import { writeFileSync, mkdirSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
const data =[["North", 120], ["South", 95], ["East", 140], ["West", 80]];
function chunk(type, body) {
  const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type), body]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(typed) >>> 0);
  return Buffer.concat([len, typed, crc]);
}
const W = 160, H = 100;
const raw = Buffer.alloc((W * 3 + 1) * H, 255);
for (let y = 0; y < H; y++) {
  raw[y * (W * 3 + 1)] = 0;
  for (let i = 0; i < data.length; i++) {
    const top = H - Math.round(data[i][1] * 0.6);
    for (let x = 10 + i * 38; x < 38 + i * 38; x++) if (y >= top) raw.set([30, 90 + i * 40, 200], y * (W * 3 + 1) + 1 + x * 3);
  }
}
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
writeFileSync("chart.png", Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
const rows = data.map(([r, v], i) => '<row r="' + (i + 2) + '"><c r="A' + (i + 2) + '" t="inlineStr"><is><t>' + r + '</t></is></c><c r="B' + (i + 2) + '"><v>' + v + '</v></c></row>').join("");
const parts = {
  "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
  "_rels/.rels": '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  "xl/workbook.xml": '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>',
  "xl/_rels/workbook.xml.rels": '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  "xl/worksheets/sheet1.xml": '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Region</t></is></c><c r="B1" t="inlineStr"><is><t>Revenue</t></is></c></row>' + rows + '</sheetData></worksheet>'
};
const locals = [], centrals = []; let offset = 0;
for (const [name, text] of Object.entries(parts)) {
  const n = Buffer.from(name), d = Buffer.from(text), c = crc32(d) >>> 0;
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(c, 14); lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22); lh.writeUInt16LE(n.length, 26);
  const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(c, 16); ch.writeUInt32LE(d.length, 20); ch.writeUInt32LE(d.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
  locals.push(lh, n, d); centrals.push(ch, n); offset += 30 + n.length + d.length;
}
const dir = Buffer.concat(centrals), end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(parts).length, 8); end.writeUInt16LE(Object.keys(parts).length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
mkdirSync("out", { recursive: true });
writeFileSync("out/report.xlsx", Buffer.concat([...locals, dir, end]));
console.log("wrote chart.png and out/report.xlsx");
`;

function scripted(turns: readonly ModelResponse[]): ModelProvider {
  let index = 0;
  return {
    id: "binary-artifacts-scripted",
    supports: ["text"],
    async generate() {
      const turn = turns[Math.min(index, turns.length - 1)]!;
      index += 1;
      return turn;
    }
  };
}

const call = (id: string, name: string, args: Record<string, unknown>): ModelResponse => ({
  content: "",
  toolCalls: [{ id, name, arguments: args as never }],
  usage
});

function chartAndSpreadsheetTurns(logo: Uint8Array): ModelResponse[] {
  return [
    { ...call("c1", "file_write", { path: "make.mjs", content: MAKE_SCRIPT }), content: "I'll write a script that draws the chart and builds the workbook." },
    call("c2", "terminal_exec", { command: process.execPath, args: ["make.mjs"] }),
    call("c3", "file_move", { from: "chart.png", to: "final/chart.png", copy: true }),
    call("c4", "file_write", { path: "logo.png", content: Buffer.from(logo).toString("base64"), encoding: "base64" }),
    { content: "Your chart is chart.png and the spreadsheet is out/report.xlsx.", usage }
  ];
}

const refOf = (step: TaskStepResult) => step.artifactRefs[0]!;

describe("RT-BINARY-ARTIFACTS: an agent's script makes chart.png and report.xlsx, and both become artifacts", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("records them with byte-sniffed types, exact hashes and passed receipts, with no duplicates", async () => {
    const drive = await realLocalDrive({ tenant: "a", goal: "Chart the regional revenue and give me a spreadsheet." });
    const logo = pngBytes(5, 5);
    const outcome = await drive.run(scripted(chartAndSpreadsheetTurns(logo)));
    expect(outcome.kind).toBe("completed");

    const root = drive.workspace.rootDir;
    const onDisk = {
      chart: await readFile(path.join(root, "chart.png")),
      report: await readFile(path.join(root, "out/report.xlsx")),
      copy: await readFile(path.join(root, "final/chart.png")),
      logo: await readFile(path.join(root, "logo.png"))
    };
    expect(onDisk.logo.equals(Buffer.from(logo))).toBe(true);

    const steps = drive.committed;
    expect(steps.map((step) => step.index)).toEqual(steps.map((_, index) => index));
    const byCommand = steps.map((step) => [step.command[0], step.artifactRefs.map((ref) => ref.metadata?.["relativePath"])]);
    expect(byCommand).toEqual([
      ["file_write", ["make.mjs"]],
      ["terminal_exec", []],
      [WORKSPACE_ARTIFACT_STEP, ["chart.png"]],
      [WORKSPACE_ARTIFACT_STEP, ["out/report.xlsx"]],
      ["file_move", ["final/chart.png"]],
      ["file_write", ["logo.png"]]
    ]);
    const chart = steps[2]!;
    const report = steps[3]!;
    expect(refOf(chart)).toMatchObject({ contentType: "image/png", sha256: sha(onDisk.chart), sizeBytes: onDisk.chart.byteLength });
    expect(refOf(chart).metadata).toMatchObject({ source: WORKSPACE_HARVEST_SOURCE, workspaceId: drive.workspace.id });
    expect(refOf(report)).toMatchObject({ contentType: XLSX, sha256: sha(onDisk.report), sizeBytes: onDisk.report.byteLength });
    expect(refOf(steps[4]!)).toMatchObject({ contentType: "image/png", sha256: sha(onDisk.copy) });
    expect(refOf(steps[5]!)).toMatchObject({ contentType: "image/png", sha256: sha(onDisk.logo) });
    expect(refOf(steps[0]!).contentType).toBe("text/javascript");
    for (const step of [steps[0]!, chart, report, steps[4]!, steps[5]!]) {
      expect(step.status).toBe("passed");
      expect(step.receiptStatus).toBe("passed");
    }
    // The stored bytes are the file's bytes, and the workbook opens in the repository's own reader.
    expect(Buffer.from(await drive.store.get(refOf(chart))).equals(onDisk.chart)).toBe(true);
    const stored = await drive.store.get(refOf(report));
    expect(JSON.stringify(extractXlsxSpreadsheet(stored))).toContain("East");
    // Each receipt re-hashed the real file (the fixture runs the argv) for the same digest the ref holds.
    expect(drive.verifications.map((input) => input.artifact?.relativePath)).toEqual(["make.mjs", "chart.png", "out/report.xlsx", "final/chart.png", "logo.png"]);
    // The baseline lives with the host state, never in the workspace.
    expect((await readdir(root)).sort()).toEqual(["chart.png", "final", "logo.png", "make.mjs", "out"]);
    expect(await readdir(path.join(drive.hostStateDir, ".omega"))).toContain("agent-loop.workspace-artifacts.v1.json");
  });

  it("keeps two tenants' runs apart: own workspace, own artifacts, and a planted cross-tenant link refused", async () => {
    const store = createArtifactFs({ root: await scratchDir("omega-drive-shared-store-") });
    const driveA = await realLocalDrive({ tenant: "a", goal: "Chart it.", store });
    const driveB = await realLocalDrive({ tenant: "b", goal: "Chart it.", store });
    const secretB = Buffer.from("TENANT-B confidential pipeline, do not share");
    await writeFile(path.join(driveB.workspace.rootDir, "pipeline.csv"), secretB);

    const [outcomeA, outcomeB] = await Promise.all([
      driveA.run(scripted([
        call("a1", "file_write", { path: "make.mjs", content: MAKE_SCRIPT }),
        call("a2", "terminal_exec", { command: process.execPath, args: ["make.mjs"] }),
        call("a3", "terminal_exec", { command: "ln", args: ["-s", path.join(driveB.workspace.rootDir, "pipeline.csv"), "stolen.csv"] }),
        { content: "done", usage }
      ])),
      driveB.run(scripted([
        call("b1", "file_write", { path: "notes.md", content: "# Tenant B notes\n" }),
        { content: "done", usage }
      ]))
    ]);
    expect(outcomeA.kind).toBe("completed");
    expect(outcomeB.kind).toBe("completed");

    const artifactsOf = (steps: readonly TaskStepResult[]) => steps.flatMap((step) => step.artifactRefs.map((ref) => [ref.metadata?.["relativePath"], ref.metadata?.["workspaceId"]]));
    expect(artifactsOf(driveA.committed)).toEqual([
      ["make.mjs", driveA.workspace.id],
      ["chart.png", driveA.workspace.id],
      ["out/report.xlsx", driveA.workspace.id]
    ]);
    expect(artifactsOf(driveB.committed)).toEqual([["notes.md", driveB.workspace.id]]);
    const refusal = driveA.committed.find((step) => step.command[0] === WORKSPACE_ARTIFACT_STEP && step.artifactRefs.length === 0);
    expect(refusal?.resultMeta).toMatchObject({ refused: [{ path: "stolen.csv", reason: "symlink" }] });
    expect(refusal?.status).toBe("failed");
    // Tenant B's bytes were never read into the shared store by tenant A's run.
    expect((await store.list()).map((entry) => entry.sha256)).not.toContain(sha(secretB));
  });

  it("refuses a file over the per-file cap by name, and records nothing when the harvest is off", async () => {
    const capped = await realLocalDrive({ tenant: "cap", goal: "Make files." });
    const outcome = await capped.run(scripted([
      call("k1", "file_write", { path: "make.mjs", content: MAKE_SCRIPT }),
      call("k2", "terminal_exec", { command: process.execPath, args: ["make.mjs"] }),
      { content: "done", usage }
    ]), { workspaceArtifacts: { maxFileBytes: 256 } });
    expect(outcome.kind).toBe("completed");
    // The chart (364 bytes) and the workbook (2.5 KiB) are over the 256-byte cap. make.mjs (4 KiB) is over
    // it too, but file_write already recorded those exact bytes, so it is not a refusal.
    const harvested = capped.committed.filter((step) => step.command[0] === WORKSPACE_ARTIFACT_STEP);
    expect(harvested.map((step) => [step.artifactRefs.length, step.resultMeta?.["refused"]])).toEqual([
      [0, [{ path: "chart.png", reason: "too_large" }, { path: "out/report.xlsx", reason: "too_large" }]]
    ]);
    expect(harvested[0]!.failureReason).toContain("chart.png (larger than the 256 bytes per-file cap)");
    expect(capped.committed[0]!.artifactRefs.map((ref) => ref.metadata?.["relativePath"])).toEqual(["make.mjs"]);

    const off = await realLocalDrive({ tenant: "off", goal: "Make files." });
    await off.run(scripted([
      call("o1", "file_write", { path: "make.mjs", content: MAKE_SCRIPT }),
      call("o2", "terminal_exec", { command: process.execPath, args: ["make.mjs"] }),
      { content: "done", usage }
    ]), { workspaceArtifacts: false });
    expect(off.committed.map((step) => step.command[0])).toEqual(["file_write", "terminal_exec"]);
  });

  it("a resumed drive records files a prior drive's interrupted turn created", async () => {
    const drive = await realLocalDrive({ tenant: "resume", goal: "Make files." });
    await drive.run(scripted([call("r1", "file_write", { path: "a.md", content: "# a\n" }), { content: "first drive done", usage }]));
    // A process from the first drive (or a crash between a tool and the harvest) left a file behind.
    await symlink("a.md", path.join(drive.workspace.rootDir, "alias.md"));
    await writeFile(path.join(drive.workspace.rootDir, "late.png"), pngBytes());
    const before = drive.committed.length;
    await drive.run(scripted([call("r2", "file_list", {}), { content: "second drive done", usage }]));
    const second = drive.committed.slice(before);
    expect(second.map((step) => [step.command[0], step.artifactRefs.map((ref) => ref.metadata?.["relativePath"])])).toEqual([
      ["file_list", []],
      [WORKSPACE_ARTIFACT_STEP, ["late.png"]],
      [WORKSPACE_ARTIFACT_STEP, []]
    ]);
    expect(second[2]!.resultMeta).toMatchObject({ refused: [{ path: "alias.md", reason: "symlink" }] });
  });
});
