/** A command asks workspace-id.ts for the id of a folder without loading the chat. It must be the one the chat saves its sessions under. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFolderProjectId } from "./workspace-id.js";

let readProjectId: (args: readonly string[], folder: string) => string;
beforeAll(async () => {
  ({ readProjectId } = await import("./agent-runtime.js"));
}, 60_000);

let top: string;
beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-folder-id-"));
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

describe("the project id of a folder", () => {
  it.each([
    ["is not there", "boats", () => {}],
    ["has no .omega", "boats", (folder: string) => void mkdirSync(folder)],
    ["had another name", "ships", (folder: string) => idIn(folder, "ships")],
    [
      "has a linked .omega",
      "boats",
      (folder: string) => {
        idIn(path.join(top, "other"), "other");
        mkdirSync(folder);
        symlinkSync(path.join(top, "other", ".omega"), path.join(folder, ".omega"), "junction");
      },
    ],
  ])("is the one of its chats when it %s", (_what, id, make) => {
    const folder = path.join(top, "boats");
    make(folder);
    expect(readFolderProjectId(folder)).toBe(id);
    expect(readProjectId([], folder)).toBe(id);
  });
});

function idIn(folder: string, id: string): void {
  mkdirSync(path.join(folder, ".omega"), { recursive: true });
  writeFileSync(path.join(folder, ".omega", "workspace-id"), `${id}\n`);
}
