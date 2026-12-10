/**
 * LIVE, RT-BINARY-ARTIFACTS: a REAL model drives a managed agent goal. Its agent writes a script, runs it
 * with `terminal_exec`, and the script writes `chart.png` and `report.xlsx`. Both must come back as run
 * artifacts with the media type their bytes prove, the sha256 of the bytes on disk, and a passed
 * independent receipt. Everything but the model is the integration fixture's real parts (provider,
 * tools, store, a verifier that runs the receipt's argv).
 *
 * What is asserted is Omega's side, never the model's wording: the files exist, they ARE a PNG and an
 * OOXML workbook (the repository's own reader opens the workbook), each is recorded once, and its ref
 * and receipt match the bytes on disk. A model that could not write a valid file fails the run honestly.
 *
 *   OMEGA_LIVE_MODEL=openrouter:google/gemini-3.5-flash OPENROUTER_API_KEY=... \
 *   OMEGA_RT_BINARY_EVIDENCE=<dir> pnpm --filter @omega/core exec vitest run \
 *     src/harness-os/managed/agent-loop/binary-artifacts.live.test.ts
 *
 * OMEGA_RT_BINARY_PYTHON=<python with matplotlib and openpyxl> lets the agent use those libraries, as in a
 * provisioned sandbox; without it the agent writes both formats with Node.js built-ins.
 *
 * Proven route: Python. On 2026-10-20, openrouter:nvidia/nemotron-3-ultra-550b-a55b:free passed with it
 * (both files harvested as image/png and the XLSX type, hashes and receipts matching). The Node route
 * depends on the model hand-writing a valid ZIP: the same model failed it twice (an incomplete OOXML
 * package, then a corrupt central directory), which the harvest reported honestly (`application/zip`) and
 * the workbook check refused. Use the Node route only to measure a model, not to prove the runtime.
 *
 * Skipped unless OMEGA_LIVE_MODEL names a model. At most MAX_CALLS model calls.
 */

import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { extractXlsxSpreadsheet } from "../../../spreadsheet-extractor.js";
import { withCallBudget } from "../../../testing/call-budget.js";
import { createLiveModel, liveModelName, liveModelSpec } from "../../../testing/live-model.js";
import type { ModelProvider, ModelRequest } from "../../../types.js";
import type { TaskStepResult } from "../types.js";
import { cleanupRealDrives, realLocalDrive } from "./real-drive.fixture.js";
import { WORKSPACE_ARTIFACT_STEP, WORKSPACE_HARVEST_SOURCE } from "./workspace-artifacts/steps.js";
import { XLSX } from "./workspace-artifacts/zip-package.js";

const spec = liveModelSpec();
const MAX_CALLS = 14;
const OUTPUT_CAP = 8192;
const TIMEOUT = 600_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

afterAll(cleanupRealDrives);

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const ASK = [
  "Quarterly revenue by region: North 120, South 95, East 140, West 80.",
  "Make me a bar chart of it as chart.png and the same table as an Excel workbook report.xlsx, both in the workspace root."
];
const FINISH = "If the script fails, read the error, fix the script and run it again. When both files exist, say which files you made.";

/**
 * With a Python that has matplotlib and openpyxl (OMEGA_RT_BINARY_PYTHON), the agent uses them, as it would
 * in a provisioned sandbox. Without one, it writes both formats with Node.js built-ins, spelled out.
 */
const PYTHON_GOAL = (python: string): string => [
  ...ASK,
  "Do it with a script: write make_report.py with file_write, then run it with terminal_exec",
  `(command ${JSON.stringify(python)}, args ["make_report.py"]).`,
  "Use matplotlib with the Agg backend for the chart and openpyxl for the workbook, with a header row Region, Revenue",
  "and one row per region.",
  FINISH
].join(" ");

const NODE_GOAL = [
  ...ASK,
  "Do it with a script: write make.mjs with file_write, then run it with terminal_exec",
  `(command ${JSON.stringify(process.execPath)}, args ["make.mjs"]).`,
  "The script may use Node.js built-in modules only (no npm packages, no Python).",
  "For the PNG: the 8-byte signature, then IHDR, IDAT and IEND chunks, each with a CRC-32 from zlib.crc32 in node:zlib,",
  "with the image rows deflated by zlib.deflateSync (8-bit RGB, a 0 filter byte at the start of every row).",
  "For the workbook: a ZIP (stored entries are fine, each with its CRC-32) holding [Content_Types].xml, _rels/.rels,",
  "xl/workbook.xml, xl/_rels/workbook.xml.rels and xl/worksheets/sheet1.xml, with a header row Region, Revenue",
  "and one row per region (inline strings for the names, numbers for the revenue).",
  "[Content_Types].xml must have Default entries for rels and xml and an Override for each part:",
  "/xl/workbook.xml as application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml and",
  "/xl/worksheets/sheet1.xml as application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml.",
  "The workbook's relationship to the sheet has Type http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
  "and Target worksheets/sheet1.xml, and _rels/.rels points the officeDocument relationship at xl/workbook.xml.",
  FINISH
].join(" ");

const python = process.env.OMEGA_RT_BINARY_PYTHON?.trim();
const GOAL = python !== undefined && python !== "" ? PYTHON_GOAL(python) : NODE_GOAL;

/** The real model behind a call cap, with every request's output bounded (free tiers throttle on it). */
function budgeted(model: ModelProvider): { model: ModelProvider; requests: () => number } {
  let requests = 0;
  const capped = Object.create(model) as ModelProvider;
  Object.defineProperty(capped, "generate", {
    value: (request: ModelRequest) => {
      requests += 1;
      return model.generate({ ...request, maxOutputTokens: Math.min(request.maxOutputTokens ?? OUTPUT_CAP, OUTPUT_CAP) });
    }
  });
  return { model: withCallBudget(capped, { maxCalls: MAX_CALLS, label: "rt-binary-artifacts" }), requests: () => requests };
}

function artifactsNamed(steps: readonly TaskStepResult[], basename: string): { step: TaskStepResult; relativePath: string }[] {
  const found: { step: TaskStepResult; relativePath: string }[] = [];
  for (const step of steps) {
    for (const ref of step.artifactRefs) {
      const relativePath = ref.metadata?.["relativePath"];
      if (typeof relativePath === "string" && path.posix.basename(relativePath) === basename) found.push({ step, relativePath });
    }
  }
  return found;
}

describe.skipIf(spec === undefined)(`LIVE ${liveModelName() ?? "(keyless)"}: an agent's script makes chart.png and report.xlsx, and both become run artifacts`, () => {
  it("records both with byte-proven media types, on-disk hashes and passed receipts", { timeout: TIMEOUT }, async () => {
    const live = budgeted(createLiveModel(spec!));
    const drive = await realLocalDrive({ tenant: "live", goal: GOAL });
    const started = Date.now();
    const outcome = await drive.run(live.model, { maxTurns: MAX_CALLS - 2 });
    const elapsedMs = Date.now() - started;
    const root = drive.workspace.rootDir;
    const steps = drive.committed;

    const summary = steps.map((step) => ({
      index: step.index,
      command: step.command[0],
      status: step.status,
      receiptStatus: step.receiptStatus ?? null,
      failureReason: step.failureReason ?? null,
      artifacts: step.artifactRefs.map((ref) => ({
        relativePath: ref.metadata?.["relativePath"] ?? null,
        source: ref.metadata?.["source"] ?? "writer-tool",
        contentType: ref.contentType ?? null,
        sha256: ref.sha256 ?? null,
        sizeBytes: ref.sizeBytes ?? null
      })),
      refused: step.resultMeta?.["refused"] ?? null
    }));
    const evidenceDir = process.env.OMEGA_RT_BINARY_EVIDENCE?.trim();
    // Keep what the agent made before anything is asserted, so a failed run can be inspected too.
    if (evidenceDir !== undefined && evidenceDir !== "") {
      await mkdir(evidenceDir, { recursive: true });
      for (const name of ["chart.png", "report.xlsx", "make.mjs", "make_report.py"]) {
        await copyFile(path.join(root, name), path.join(evidenceDir, name)).catch(() => undefined);
      }
    }
    const writeEvidence = async (extra: Record<string, unknown>): Promise<void> => {
      if (evidenceDir === undefined || evidenceDir === "") return;
      await writeFile(path.join(evidenceDir, "live-run.json"), `${JSON.stringify({
        protocol: "omega-rt-binary-artifacts-live/v1",
        model: liveModelName(),
        route: python !== undefined && python !== "" ? "python (matplotlib, openpyxl)" : "node built-ins",
        goal: GOAL,
        outcome: outcome.kind,
        elapsedMs,
        modelCalls: live.requests(),
        maxCalls: MAX_CALLS,
        steps: summary,
        verifications: drive.verifications.map((input) => ({ assertion: input.assertion, artifact: input.artifact ?? null })),
        ...extra
      }, null, 2)}\n`);
    };

    expect(outcome.kind, JSON.stringify(summary, null, 2)).toBe("completed");
    const chart = artifactsNamed(steps, "chart.png");
    const report = artifactsNamed(steps, "report.xlsx");
    await writeEvidence({ chartRecords: chart.length, reportRecords: report.length });
    expect(chart.map((entry) => entry.relativePath), JSON.stringify(summary, null, 2)).toEqual(["chart.png"]);
    expect(report.map((entry) => entry.relativePath), JSON.stringify(summary, null, 2)).toEqual(["report.xlsx"]);

    const chartBytes = await readFile(path.join(root, "chart.png"));
    const reportBytes = await readFile(path.join(root, "report.xlsx"));
    expect(chartBytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    const chartRef = chart[0]!.step.artifactRefs.find((ref) => ref.metadata?.["relativePath"] === "chart.png")!;
    const reportRef = report[0]!.step.artifactRefs.find((ref) => ref.metadata?.["relativePath"] === "report.xlsx")!;
    expect(chartRef).toMatchObject({ contentType: "image/png", sha256: sha(chartBytes), sizeBytes: chartBytes.byteLength });
    expect(reportRef).toMatchObject({ contentType: XLSX, sha256: sha(reportBytes), sizeBytes: reportBytes.byteLength });
    // The script wrote them, so the end-of-turn workspace harvest recorded them (not a writer tool).
    for (const entry of [chart[0]!, report[0]!]) {
      expect(entry.step.command[0]).toBe(WORKSPACE_ARTIFACT_STEP);
      expect(entry.step.artifactRefs[0]!.metadata?.["source"]).toBe(WORKSPACE_HARVEST_SOURCE);
      expect(entry.step.status).toBe("passed");
      expect(entry.step.receiptStatus).toBe("passed");
    }
    // The stored bytes are the bytes on disk, and the workbook opens in the repository's own reader.
    expect(Buffer.from(await drive.store.get(chartRef)).equals(chartBytes)).toBe(true);
    const workbook = JSON.stringify(extractXlsxSpreadsheet(await drive.store.get(reportRef)));
    for (const word of ["North", "South", "East", "West"]) expect(workbook).toContain(word);
    // Each receipt re-hashed the real file for the digest its ref holds (the fixture runs the argv).
    const verified = new Map(drive.verifications.map((input) => [input.artifact?.relativePath, input.artifact?.sha256]));
    expect(verified.get("chart.png")).toBe(sha(chartBytes));
    expect(verified.get("report.xlsx")).toBe(sha(reportBytes));

    if (evidenceDir !== undefined && evidenceDir !== "") {
      await writeEvidence({
        chartRecords: chart.length,
        reportRecords: report.length,
        onDisk: {
          "chart.png": { sha256: sha(chartBytes), sizeBytes: chartBytes.byteLength },
          "report.xlsx": { sha256: sha(reportBytes), sizeBytes: reportBytes.byteLength }
        },
        workbookOpens: true
      });
    }
  });
});
