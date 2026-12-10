// Writer: NOT_RUN. Adapted from dx5-file-edits and dx5-replace-all-review fixtures.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBaselineBashTools, createCoreAgentToolkit } from "./baseline-bash-tools.js";
import { FILE_READ_MAX_BYTES } from "./personal-tools.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const editTool = () => createBaselineBashTools({ permissionEnforcement: false, allowNetwork: false })
  .find((tool) => tool.name === "edit_file")!;

async function fixture(bytes: Uint8Array | string) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "fw31-byte-edit-")));
  roots.push(root);
  const filename = path.join(root, "x.txt");
  await writeFile(filename, bytes);
  const sandbox = new LocalSandbox(root);
  const write = sandbox.writeFile.bind(sandbox);
  let writes = 0;
  sandbox.writeFile = async (file, content) => { writes++; await write(file, content); };
  const context = { sandbox } as ToolExecutionContext;
  const tool = editTool();
  return {
    filename, writes: () => writes,
    run: (args: JsonObject) => tool.execute({ path: "x.txt", ...args }, context)
  };
}

// TerminalBenchDockerExecSandbox's relevant shape: Docker mode, readFile/writeFile, no byte reader.
// This is a deterministic toolkit fixture, not a Docker/TB2 execution receipt.
function textOnlyFixture(content: string) {
  const reads: string[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  const context = { sandbox: {
    mode: "docker",
    readFile: async (file: string) => { reads.push(file); return content; },
    writeFile: async (file: string, updated: string) => { writes.push({ path: file, content: updated }); }
  } } as unknown as ToolExecutionContext;
  const tool = createCoreAgentToolkit({ permissionEnforcement: false, allowNetwork: false })
    .find((candidate) => candidate.name === "edit_file")!;
  return { reads, writes, run: (args: JsonObject) => tool.execute({ path: "/app/x.txt", ...args }, context) };
}

describe("edit_file byte admission through the shipped tool", () => {
  it("edits UTF-8 without normalizing untouched BOM, CRLF, LF or CR bytes", async () => {
    const f = await fixture("﻿é\r\nb\nc\rd\r\n");
    expect(await f.run({ oldString: "b", newString: "B" })).toMatchObject({ ok: true, replacements: 1 });
    expect(await readFile(f.filename)).toEqual(Buffer.from("﻿é\r\nB\nc\rd\r\n"));
    expect(f.writes()).toBe(1);
  });

  it.each([
    ["one invalid UTF-8 byte", Buffer.from([0x61, 0xff, 0x62])],
    ["Latin-1", Buffer.from([0x61, 0x20, 0x63, 0x61, 0x66, 0xe9])],
    ["UTF-16", Buffer.from([0xff, 0xfe, 0x61, 0x00])],
    ["a truncated UTF-8 scalar", Buffer.from([0x61, 0xe2, 0x82])],
    ["binary magic", Buffer.from([0xff, 0xd8, 0xff, 0x61])],
    ["a sparse NUL beyond the prefix sniff", Buffer.from(`${"p".repeat(8_001)}a\0`)]
  ] as const)("refuses %s before writing", async (_label, bytes) => {
    const f = await fixture(bytes);
    expect(await f.run({ oldString: "a", newString: "A", replaceAll: true })).toMatchObject({
      ok: false, error: expect.any(String)
    });
    expect(f.writes()).toBe(0);
    expect(await readFile(f.filename)).toEqual(bytes);
  });

  it("rejects an unsafe later replacement before any batch write", async () => {
    const bytes = Buffer.from("a\r\nb\nc\r\n");
    const f = await fixture(bytes);
    expect(await f.run({ edits: [
      { oldString: "a", newString: "A" },
      { oldString: "b", newString: "\ud800" }
    ] })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(f.writes()).toBe(0);
    expect(await readFile(f.filename)).toEqual(bytes);
  });

  it.each([
    ["ordinary LF", "a\nb\n", "A\nb\n"],
    ["BOM and Unicode", "﻿é😀\r\na\r\n", "﻿é😀\r\nA\r\n"],
    ["mixed endings", "﻿a\r\nb\nc\rd\r\n", "﻿A\r\nb\nc\rd\r\n"]
  ] as const)("restores text-only Docker toolkit edits for %s", async (_label, raw, updated) => {
    const f = textOnlyFixture(raw);
    expect(await f.run({ oldString: "a", newString: "A" })).toMatchObject({ ok: true, replacements: 1 });
    expect(f.reads).toEqual(["/app/x.txt"]);
    expect(f.writes).toEqual([{ path: "/app/x.txt", content: updated }]);
  });

  it.each([
    ["one decoded invalid byte", "a�"],
    ["binary-like decoded text", "a���"],
    ["U+FFFD beyond the prefix sniff", `${"p".repeat(8_001)}a�`],
    ["a NUL", "a\0"],
    ["a NUL beyond the prefix sniff", `${"p".repeat(8_001)}a\0`],
    ["an incomplete Unicode scalar", "a\ud800"]
  ] as const)("refuses text-only %s before writing", async (_label, raw) => {
    const f = textOnlyFixture(raw);
    expect(await f.run({ oldString: "a", newString: "A" })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(f.reads).toEqual(["/app/x.txt"]);
    expect(f.writes).toEqual([]);
  });

  it("checks the UTF-8 byte limit, not character count, after a text-only read", async () => {
    const raw = `a${"é".repeat(Math.ceil(FILE_READ_MAX_BYTES / 2))}`;
    expect(raw.length).toBeLessThan(FILE_READ_MAX_BYTES);
    const f = textOnlyFixture(raw);
    expect(await f.run({ oldString: "a", newString: "A" })).toMatchObject({
      ok: false, error: expect.stringContaining("byte limit")
    });
    expect(f.reads).toEqual(["/app/x.txt"]);
    expect(f.writes).toEqual([]);
  });

  it.each(["read-error", "invalid-utf8"] as const)("does not downgrade %s from a byte reader to a text read", async (failure) => {
    let stringReads = 0, writes = 0;
    const context = { sandbox: {
      mode: "docker",
      readFile: async () => { stringReads++; return "a"; },
      readFileBytes: async () => {
        if (failure === "read-error") throw new Error("byte read failed");
        return Buffer.from([0x61, 0xff]);
      },
      writeFile: async () => { writes++; }
    } } as unknown as ToolExecutionContext;
    expect(await editTool().execute({ path: "/app/x.txt", oldString: "a", newString: "A" }, context)).toMatchObject({
      ok: false, error: expect.any(String)
    });
    expect([stringReads, writes]).toEqual([0, 0]);
  });

  it("uses bounded bytes rather than the string reader", async () => {
    let stringReads = 0;
    const limits: Array<number | undefined> = [];
    const written: string[] = [];
    let persisted = Buffer.from("a");
    const context = { sandbox: {
      mode: "local",
      readFile: async () => { stringReads++; return "a"; },
      readFileBytes: async (_path: string, maxBytes?: number) => { limits.push(maxBytes); return persisted.subarray(0, maxBytes); },
      writeFile: async (_path: string, content: string) => { written.push(content); persisted = Buffer.from(content); }
    } } as unknown as ToolExecutionContext;
    expect(await editTool().execute({ path: "x", oldString: "a", newString: "A" }, context)).toMatchObject({ ok: true });
    expect(stringReads).toBe(0);
    expect(limits).toEqual([FILE_READ_MAX_BYTES + 1, 2]);
    expect(written).toEqual(["A"]);
  });

  it("refuses an over-limit byte read instead of writing a truncated file", async () => {
    let writes = 0;
    const context = { sandbox: {
      mode: "local",
      readFile: async () => "a",
      readFileBytes: async () => Buffer.alloc(FILE_READ_MAX_BYTES + 1, 0x61),
      writeFile: async () => { writes++; }
    } } as unknown as ToolExecutionContext;
    expect(await editTool().execute({ path: "x", oldString: "a", newString: "A" }, context)).toMatchObject({
      ok: false, error: expect.stringContaining("byte limit")
    });
    expect(writes).toBe(0);
  });

  it("compatibility: admits valid Unicode including a literal U+FFFD without rewriting it", async () => {
    const f = await fixture("﻿é\u{1F600}�\r\na\r\n");
    expect(await f.run({ oldString: "a", newString: "Ω" })).toMatchObject({ ok: true });
    expect(await readFile(f.filename)).toEqual(Buffer.from("﻿é\u{1F600}�\r\nΩ\r\n"));
  });
});

describe("edit_file splice boundary safety", () => {
  it("compatibility: writes two logical newlines, not a merged CRLF", async () => {
    const f = await fixture("head\rbody\n");
    expect(await f.run({ oldString: "head\rbody", newString: "changed\n" })).toMatchObject({ ok: true, replacements: 1 });
    const updated = await readFile(f.filename, "utf8");
    expect(updated.replace(/\r\n|\r/gu, "\n")).toBe("changed\n\n");
    expect(updated.endsWith("\n\n")).toBe(true);
    expect(f.writes()).toBe(1);
  });

  it("keeps untouched prefix CR bytes separate from replacement newlines", async () => {
    const f = await fixture("keep\rbody\n");
    expect(await f.run({ oldString: "body", newString: "\nchanged" })).toMatchObject({ ok: true });
    expect(await readFile(f.filename)).toEqual(Buffer.from("keep\r\r\nchanged\n"));
  });

  it("preserves blank lines between independently planned adjacent edits", async () => {
    const f = await fixture("head\rmiddleleft\nright");
    expect(await f.run({ edits: [
      { oldString: "head\rmiddle", newString: "changed\n" },
      { oldString: "left\nright", newString: "\nlast" }
    ] })).toMatchObject({ ok: true, replacements: 2 });
    expect((await readFile(f.filename, "utf8")).replace(/\r\n|\r/gu, "\n")).toBe("changed\n\nlast");
    expect(f.writes()).toBe(1);
  });

  it("refuses the whole batch when deletion would merge untouched terminators", async () => {
    const bytes = Buffer.from("first\nhead\rremove\nend");
    const f = await fixture(bytes);
    expect(await f.run({ edits: [
      { oldString: "first", newString: "FIRST" },
      { oldString: "remove", newString: "" }
    ] })).toMatchObject({ ok: false, error: expect.stringContaining("splice boundary") });
    expect(f.writes()).toBe(0);
    expect(await readFile(f.filename)).toEqual(bytes);
  });
});

describe("edit_file retains replaceAll and atomic-overlap controls", () => {
  it.each([
    ["repeated letters", "aaaa", "aa", "b", "bb"],
    ["repeated newlines", "start\n\n\n\nend\n", "\n\n", "\n", "start\n\nend\n"]
  ] as const)("compatibility: left-to-right disjoint %s", async (_label, raw, oldString, newString, updated) => {
    const f = await fixture(raw);
    expect(await f.run({ oldString, newString, replaceAll: true })).toMatchObject({ ok: true, replacements: 2 });
    expect(await readFile(f.filename, "utf8")).toBe(updated);
  });

  it("compatibility: cross-edit overlaps still leave the original file intact", async () => {
    const f = await fixture("aaaa");
    expect(await f.run({ edits: [
      { oldString: "aa", newString: "b", replaceAll: true },
      { oldString: "aaa", newString: "c", replaceAll: true }
    ] })).toMatchObject({ ok: false, error: expect.stringContaining("overlap") });
    expect(f.writes()).toBe(0);
    expect(await readFile(f.filename, "utf8")).toBe("aaaa");
  });
});
