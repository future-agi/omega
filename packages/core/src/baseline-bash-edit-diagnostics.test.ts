// Tests-first port onto a8ff9d4b; runtime proof is deferred to the cloud.
// Predicted RED: R1-R10 (12 expanded cases); passing controls: C1-C7 (8 cases).
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBaselineBashTools, type BaselineBashToolOptions } from "./baseline-bash-tools.js";
import type { JsonObject, Sandbox, ToolExecutionContext } from "./types.js";

type Diagnostic = { line: number; message: string; origin: "existing" | "introduced" | "unknown" };
type Snapshot = Readonly<{ path: string; before: string; after: string; beforeSha256: string; afterSha256: string }>;
type Checker = (snapshot: Snapshot, signal?: AbortSignal) => Promise<readonly Diagnostic[]>;
// Local intersection keeps the test compilable on the base: RED must not be a missing exported type.
type Options = BaselineBashToolOptions & { readonly editDiagnostics?: Checker };
type Feedback = {
  path: string; beforeSha256: string; afterSha256: string; scope: string; hint: string;
  status: "available" | "unavailable"; items?: Diagnostic[]; omitted?: number; error?: string;
};
type EditResult = { ok: boolean; replacements?: number; edits?: number; error?: string; evidence?: JsonObject; editDiagnostics?: Feedback };
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
let fixtureIndex = 0;
function fixture(initial: string, checker?: Checker, signal?: AbortSignal) {
  const path = `rank8-${++fixtureIndex}.ts`;
  let text = initial;
  const readFileBytes = vi.fn(async (_path: string, maxBytes?: number) => Buffer.from(text, "utf8").subarray(0, maxBytes));
  const readFile = vi.fn(async () => text);
  const writeFile = vi.fn(async (_path: string, updated: string) => { text = updated; });
  const command = vi.fn(async () => { throw new Error("Commands are forbidden in this fixture"); });
  const sandbox: Sandbox = { mode: "local", readFileBytes, readFile, writeFile, run: command, listFiles: async () => [] };
  const options: Options = { permissionEnforcement: false, allowNetwork: false, ...(checker ? { editDiagnostics: checker } : {}) };
  const tool = createBaselineBashTools(options).find((candidate) => candidate.name === "edit_file")!;
  const context = { sandbox, ...(signal ? { signal } : {}) } as ToolExecutionContext;
  return {
    path, tool, readFileBytes, readFile, writeFile, command,
    text: () => text,
    externalWrite: (updated: string) => { text = updated; },
    run: async (args: JsonObject = { oldString: "old", newString: "new" }) =>
      await tool.execute({ path, ...args }, context) as unknown as EditResult,
  };
}
function expectUnavailable(result: EditResult) {
  expect(result.ok).toBe(true);
  expect(result.editDiagnostics).toMatchObject({
    status: "unavailable", scope: "snapshot-only", error: "Snapshot diagnostics unavailable; edit was written.",
  });
}
// With the base, tool completion wins this race and the assertion fails promptly instead of hanging.
async function expectCheckerEntered(entered: Promise<void>, pending: Promise<EditResult>) {
  expect(await Promise.race([entered.then(() => "entered"), pending.then(() => "finished")])).toBe("entered");
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("snapshot-bound edit diagnostics", () => {
  it("R1 transports exact frozen BOM/CRLF snapshots after one write and preserves the original diff", async () => {
    const before = "﻿const old = 1;\r\n// retained é\r\n";
    const after = "﻿const new = 1;\r\n// retained é\r\n";
    const seen: Snapshot[] = [];
    const checker: Checker = async (snapshot) => {
      seen.push(snapshot);
      expect(f.text()).toBe(after);
      expect(f.writeFile).toHaveBeenCalledTimes(1);
      return [{ line: 1, message: "example", origin: "unknown" }];
    };
    const f = fixture(before, checker);
    const result = await f.run();
    expect(seen).toHaveLength(1);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(seen[0]).toEqual({ path: f.path, before, after, beforeSha256: sha(before), afterSha256: sha(after) });
    expect(result).toMatchObject({ ok: true, replacements: 1, edits: 1 });
    expect(String(result.evidence?.diff)).toContain("const old = 1;");
    expect(String(result.evidence?.diff)).toContain("const new = 1;");
    expect(result.editDiagnostics).toMatchObject({
      path: f.path, beforeSha256: sha(before), afterSha256: sha(after), scope: "snapshot-only", status: "available",
    });
    expect(result.evidence).not.toHaveProperty("editDiagnostics");
    expect(f.text()).toBe(after);
    expect(f.readFileBytes).toHaveBeenCalledTimes(2);
    expect(f.readFile).not.toHaveBeenCalled();
    expect(f.command).not.toHaveBeenCalled();
  });

  it("R2 retains provider identity for a shifted old error and a newly undefined name", async () => {
    const before = "oldMissing();\nconst old = 1;\n";
    const after = "// inserted\noldMissing();\nnewMissing();\n";
    // This marker checker is deliberately semantic only for this fixture, not a general parser.
    const checker: Checker = async ({ before: prior, after: candidate }) =>
      candidate.split("\n").flatMap((line, index): Diagnostic[] => {
        const name = /\b(oldMissing|newMissing)\(\)/u.exec(line)?.[1];
        return name ? [{ line: index + 1, message: `Undefined ${name}`, origin: prior.includes(`${name}()`) ? "existing" : "introduced" }] : [];
      });
    const f = fixture(before, checker);
    const result = await f.run({ oldString: before, newString: after });
    expect(result.editDiagnostics?.items).toEqual([
      { line: 2, message: "Undefined oldMissing", origin: "existing" },
      { line: 3, message: "Undefined newMissing", origin: "introduced" },
    ]);
    expect(result.editDiagnostics?.afterSha256).toBe(sha(after));
  });

  it("R3 keeps a delayed verdict tied to the original snapshots after an external write", async () => {
    const entered = deferred<void>(), release = deferred<readonly Diagnostic[]>();
    const checker: Checker = (snapshot) => {
      expect(snapshot.after).toBe("new");
      entered.resolve(undefined);
      return release.promise;
    };
    const f = fixture("old", checker);
    const pending = f.run();
    try {
      await expectCheckerEntered(entered.promise, pending);
      f.externalWrite("later writer");
      release.resolve([{ line: 1, message: "for new only", origin: "introduced" }]);
      const result = await pending;
      expect(result.editDiagnostics).toMatchObject({ beforeSha256: sha("old"), afterSha256: sha("new"), scope: "snapshot-only" });
      expect(result.editDiagnostics?.hint).toMatch(/re-read.*afterSha256/u);
      expect(result.editDiagnostics?.afterSha256).not.toBe(sha(f.text()));
      expect(f.text()).toBe("later writer");
      expect(f.writeFile).toHaveBeenCalledTimes(1);
    } finally { release.resolve([]); await pending; }
  });

  it("R4 bounds rows and messages with truthful omission count", async () => {
    const checker: Checker = async () => Array.from({ length: 25 }, (): Diagnostic => ({ line: 1, message: "x".repeat(700), origin: "unknown" }));
    const result = await fixture("old", checker).run();
    expect(result.editDiagnostics?.items).toHaveLength(20);
    expect(result.editDiagnostics?.items?.every((item) => item.message.length === 500)).toBe(true);
    expect(result.editDiagnostics?.omitted).toBe(5);
  });

  it("R5 isolates asynchronous checker rejection and permits the next same-file edit", async () => {
    let calls = 0;
    const checker: Checker = async () => {
      if (++calls === 1) throw new Error("private checker detail");
      return [];
    };
    const f = fixture("old", checker);
    const first = await f.run();
    expectUnavailable(first);
    expect(JSON.stringify(first)).not.toContain("private checker detail");
    expect(f.text()).toBe("new");
    const second = await f.run({ oldString: "new", newString: "next" });
    expect(second.editDiagnostics).toMatchObject({ status: "available", items: [] });
    expect(calls).toBe(2);
    expect(f.writeFile).toHaveBeenCalledTimes(2);
  });

  it("R6 stops waiting at the diagnostic deadline, aborts the checker and clears its timer", async () => {
    vi.useFakeTimers();
    const entered = deferred<void>();
    let checkerSignal: AbortSignal | undefined;
    const checker: Checker = (_snapshot, signal) => {
      checkerSignal = signal;
      entered.resolve(undefined);
      return new Promise(() => {});
    };
    const f = fixture("old", checker), pending = f.run();
    await expectCheckerEntered(entered.promise, pending);
    await vi.advanceTimersByTimeAsync(1000);
    expectUnavailable(await pending);
    expect(f.text()).toBe("new");
    expect(checkerSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("R7 stops waiting on cancellation but keeps the committed-write result truthful", async () => {
    vi.useFakeTimers();
    const parent = new AbortController(), entered = deferred<void>();
    const removeListener = vi.spyOn(parent.signal, "removeEventListener");
    let checkerSignal: AbortSignal | undefined;
    const checker: Checker = (_snapshot, signal) => {
      checkerSignal = signal;
      entered.resolve(undefined);
      return new Promise(() => {});
    };
    const f = fixture("old", checker, parent.signal), pending = f.run();
    await expectCheckerEntered(entered.promise, pending);
    parent.abort();
    expectUnavailable(await pending);
    expect(f.text()).toBe("new");
    expect(checkerSignal?.aborted).toBe(true);
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { line: 0, message: "bad low line", origin: "unknown" },
    { line: 2, message: "bad high line", origin: "unknown" },
    { line: 1, message: "bad origin", origin: "guessed" },
  ])("R8 rejects a malformed retained row: $message", async (row) => {
    const checker: Checker = async () => [row as Diagnostic];
    const f = fixture("old", checker);
    expectUnavailable(await f.run());
    expect(f.text()).toBe("new");
    expect(f.writeFile).toHaveBeenCalledTimes(1);
  });

  it("R9 labels an empty batch as available, not a verification pass", async () => {
    const result = await fixture("old", async () => []).run();
    expect(result.editDiagnostics).toMatchObject({ status: "available", items: [], omitted: 0, scope: "snapshot-only" });
    expect(result.editDiagnostics).not.toHaveProperty("passed");
    expect(result.editDiagnostics).not.toHaveProperty("verified");
  });

  it("R10 C3-R8-001: a synchronous throw leaks no unhandled rejection and the next edit works", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const signals: Array<AbortSignal | undefined> = [];
    const parent = new AbortController();
    const removeListener = vi.spyOn(parent.signal, "removeEventListener");
    let calls = 0;
    // Intentionally NOT async: r1 creates two unobserved promises before this throw.
    const checker: Checker = (_snapshot, signal) => {
      signals.push(signal);
      if (++calls === 1) throw new Error("private synchronous checker detail");
      return Promise.resolve([]);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const f = fixture("old", checker, parent.signal);
      const first = await f.run();
      expectUnavailable(first);
      expect(f.text()).toBe("new");
      expect(f.writeFile).toHaveBeenCalledTimes(1);
      expect(signals[0]?.aborted).toBe(true);
      expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(JSON.stringify(first)).not.toContain("private synchronous checker detail");
      // Cross an event-loop turn; a microtask-only flush can miss Node's rejection notification.
      await nextTurn();
      await nextTurn();
      expect(unhandled).toEqual([]);
      const second = await f.run({ oldString: "new", newString: "next" });
      expect(second.editDiagnostics).toMatchObject({ status: "available", items: [], omitted: 0 });
      expect(f.text()).toBe("next");
      expect(calls).toBe(2);
      expect(signals[1]?.aborted).toBe(true);
      expect(f.writeFile).toHaveBeenCalledTimes(2);
      expect(f.command).not.toHaveBeenCalled();
      await nextTurn();
      expect(unhandled).toEqual([]);
    } finally {
      // Do not disable/remove runner handlers or replace process.emit; observe only this case.
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  it("C1 without a provider retains the original response and one-write behavior", async () => {
    const f = fixture("old");
    const result = await f.run();
    expect(result).toMatchObject({ ok: true, replacements: 1, edits: 1 });
    expect(result).not.toHaveProperty("editDiagnostics");
    expect(result).toMatchObject({ verification: { status: "verified" } });
    expect(f.text()).toBe("new");
    expect(f.writeFile).toHaveBeenCalledTimes(1);
    expect(f.readFileBytes).toHaveBeenCalledTimes(2);
    expect(f.command).not.toHaveBeenCalled();
  });

  it.each(["different", "old\nold"])("C2 rejects an absent or ambiguous anchor in %s without checking", async (before) => {
    const checker = vi.fn<Checker>(async () => []);
    const f = fixture(before, checker);
    expect(await f.run()).toMatchObject({ ok: false });
    expect(f.text()).toBe(before);
    expect(f.writeFile).not.toHaveBeenCalled();
    expect(checker).not.toHaveBeenCalled();
  });

  it("C3 rejects an invalid later batch edit without a partial write or checker call", async () => {
    const checker = vi.fn<Checker>(async () => []);
    const f = fixture("old\nkeep", checker);
    expect(await f.run({ edits: [
      { oldString: "old", newString: "new" },
      { oldString: "absent", newString: "changed" },
    ] })).toMatchObject({ ok: false });
    expect(f.text()).toBe("old\nkeep");
    expect(f.writeFile).not.toHaveBeenCalled();
    expect(checker).not.toHaveBeenCalled();
  });

  it("C4 preserves a byte-read failure without falling back, writing or checking", async () => {
    const checker = vi.fn<Checker>(async () => []);
    const f = fixture("old", checker);
    f.readFileBytes.mockRejectedValueOnce(new Error("byte read failed"));
    expect(await f.run()).toMatchObject({ ok: false, error: expect.stringContaining("could not read") });
    expect(f.readFile).not.toHaveBeenCalled();
    expect(f.writeFile).not.toHaveBeenCalled();
    expect(checker).not.toHaveBeenCalled();
  });

  it("C5 preserves write failure without emitting a checker verdict", async () => {
    const checker = vi.fn<Checker>(async () => []);
    const f = fixture("old", checker);
    f.writeFile.mockRejectedValueOnce(new Error("write failed"));
    await expect(f.run()).rejects.toThrow("write failed");
    expect(f.text()).toBe("old");
    expect(checker).not.toHaveBeenCalled();
  });

  it("C6 keeps the host-only option out of the model schema and preserves mutation annotations", () => {
    const f = fixture("old", async () => []);
    expect(f.tool.inputSchema.additionalProperties).toBe(false);
    expect(f.tool.inputSchema.properties).not.toHaveProperty("editDiagnostics");
    expect(f.tool.annotations).toMatchObject({ destructive: true, risk: "high", approval: { mode: "on-risk" } });
    expect(f.tool.annotations?.permissions).toEqual(expect.arrayContaining([expect.objectContaining({ id: "edit_file.fswrite" })]));
  });

  it("C7 still rejects custom-prototype options rather than losing inherited guards", () => {
    const options = Object.create({ editDiagnostics: async () => [] }) as Options;
    expect(() => createBaselineBashTools(options)).toThrow(TypeError);
  });
});
