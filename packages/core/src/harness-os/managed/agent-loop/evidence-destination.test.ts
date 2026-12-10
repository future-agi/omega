/**
 * A writer tool's recorded file is the file it WROTE: `path` for a write, the destination `to` for a
 * byte-preserving move or copy. Before, a move recorded nothing (it has no `path`), so a chart an agent
 * renamed into place never became an artifact. The recorded ref is typed from its bytes.
 */

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { LocalSandboxProvider } from "../../../harness-os/sandbox/local-provider.js";
import type { ToolCall, ToolResult } from "../../../types.js";
import { commitTurnEvidence, writtenPathArg } from "./evidence.js";
import { pngBytes, xlsxBytes } from "./workspace-artifacts/files.fixture.js";
import { harvestFixture, removeScratchDirs, scratchDir, sharedStore } from "./workspace-artifacts/harvest-context.fixture.js";
import { XLSX } from "./workspace-artifacts/zip-package.js";

/** Real processes run here (the script, and a verifier per artifact); a loaded host needs more than 5 s. */
const REAL_PROCESS_TIMEOUT_MS = 60_000;

afterEach(removeScratchDirs);

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function commitWriter(toolName: string, args: Record<string, string | boolean>, files: Record<string, Uint8Array>) {
  // The real local provider owns the workspace and collects the artifact (the daemon's own confinement).
  const provider = new LocalSandboxProvider({ baseDir: await scratchDir("omega-evidence-dest-") });
  const workspace = await provider.createWorkspace();
  const root = workspace.rootDir;
  for (const [relative, bytes] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), bytes);
  }
  const fixture = harvestFixture({ rootDir: root, artifacts: await sharedStore() });
  Object.assign(fixture.ctx as object, { workspace, sandbox: provider });
  const call: ToolCall = { id: "call-1", name: toolName, arguments: args };
  const result: ToolResult = { id: call.id, name: toolName, ok: true, content: { done: true } };
  const outcome = await commitTurnEvidence({
    ctx: fixture.ctx,
    turnCalls: [call],
    resultsByCallId: new Map([[call.id, result]]),
    narration: {},
    turnSpend: { costUsd: 0, tokens: 0 },
    nextIndex: 0,
    isWriter: () => true
  });
  return { ...fixture, step: outcome.committed[0]! };
}

describe("writer-tool evidence: the destination of a move or copy is the recorded file", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("names `to` for move/copy tools and `path` for every other writer", () => {
    expect(writtenPathArg("file_move", { from: "a.png", to: "out/b.png", copy: true })).toBe("out/b.png");
    expect(writtenPathArg("file_copy", { from: "a.png", to: "c.png" })).toBe("c.png");
    expect(writtenPathArg("file_move", { from: "a.png", path: "ignored.png" })).toBeUndefined();
    expect(writtenPathArg("file_write", { path: "w.txt", content: "x" })).toBe("w.txt");
    expect(writtenPathArg("file_write", { path: "  " })).toBeUndefined();
  });

  it("records a copied chart at its destination, typed image/png, with a passed content receipt", async () => {
    const png = pngBytes(8, 8);
    const run = await commitWriter("file_move", { from: "draft.png", to: "final/chart.png", copy: true }, {
      "draft.png": png,
      "final/chart.png": png
    });
    expect(run.step.status).toBe("passed");
    expect(run.step.receiptStatus).toBe("passed");
    expect(run.step.artifactRefs).toHaveLength(1);
    expect(run.step.artifactRefs[0]).toMatchObject({ sha256: sha(png), contentType: "image/png", metadata: { relativePath: "final/chart.png" } });
    expect(run.verifications[0]!.artifact).toEqual({ relativePath: "final/chart.png", sha256: sha(png) });
  });

  it("types a workbook written by file_write from its bytes, not its name", async () => {
    const xlsx = xlsxBytes();
    const run = await commitWriter("file_write", { path: "report.bin", content: "<base64>", encoding: "base64" }, { "report.bin": xlsx });
    expect(run.step.artifactRefs[0]).toMatchObject({ sha256: sha(xlsx), contentType: XLSX });
  });

  it("records nothing for a destination outside the workspace", async () => {
    const run = await commitWriter("file_move", { from: "a.png", to: "../escape.png" }, { "a.png": pngBytes() });
    expect(run.step.artifactRefs).toEqual([]);
    expect(run.verifications).toEqual([]);
  });
});
