import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { memoryCommand } from "./memory-command.js";

const tempDirs: string[] = [];

async function* noInput(): AsyncIterable<string> {
  // The memory command requires an stdin channel even when ingest does not read it.
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("omega memory ingest defaults", () => {
  it("writes to .omega/chat-memory.json and the current workspace tenant", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-memory-ingest-default-"));
    tempDirs.push(workspaceRoot);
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
      identity: { workspaceId: path.basename(workspaceRoot) },
    });
    expect(records.map((record) => record.content)).toContain(
      "Default chat memory ingest keeps this workspace document recallable.",
    );
    expect(output.join(""), "the command should print its receipt").toContain('"documentId"');
  });
});
