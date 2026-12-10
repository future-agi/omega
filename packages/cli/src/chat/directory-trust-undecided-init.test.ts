import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import type { ChatProjectInitReceipt } from "./project-init-surface.js";

const marker = "SYNTHETIC-INIT-INSTRUCTIONS-MARKER";
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDirectory(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function* scriptedLines(): AsyncIterable<string> {
  yield "/init --json";
  yield "/exit";
}

async function initReceipt(decision?: "trusted"): Promise<ChatProjectInitReceipt> {
  vi.stubEnv("OMEGA_HOME", tempDirectory("omega-init-home-"));
  const workspace = tempDirectory("omega-init-workspace-");
  writeFileSync(path.join(workspace, "AGENTS.md"), `${marker}\n`, "utf8");
  if (decision === "trusted") {
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision, sessionId: "init-fixture", env: process.env });
  }

  const generate = vi.fn(async () => ({ content: "Unexpected model turn" }));
  const provider: ModelProvider = { id: "fixture-init", supports: ["text"], generate };
  const output: string[] = [];
  await chatCommand(["--json", "--model", provider.id, "--session", "init-line", "--no-society-auto"], {
    workspace,
    memory: new InMemoryMemoryStore(),
    provider,
    env: process.env,
    isTty: false,
    stdin: scriptedLines(),
    stdout: { write: (chunk: string) => { output.push(chunk); return true; } }
  });

  expect(generate).not.toHaveBeenCalled();
  const line = output.join("").split("\n").find((candidate) => candidate.startsWith('{"init":"ok"'));
  expect(line).toBeDefined();
  return (JSON.parse(line!) as { projectInit: ChatProjectInitReceipt }).projectInit;
}

describe("line-mode /init instruction scan", () => {
  it("withholds repo instructions in an undecided directory", async () => {
    const receipt = await initReceipt();
    expect(receipt.instructions.status).toBe("withheld");
    expect(receipt.instructions.files).toEqual([]);
    expect(receipt.scan.signals).toBe(0);
  }, 60_000);

  it("control: a trusted directory includes repo instructions", async () => {
    const receipt = await initReceipt("trusted");
    expect(receipt.instructions.status).toBe("detected");
    expect(receipt.instructions.files).toEqual([
      { path: "AGENTS.md", chars: marker.length + 1, preview: marker }
    ]);
    expect(receipt.scan.signals).toBe(1);
  }, 60_000);
});
