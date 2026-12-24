import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createMentionFolderLister, MENTION_LIST_PAGE } from "./mention-folder.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

const nothingIgnored = async () => new Set<string>();

function folder(files: readonly string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-mention-folder-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "x");
  }
  return root;
}

describe("the file list behind @", () => {
  it("lists files and folders by name, without what the sandbox refuses", async () => {
    const root = folder(["src/app.ts", "readme.md", ".env", "lib/key.txt"]);
    const sandbox = new LocalSandbox(chatSandboxPolicy(root));
    await expect(createMentionFolderLister(sandbox, nothingIgnored)(".")).resolves.toEqual([
      { name: "lib", kind: "directory" },
      { name: "readme.md", kind: "file" },
      { name: "src", kind: "directory" },
    ]);
    await expect(createMentionFolderLister(sandbox, nothingIgnored)("./src/")).resolves.toEqual([
      { name: "app.ts", kind: "file" },
    ]);
    await expect(createMentionFolderLister(sandbox, nothingIgnored)("missing")).rejects.toThrow();
  });

  it("reads a long run of slashes in a moment", async () => {
    const read: string[] = [];
    const listFiles = async (dir: string) => {
      read.push(dir);
      return [];
    };
    const list = createMentionFolderLister({ listFiles }, nothingIgnored);
    const slashes = "/".repeat(72_000);
    const started = performance.now();
    await list(`src${slashes}lib`);
    await list(`src${slashes}`);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(read).toEqual([`src${slashes}lib`, "src"]);
  });

  it("shows a link to a folder as a folder, and leaves out a link to a refused file", async () => {
    const root = folder(["src/app.ts", ".env"]);
    symlinkSync(path.join(root, "src"), path.join(root, "code"), "junction");
    if (process.platform !== "win32")
      symlinkSync(path.join(root, ".env"), path.join(root, "plain"));
    const list = createMentionFolderLister(
      new LocalSandbox(chatSandboxPolicy(root)),
      nothingIgnored,
    );
    await expect(list(".")).resolves.toEqual([
      { name: "code", kind: "directory" },
      { name: "src", kind: "directory" },
    ]);
  });

  it("finds a file by its name in a folder with thousands of files, reading the folder once", async () => {
    const root = folder(
      Array.from({ length: 3_000 }, (_, i) => `file-${String(i).padStart(5, "0")}.txt`),
    );
    const sandbox = new LocalSandbox(chatSandboxPolicy(root));
    const reads = vi.spyOn(sandbox, "listEntries");
    const probes = vi.spyOn(sandbox, "listFiles");
    const list = createMentionFolderLister(sandbox, nothingIgnored);
    const first = await list(".");
    expect(first).toHaveLength(MENTION_LIST_PAGE);
    expect(first[0]).toEqual({ name: "file-00000.txt", kind: "file" });
    await expect(list(".", "file-0277")).resolves.toHaveLength(10);
    await expect(list(".", "file-02777")).resolves.toEqual([
      { name: "file-02777.txt", kind: "file" },
    ]);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(probes).not.toHaveBeenCalled();
    await list(".");
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("looks past ignored names until the list is full", async () => {
    const root = folder(Array.from({ length: 1_500 }, (_, i) => `f-${String(i).padStart(4, "0")}`));
    const ignored = async (paths: readonly string[]) =>
      new Set(paths.filter((name) => name < "f-1400"));
    const list = createMentionFolderLister(new LocalSandbox(chatSandboxPolicy(root)), ignored);
    const shown = await list(".");
    expect(shown).toHaveLength(100);
    expect(shown[0]!.name).toBe("f-1400");
  });

  it("reads each entry, a few at a time, where the sandbox gives names only", async () => {
    let inFlight = 0;
    let peak = 0;
    const listFiles = async (dir: string): Promise<string[]> => {
      if (dir === ".") return ["src", ...Array.from({ length: 100 }, (_, i) => `f${i}`), "hidden"];
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      if (dir === "src") return [];
      throw new Error(dir === "hidden" ? "anti-leak: denied" : "ENOTDIR: not a directory");
    };
    const shown = await createMentionFolderLister({ listFiles }, nothingIgnored)(".");
    expect(shown).toHaveLength(101);
    expect(shown.at(-1)).toEqual({ name: "src", kind: "directory" });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(32);
  });
});
