import { describe, expect, it } from "vitest";
import { registerBaselineBashTools } from "./baseline-bash-tools.js";
import { FILE_READ_MAX_BYTES } from "./personal-tools.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const editTool = () => registerBaselineBashTools(undefined, {
  permissionEnforcement: false, allowNetwork: false,
}).get("edit_file")!;

// Deterministic adapters exercise the registered tool, not a live remote backend.
function fixture(initial = "old", persist = (_path: string, content: string) => Buffer.from(content)) {
  let bytes: Uint8Array = Buffer.from(initial);
  const reads: Array<{ path: string; limit: number | undefined }> = [];
  const writes: Array<{ path: string; content: string }> = [];
  let textReads = 0;
  const sandbox = {
    mode: "local" as const,
    readFile: async () => { textReads++; return Buffer.from(bytes).toString("utf8"); },
    readFileBytes: async (path: string, limit?: number) => {
      reads.push({ path, limit });
      return bytes.slice(0, limit);
    },
    writeFile: async (path: string, content: string) => {
      writes.push({ path, content });
      bytes = persist(path, content);
    },
  };
  const tool = editTool();
  return {
    sandbox, reads, writes, bytes: () => bytes, textReads: () => textReads,
    run: (input: JsonObject = { oldString: "old", newString: "new" }) =>
      tool.execute({ path: "readback.txt", ...input }, { sandbox } as unknown as ToolExecutionContext),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("edit_file persisted-byte verification", () => {
  it.each(["truncation", "wrong key", "acknowledged no-op"] as const)(
    "reports mismatch after %s without a repair write or intended diff",
    async (failure) => {
      const otherFiles = new Map<string, Buffer>();
      const f = fixture("old", (path, content) => {
        if (failure === "truncation") return Buffer.from(content).subarray(0, 2);
        if (failure === "wrong key") otherFiles.set(`${path}.other`, Buffer.from(content));
        return Buffer.from("old");
      });
      const result = await f.run();
      expect(result).toMatchObject({ ok: false, verification: { status: "mismatch" } });
      expect(result).not.toHaveProperty("evidence");
      expect(result).not.toHaveProperty("diff");
      expect(f.writes).toEqual([{ path: "readback.txt", content: "new" }]);
      expect(f.reads).toEqual([
        { path: "readback.txt", limit: FILE_READ_MAX_BYTES + 1 },
        { path: "readback.txt", limit: 4 },
      ]);
      expect(f.textReads()).toBe(0);
      expect(f.bytes()).toEqual(Buffer.from(failure === "truncation" ? "ne" : "old"));
      expect(otherFiles.size).toBe(failure === "wrong key" ? 1 : 0);
    },
  );

  it.each([
    ["ordinary text", "old", "old", "new", "new"],
    ["Unicode, BOM and untouched line endings", "﻿é😀\r\nold\nx\ry\r\n", "old", "Ω", "﻿é😀\r\nΩ\nx\ry\r\n"],
    ["an empty result", "old", "old", "", ""],
  ] as const)("verifies %s with exact UTF-8 bytes", async (_label, initial, oldString, newString, expected) => {
    const f = fixture(initial);
    const result = await f.run({ oldString, newString });
    expect(result).toMatchObject({ ok: true, verification: { status: "verified" }, replacements: 1 });
    expect(f.bytes()).toEqual(Buffer.from(expected, "utf8"));
    expect(f.writes).toEqual([{ path: "readback.txt", content: expected }]);
    expect(f.reads.map(({ limit }) => limit)).toEqual([FILE_READ_MAX_BYTES + 1, Buffer.byteLength(expected, "utf8") + 1]);
    expect(f.textReads()).toBe(0);
  });

  it("rejects a longer persisted matching prefix using the one-byte sentinel", async () => {
    const f = fixture("old", (_path, content) => Buffer.from(`${content}suffix`));
    expect(await f.run()).toMatchObject({ ok: false, verification: { status: "mismatch" } });
    expect(f.reads.map(({ limit }) => limit)).toEqual([FILE_READ_MAX_BYTES + 1, 4]);
    expect(f.bytes()).toEqual(Buffer.from("newsuffix"));
    expect(f.writes).toHaveLength(1);
  });

  it("compares raw bytes rather than normalized or replacement-decoded text", async () => {
    // These invalid bytes decode to the intended U+FFFD but do not encode it.
    const f = fixture("old", () => Buffer.from([0xf0, 0x9f, 0x92]));
    expect(await f.run({ oldString: "old", newString: "�" })).toMatchObject({
      ok: false, verification: { status: "mismatch" },
    });
    expect(f.reads.map(({ limit }) => limit)).toEqual([FILE_READ_MAX_BYTES + 1, 4]);
    expect(f.writes).toHaveLength(1);
  });

  it("keeps text-only acknowledgement compatible but explicitly unavailable without another text read", async () => {
    let reads = 0;
    const writes: string[] = [];
    const sandbox = {
      mode: "docker", readFile: async () => { reads++; return "old"; },
      writeFile: async (_path: string, content: string) => { writes.push(content); },
    };
    const result = await editTool().execute({ path: "text-only.txt", oldString: "old", newString: "new" },
      { sandbox } as unknown as ToolExecutionContext);
    expect(result).toMatchObject({ ok: true, verification: { status: "unavailable", reason: "bounded_read_unavailable" } });
    expect(reads).toBe(1);
    expect(writes).toEqual(["new"]);
  });

  it("reports a failed readback as unavailable without leaking its error or falling back to text", async () => {
    const f = fixture();
    const read = f.sandbox.readFileBytes;
    f.sandbox.readFileBytes = async (path, limit) => {
      const bytes = await read(path, limit);
      if (f.writes.length > 0) throw new Error("private adapter detail: do not echo");
      return bytes;
    };
    const result = await f.run();
    expect(result).toMatchObject({ ok: true, verification: { status: "unavailable", reason: "readback_failed" } });
    expect(JSON.stringify(result)).not.toContain("private adapter detail");
    expect(f.reads.map(({ limit }) => limit)).toEqual([FILE_READ_MAX_BYTES + 1, 4]);
    expect(f.textReads()).toBe(0);
    expect(f.writes).toHaveLength(1);
  });

  it.each([0, 1])("reports unavailable when intended bytes plus the sentinel exceed the ceiling by %s", async (extra) => {
    // Multi-byte content makes a character-count admission incorrect.
    const content = `${"é".repeat(Math.floor(FILE_READ_MAX_BYTES / 2))}${"x".repeat(FILE_READ_MAX_BYTES % 2 + extra)}`;
    const f = fixture();
    expect(await f.run({ oldString: "old", newString: content })).toMatchObject({
      ok: true, verification: { status: "unavailable", reason: "byte_limit" },
    });
    expect(f.writes).toHaveLength(1);
    expect(f.reads).toEqual([{ path: "readback.txt", limit: FILE_READ_MAX_BYTES + 1 }]);
    expect(f.textReads()).toBe(0);
  });

  it("preserves newer external content and reports mismatch without retry or rollback", async () => {
    const f = fixture("old", () => Buffer.from("newer external content"));
    const result = await f.run();
    expect(result).toMatchObject({ ok: false, verification: { status: "mismatch" } });
    expect(result).not.toHaveProperty("evidence");
    expect(JSON.stringify(result)).not.toContain("newer external content");
    expect(f.bytes()).toEqual(Buffer.from("newer external content"));
    expect(f.writes).toEqual([{ path: "readback.txt", content: "new" }]);
  });

  it("holds the existing lock through readback before a second cooperative edit can read", async () => {
    const enteredCheck = deferred(), releaseCheck = deferred(), secondKey = deferred();
    const events: string[] = [];
    let bytes = Buffer.from("a b"), reads = 0, writes = 0, keys = 0;
    const sandbox = {
      mode: "local",
      realPath: async () => { if (++keys === 2) secondKey.resolve(); return "/readback-lock.txt"; },
      readFile: async () => { throw new Error("unexpected text read"); },
      readFileBytes: async (_path: string, limit?: number) => {
        const read = ++reads;
        events.push(`read-${read}`);
        if (read === 2) {
          enteredCheck.resolve();
          await releaseCheck.promise;
          events.push("check-released");
        }
        return bytes.subarray(0, limit);
      },
      writeFile: async (_path: string, content: string) => {
        writes++; bytes = Buffer.from(content); events.push(`write-${writes}`);
      },
    };
    const tool = editTool(), context = { sandbox } as unknown as ToolExecutionContext;
    const first = Promise.resolve(tool.execute({ path: "readback-lock.txt", oldString: "a", newString: "A" }, context));
    let second: ReturnType<typeof tool.execute> | undefined;
    try {
      // Baseline settles without checking: fail by assertion, not a timeout on an unfulfilled barrier.
      expect(await Promise.race([enteredCheck.promise.then(() => "checking"), first.then(() => "settled")])).toBe("checking");
      second = tool.execute({ path: "./readback-lock.txt", oldString: "b", newString: "B" }, context);
      await secondKey.promise;
      // Drain key-resolution continuations; no timer or wall-clock sleep is involved.
      await Promise.resolve();
      await Promise.resolve();
      expect([reads, writes]).toEqual([2, 1]);
      releaseCheck.resolve();
      expect(await first).toMatchObject({ ok: true, verification: { status: "verified" } });
      expect(await second).toMatchObject({ ok: true, verification: { status: "verified" } });
      expect(events).toEqual(["read-1", "write-1", "read-2", "check-released", "read-3", "write-2", "read-4"]);
      expect(bytes).toEqual(Buffer.from("A B"));
    } finally {
      releaseCheck.resolve();
      await first;
      if (second) await second;
    }
  });
});
