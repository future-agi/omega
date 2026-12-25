import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { memoryCommand } from "./memory-command.js";

const tempDirs: string[] = [];

async function* noInput(): AsyncIterable<string> {
  // The memory command requires an stdin channel even when ingest does not read it.
}

// Ingest into the chat's file loads the chat runtime, which from source can take longer than one test may.
beforeAll(async () => {
  await import("./chat/agent-runtime.js");
}, 60_000);

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("omega memory ingest defaults", () => {
  it.each([
    ["the folder's name", undefined],
    ["the id a renamed folder keeps", "earlier-name"],
  ])("writes to .omega/chat-memory.json under %s", async (_what, savedId) => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-memory-ingest-default-"));
    tempDirs.push(workspaceRoot);
    if (savedId !== undefined) {
      mkdirSync(path.join(workspaceRoot, ".omega"));
      writeFileSync(path.join(workspaceRoot, ".omega", "workspace-id"), `${savedId}\n`);
    }
    const documentPath = path.join(workspaceRoot, "notes.txt");
    writeFileSync(
      documentPath,
      "Default chat memory ingest keeps this workspace document recallable.",
    );
    const output: string[] = [];
    const originalCwd = process.cwd();
    const originalHome = process.env.OMEGA_HOME;

    try {
      process.env.OMEGA_HOME = path.join(workspaceRoot, "home");
      process.chdir(workspaceRoot);
      expect(
        await memoryCommand(["ingest", documentPath, "--json"], {
          stdout: {
            write: (chunk: string) => {
              output.push(chunk);
              return true;
            },
          },
          stdin: noInput(),
        }),
      ).toBe(0);
    } finally {
      process.chdir(originalCwd);
      if (originalHome === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = originalHome;
    }

    const store = new FileMemoryStore(path.join(workspaceRoot, ".omega", "chat-memory.json"));
    const records = await store.list("workspace", {
      identity: { workspaceId: savedId ?? path.basename(workspaceRoot) },
    });
    expect(records.map((record) => record.content)).toContain(
      "Default chat memory ingest keeps this workspace document recallable.",
    );
    expect(output.join(""), "the command should print its receipt").toContain('"documentId"');
  });
});
