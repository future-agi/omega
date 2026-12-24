import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";

const CHAT_STORE = path.join(".omega", "chat-memory.json");
const OWN_STORE = path.join(".omega", "memory.json");
let root: string;
let folder: string;

// The first command on the chat's file loads the chat runtime, which from source can take longer than one test may.
beforeAll(async () => {
  await import("./chat/agent-runtime.js");
}, 60_000);

/** A folder that was called "earlier-name" when its id was saved. */
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-memory-renamed-"));
  folder = path.join(root, "present-name");
  mkdirSync(path.join(folder, ".omega"), { recursive: true });
  writeFileSync(path.join(folder, ".omega", "workspace-id"), "earlier-name\n");
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  vi.spyOn(process, "cwd").mockReturnValue(folder);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function memory(...args: string[]): Promise<{ readonly code: number; readonly out: string }> {
  let out = "";
  const code = await memoryCommand(args, {
    stdout: { write: (chunk: string) => ((out += chunk), true) },
    stdin: (async function* (): AsyncIterable<string> {})(),
  });
  return { code, out };
}

describe("the workspace of a memory command in a renamed folder", () => {
  it.each([
    { store: CHAT_STORE, workspaceId: "earlier-name" },
    { store: OWN_STORE, workspaceId: "present-name" },
  ])("put and search use $workspaceId in $store", async ({ store, workspaceId }) => {
    const file = path.join(folder, store);
    const put = await memory(
      "put",
      "--content",
      "The harbour gate opens at six",
      "--importance",
      "0.5",
      "--store",
      file,
    );
    expect(put.code).toBe(0);
    const saved = await new FileMemoryStore(file).list("workspace");
    expect(saved.map((record) => record.workspaceId)).toEqual([workspaceId]);
    const found = await memory("search", "--query", "harbour gate", "--store", file, "--json");
    expect([found.code, found.out.includes("opens at six")]).toEqual([0, true]);
  });

  it("knows the chat's file also when its folder is named another way", async () => {
    // A junction needs no rights on Windows, where another case of the letters names the same folder too.
    symlinkSync(folder, path.join(root, "link"), "junction");
    const file = path.join(root, "link", CHAT_STORE);
    const flags = ["--importance", "0.5", "--store", file];
    expect((await memory("put", "--content", "A note", ...flags)).code).toBe(0);
    const saved = await new FileMemoryStore(path.join(folder, CHAT_STORE)).list("workspace");
    expect(saved.map((record) => record.workspaceId)).toEqual(["earlier-name"]);
  });

  it.each([
    { store: CHAT_STORE, workspaceId: "earlier-name" },
    { store: OWN_STORE, workspaceId: "present-name" },
  ])("brief reads $workspaceId in $store", async ({ store, workspaceId }) => {
    const file = path.join(folder, store);
    for (const id of ["earlier-name", "present-name"]) {
      const text = `The harbour gate of ${id} opens at six`;
      const flags = [
        "--importance",
        "0.9",
        "--kind",
        "semantic",
        "--workspace-id",
        id,
        "--store",
        file,
      ];
      expect((await memory("put", "--content", text, ...flags)).code).toBe(0);
    }
    const { code, out } = await memory("brief", "--store", file);
    expect([code, ...(out.match(/gate of [a-z-]+/gu) ?? [])]).toEqual([
      0,
      `gate of ${workspaceId}`,
    ]);
  });

  it("ingest uses the chat's id also when --store names the chat's file", async () => {
    const document = path.join(folder, "notes.txt");
    writeFileSync(document, "The harbour gate opens at six.");
    const file = path.join(folder, CHAT_STORE);
    expect((await memory("ingest", document, "--store", file, "--json")).code).toBe(0);
    const saved = await new FileMemoryStore(file).list("workspace");
    expect(new Set(saved.map((record) => record.workspaceId))).toEqual(new Set(["earlier-name"]));
  });

  it("a workspace that is named stays as named", async () => {
    const file = path.join(folder, CHAT_STORE);
    await memory(
      "put",
      "--content",
      "A note",
      "--importance",
      "0.5",
      "--workspace-id",
      "other",
      "--store",
      file,
    );
    const saved = await new FileMemoryStore(file).list("workspace");
    expect(saved.map((record) => record.workspaceId)).toEqual(["other"]);
  });
});
