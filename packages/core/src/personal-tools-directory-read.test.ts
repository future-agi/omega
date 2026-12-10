/**
 * OMEGA-QA-047 — a read aimed at a directory must be answerable, not an errno.
 *
 * The reported failure was up to nine agents each hitting
 * `EISDIR: illegal operation on a directory, read` and retrying the identical call. An errno names
 * no alternative, so the model has nothing to do differently; a fan-out then multiplies the same
 * dead end. `file_delete` already answered the same situation with a typed result — every bounded
 * reader now does too.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LocalSandbox, createCorePersonalTools, directoryReadResult, isDirectoryReadError } from "./index.js";

const root = mkdtempSync(path.join(tmpdir(), "omega-dirread-"));
mkdirSync(path.join(root, "a-directory"));
mkdirSync(path.join(root, "a-directory.xlsx"));
writeFileSync(path.join(root, "a-file.txt"), "hello\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const tools = createCorePersonalTools({ enableViewImage: true });
const context = { sandbox: new LocalSandbox(root) } as never;

function toolNamed(name: string) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) { throw new Error(`no ${name} tool`); }
  return tool;
}

describe("isDirectoryReadError", () => {
  it("matches the directory errnos and nothing else", () => {
    expect(isDirectoryReadError(new Error("EISDIR: illegal operation on a directory, read '/x'"))).toBe(true);
    expect(isDirectoryReadError(new Error("illegal operation on a directory"))).toBe(true);
    // A missing path and a permission failure keep their own errors — relabelling them as a
    // directory would be a new lie in place of the old one.
    expect(isDirectoryReadError(new Error("ENOENT: no such file or directory, open '/x'"))).toBe(false);
    expect(isDirectoryReadError(new Error("EACCES: permission denied, open '/x'"))).toBe(false);
  });
});

describe("directoryReadResult", () => {
  it("names what the path is and the tool that reads it", () => {
    const result = directoryReadResult("file_read", "/w/src");
    expect(result.ok).toBe(false);
    expect(result.isDirectory).toBe(true);
    expect(result.error).toContain("is a directory");
    expect(result.error).toContain("file_list");
    expect(result.error).toContain("file_read");
  });
});

describe("file_read on a directory", () => {
  it("returns an actionable result instead of throwing EISDIR", async () => {
    const result = await toolNamed("file_read").execute({ path: "a-directory" }, context) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(result.isDirectory).toBe(true);
    expect(String(result.error)).not.toContain("EISDIR");
    expect(String(result.error)).toContain("file_list");
  });

  it("still reads an ordinary file", async () => {
    const result = await toolNamed("file_read").execute({ path: "a-file.txt" }, context) as Record<string, unknown>;
    expect(result.ok).not.toBe(false);
    expect(JSON.stringify(result)).toContain("hello");
  });

  it("still fails loudly for a path that does not exist", async () => {
    await expect(toolNamed("file_read").execute({ path: "nope.txt" }, context)).rejects.toThrow();
  });
});

describe("the other bounded readers", () => {
  it("answer a directory the same way rather than with an errno", async () => {
    // `extract_spreadsheet` validates the extension before reading, so its directory has one; that
    // guard is its own and correct — the point here is what happens once the READ is reached.
    for (const [name, dir] of [["extract_pdf", "a-directory"], ["extract_spreadsheet", "a-directory.xlsx"]] as const) {
      const result = await toolNamed(name).execute({ path: dir }, context) as Record<string, unknown>;
      expect(result.ok).toBe(false);
      expect(result.isDirectory).toBe(true);
      expect(String(result.error)).not.toContain("EISDIR");
    }
  });

  it("view_image says what the path is instead of 'not found or unreadable'", async () => {
    await expect(toolNamed("view_image").execute({ path: "a-directory" }, context))
      .rejects.toThrow(/is a directory/u);
  });
});
