/**
 * file-operations.test.ts — the file toolkit driven END TO END against a real {@link LocalSandbox}
 * on a real temp directory. No mocked sandbox: every assertion below is a measurement of what the
 * product actually does to files on disk, because each of these defects was found by executing the
 * tools, not by reading them.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "./sandbox.js";
import { createCoreAgentToolkit } from "./baseline-bash-tools.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "./types.js";

const PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001" +
    "0d0a2db40000000049454e44ae426082",
  "hex"
);

describe("file operations — real LocalSandbox, real disk", () => {
  let root: string;
  let context: ToolExecutionContext;
  let tools: Map<string, ToolDefinition>;
  const call = (name: string, input: JsonObject): Promise<JsonValue> =>
    (tools.get(name) as ToolDefinition).execute(input, context) as Promise<JsonValue>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omega-file-ops-"));
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "src", "deep", "c.ts"), "export const c = 3;\n");
    writeFileSync(join(root, "src", "deep", "d.js"), "module.exports = 4;\n");
    context = { sandbox: new LocalSandbox(root) } as unknown as ToolExecutionContext;
    tools = new Map(createCoreAgentToolkit({ permissionEnforcement: false }).map((tool) => [tool.name, tool]));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("D5: two parallel edits to ONE file both land — no silent lost update", async () => {
    writeFileSync(join(root, "seq.txt"), "A\nB\nC\nD\nE\nF\nG\nH\n");
    const [first, second] = await Promise.all([
      call("edit_file", { path: "seq.txt", oldString: "A", newString: "A1" }),
      call("edit_file", { path: "seq.txt", oldString: "H", newString: "H1" })
    ]);
    expect((first as { ok: boolean }).ok).toBe(true);
    expect((second as { ok: boolean }).ok).toBe(true);
    const final = readFileSync(join(root, "seq.txt"), "utf8");
    // Before the mutation lock this was "A\n…\nH1\n": both calls reported success, one edit was gone.
    expect(final).toBe("A1\nB\nC\nD\nE\nF\nG\nH1\n");
  });

  it("D5: a parallel edit and whole-file write on one path do not interleave", async () => {
    writeFileSync(join(root, "race.txt"), "start\n");
    await Promise.all([
      call("edit_file", { path: "race.txt", oldString: "start", newString: "edited" }),
      call("file_write", { path: "race.txt", content: "written\n" })
    ]);
    const final = readFileSync(join(root, "race.txt"), "utf8");
    expect(["edited\n", "written\n"]).toContain(final);
  });

  it("D4: a CRLF file is editable with an LF pattern and stays CRLF", async () => {
    writeFileSync(join(root, "crlf.txt"), "alpha\r\nbeta\r\ngamma\r\n");
    const result = (await call("edit_file", { path: "crlf.txt", oldString: "alpha\nbeta", newString: "ALPHA\nBETA" })) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(readFileSync(join(root, "crlf.txt"), "utf8")).toBe("ALPHA\r\nBETA\r\ngamma\r\n");
  });

  it("D7: a multi-hunk refactor is ONE call, and a bad hunk leaves the file untouched", async () => {
    writeFileSync(join(root, "multi.ts"), "const one = 1;\nconst two = 2;\nconst three = 3;\n");
    const good = (await call("edit_file", {
      path: "multi.ts",
      edits: [
        { oldString: "const one = 1;", newString: "const one = 10;" },
        { oldString: "const three = 3;", newString: "const three = 30;" }
      ]
    })) as { ok: boolean; replacements: number; edits: number };
    expect(good.ok).toBe(true);
    expect(good.edits).toBe(2);
    expect(readFileSync(join(root, "multi.ts"), "utf8")).toBe("const one = 10;\nconst two = 2;\nconst three = 30;\n");

    const before = readFileSync(join(root, "multi.ts"), "utf8");
    const bad = (await call("edit_file", {
      path: "multi.ts",
      edits: [
        { oldString: "const two = 2;", newString: "const two = 20;" },
        { oldString: "does not exist", newString: "x" }
      ]
    })) as { ok: boolean; error: string };
    expect(bad.ok).toBe(false);
    expect(readFileSync(join(root, "multi.ts"), "utf8")).toBe(before);
  });

  it("an empty `edits` array does not block the oldString/newString pair beside it", async () => {
    // Measured against gpt-5.6-terra: the model filled the optional array with [] and put the real
    // hunk in oldString/newString. Rejecting that made edit_file unusable for its own primary shape.
    const result = (await call("edit_file", {
      path: "src/a.ts",
      edits: [],
      oldString: "export const a = 1;",
      newString: "export const a = 2;"
    })) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 2;\n");
  });

  it("edit failure names the closest line instead of only 'not found'", async () => {
    const result = (await call("edit_file", { path: "src/a.ts", oldString: "export const a = 2;", newString: "x" })) as {
      ok: boolean;
      error: string;
    };
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Closest text in the file is line 1");
  });

  it("D1/D2: a large file is readable in windows, reaches its end, and cannot be a context bomb", async () => {
    const lines = Array.from({ length: 60_000 }, (_, index) => `line ${index + 1}`);
    writeFileSync(join(root, "big.txt"), `${lines.join("\n")}\n`);

    const first = (await call("file_read", { path: "big.txt" })) as {
      totalLines: number;
      endLine: number;
      truncated: boolean;
      nextOffset: number;
      notice: string;
      content: string;
    };
    expect(first.totalLines).toBe(60_000);
    expect(first.truncated).toBe(true);
    expect(first.notice).toContain(`Use offset=${first.nextOffset} to continue.`);
    expect(first.content.endsWith(`line ${first.endLine}`)).toBe(true);

    const tail = (await call("file_read", { path: "big.txt", offset: 59_998 })) as { content: string; truncated: boolean };
    expect(tail.truncated).toBe(false);
    expect(tail.content).toBe("line 59998\nline 59999\nline 60000\n");

    const bomb = (await call("file_read", { path: "big.txt", maxChars: 5_000_000 })) as { content: string };
    expect(bomb.content.length).toBeLessThanOrEqual(120_000);
  });

  it("D3: a PNG is refused and named, not silently corrupted into mojibake", async () => {
    writeFileSync(join(root, "logo.png"), PNG_BYTES);
    const read = (await call("file_read", { path: "logo.png" })) as { ok: boolean; format: string; bytes: number; error: string };
    expect(read.ok).toBe(false);
    expect(read.format).toBe("PNG image");
    expect(read.bytes).toBe(PNG_BYTES.byteLength);
    expect(read.error).toContain("would corrupt it");
    // The file on disk is untouched, byte for byte.
    expect(readFileSync(join(root, "logo.png")).equals(PNG_BYTES)).toBe(true);
  });

  it("D3: file_move relocates a binary byte-for-byte where a read+write would destroy it", async () => {
    writeFileSync(join(root, "logo.png"), PNG_BYTES);
    const moved = (await call("file_move", { from: "logo.png", to: "assets/logo.png" })) as { moved: boolean };
    expect(moved.moved).toBe(true);
    expect(readFileSync(join(root, "assets", "logo.png")).equals(PNG_BYTES)).toBe(true);
  });

  it("file_move refuses to clobber a destination unless told to, and can copy", async () => {
    writeFileSync(join(root, "one.txt"), "one\n");
    writeFileSync(join(root, "two.txt"), "two\n");
    await expect(call("file_move", { from: "one.txt", to: "two.txt" })).rejects.toThrow(/already exists/u);
    expect(readFileSync(join(root, "two.txt"), "utf8")).toBe("two\n");

    await call("file_move", { from: "one.txt", to: "two.txt", overwrite: true });
    expect(readFileSync(join(root, "two.txt"), "utf8")).toBe("one\n");

    await call("file_move", { from: "two.txt", to: "three.txt", copy: true });
    expect(readFileSync(join(root, "two.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(root, "three.txt"), "utf8")).toBe("one\n");
  });

  it("file_move stays inside the sandbox root", async () => {
    writeFileSync(join(root, "secret.txt"), "x\n");
    await expect(call("file_move", { from: "secret.txt", to: "../escaped.txt" })).rejects.toThrow(/escapes root/u);
  });

  it("D10: a directory is deletable with recursive, and refused with a usable message without it", async () => {
    const guarded = (await call("file_delete", { path: "src" })) as { ok: boolean; error: string };
    expect(guarded.ok).toBe(false);
    expect(guarded.error).toContain("recursive:true");
    expect(statSync(join(root, "src")).isDirectory()).toBe(true);

    const removed = (await call("file_delete", { path: "src", recursive: true })) as { deleted: boolean; kind: string };
    expect(removed.deleted).toBe(true);
    expect(removed.kind).toBe("directory");
    expect(() => statSync(join(root, "src"))).toThrow();
  });

  it("D6: a recursive glob finds the files that `find -name` reported zero of", async () => {
    const recursive = (await call("find_files", { name: "**/*.ts" })) as { count: number; paths: string[] };
    expect(recursive.count).toBe(2);
    expect(recursive.paths.some((path) => path.endsWith("src/a.ts"))).toBe(true);
    expect(recursive.paths.some((path) => path.endsWith("src/deep/c.ts"))).toBe(true);

    const anchored = (await call("find_files", { name: "src/deep/*.js" })) as { count: number };
    expect(anchored.count).toBe(1);

    const bare = (await call("find_files", { name: "*.ts" })) as { count: number };
    expect(bare.count).toBe(2);
  });

  it("D6: an empty result explains itself instead of implying the files do not exist", async () => {
    const empty = (await call("find_files", { name: "**/*.rs" })) as { count: number; hint: string };
    expect(empty.count).toBe(0);
    expect(empty.hint).toContain("Globs match the path");
    expect(empty.hint).toContain("includeIgnored");
  });

  it("D8: a write is atomic — the file swaps in whole, on a new inode", async () => {
    writeFileSync(join(root, "atomic.txt"), "before\n");
    const before = statSync(join(root, "atomic.txt")).ino;
    await call("file_write", { path: "atomic.txt", content: "after\n" });
    expect(readFileSync(join(root, "atomic.txt"), "utf8")).toBe("after\n");
    expect(statSync(join(root, "atomic.txt")).ino).not.toBe(before);
  });

  it("D8: an atomic write preserves the file's mode and leaves no temp file behind", async () => {
    writeFileSync(join(root, "script.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await call("file_write", { path: "script.sh", content: "#!/bin/sh\necho hi\n" });
    expect(statSync(join(root, "script.sh")).mode & 0o777).toBe(0o755);
    const listing = (await call("file_list", { path: "." })) as { entries: string[] };
    expect(listing.entries.some((entry) => entry.includes(".omega-"))).toBe(false);
  });

  it("D10b: file_list with an empty or missing path lists the workspace root, as path '.' does", async () => {
    const root = ((await call("file_list", { path: "." })) as { entries: string[] }).entries;
    expect(((await call("file_list", { path: "" })) as { entries: string[] }).entries).toEqual(root);
    expect(((await call("file_list", {})) as { entries: string[] }).entries).toEqual(root);
  });

  it("D10c: through a validating registry, file_list, grep and find_files treat an empty path as the workspace root", async () => {
    // The schema half matters too: bench surfaces and createOmega validate every call before the tool body runs.
    const registry = new ToolRegistry({ validateInput: true });
    for (const tool of tools.values()) registry.register(tool);
    const run = async (name: string, input: JsonObject) => {
      const result = await registry.execute(name, input, context);
      expect(result.ok, `${name} ${JSON.stringify(input)}: ${JSON.stringify(result.error ?? "")}`).toBe(true);
      return result.content as Record<string, unknown>;
    };
    const rootEntries = (await run("file_list", { path: "." })).entries;
    expect((await run("file_list", {})).entries).toEqual(rootEntries);
    expect((await run("file_list", { path: "" })).entries).toEqual(rootEntries);
    // grep and find_files: "" (or blank) searches the root, as an omitted path does, instead of a silent zero.
    for (const path of ["", "  "]) {
      const found = await run("find_files", { name: "*.ts", path });
      expect(found.count, `find_files path=${JSON.stringify(path)}`).toBe((await run("find_files", { name: "*.ts" })).count);
      expect(found.count).toBeGreaterThan(0);
      const grepped = await run("grep", { pattern: "export const", path });
      expect(grepped.matchCount, `grep path=${JSON.stringify(path)}`).toBe((await run("grep", { pattern: "export const" })).matchCount);
      expect(grepped.matchCount).toBeGreaterThan(0);
    }
  });

  it("D10e: grep and find_files stay inside the sandbox root, as file_read does", async () => {
    // A sibling directory outside the root holds a file both tools would otherwise find.
    const outside = mkdtempSync(join(tmpdir(), "omega-file-ops-outside-"));
    try {
      writeFileSync(join(outside, "task.json"), '{"criteria": ["secret rubric"]}\n');
      const escapes = [outside, join("..", outside.split("/").pop()!)];
      for (const path of escapes) {
        await expect(call("grep", { pattern: "secret rubric", path })).rejects.toThrow(/Sandbox path escapes root/u);
        await expect(call("find_files", { name: "task.json", path })).rejects.toThrow(/Sandbox path escapes root/u);
      }
      // A symlink inside the root that points outside is refused too.
      symlinkSync(outside, join(root, "link-out"));
      await expect(call("grep", { pattern: "secret rubric", path: "link-out" })).rejects.toThrow(/escapes root/u);
      // A missing path is said to be missing, not reported as zero matches.
      await expect(call("grep", { pattern: "export", path: "no-such-dir" })).rejects.toThrow(/No such file or directory in the workspace: no-such-dir/u);
      // Inside the root nothing changes.
      expect(((await call("grep", { pattern: "export const", path: "src" })) as { matchCount: number }).matchCount).toBeGreaterThan(0);
      expect(((await call("find_files", { name: "*.ts", path: "src" })) as { count: number }).count).toBeGreaterThan(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("D10d: file_list refuses a path that is not a string instead of listing the root", async () => {
    for (const path of [["src"], 3, { dir: "src" }]) {
      await expect(call("file_list", { path } as unknown as JsonObject)).rejects.toThrow(/path must be a string/);
    }
    // null means "not given", like an omitted path.
    const rootEntries = ((await call("file_list", { path: "." })) as { entries: string[] }).entries;
    expect(((await call("file_list", { path: null })) as { entries: string[] }).entries).toEqual(rootEntries);
  });

  it("D11: file_list reports what each entry IS, so exploring costs one call per level", async () => {
    const listing = (await call("file_list", { path: "src" })) as {
      entries: string[];
      details: { name: string; kind: string; size?: number }[];
    };
    expect(listing.entries).toEqual(["a.ts", "deep"]);
    expect(listing.details.find((entry) => entry.name === "deep")?.kind).toBe("directory");
    const file = listing.details.find((entry) => entry.name === "a.ts");
    expect(file?.kind).toBe("file");
    expect(file?.size).toBe(20);
  });

  it("grep restricts by glob, searches literally, and reports which engine ran", async () => {
    writeFileSync(join(root, "src", "match.ts"), "const value = a.b(1);\n");
    writeFileSync(join(root, "src", "match.js"), "const value = a.b(1);\n");
    const scoped = (await call("grep", { pattern: "a.b(", literal: true, glob: "*.ts", path: "src" })) as {
      matchCount: number;
      matches: string;
      engine: string;
    };
    expect(scoped.matchCount).toBe(1);
    expect(scoped.matches).toContain("match.ts");
    expect(scoped.matches).not.toContain("match.js");
    expect(["ripgrep", "grep"]).toContain(scoped.engine);

    const files = (await call("grep", { pattern: "value", mode: "files", path: "src" })) as { matches: string };
    expect(files.matches).not.toContain("const value");
  });

  it("file_write refuses content carrying a NUL rather than writing a corrupt file", async () => {
    const result = (await call("file_write", { path: "bad.bin", content: "ok\u{0}bad" })) as { ok: boolean; error: string };
    expect(result.ok).toBe(false);
    expect(result.error).toContain("NUL character");
    expect(() => statSync(join(root, "bad.bin"))).toThrow();
  });
});
