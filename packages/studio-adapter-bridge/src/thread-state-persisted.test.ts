// A thread's state file that exists but cannot be read, or is not a state of this entry, is never "no state": reading
// it surfaces a named error and a write refuses, leaving the file's bytes as they were. Only a missing file is absent.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const denied = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: unknown, ...rest: unknown[]) => {
    if (typeof file === "string" && denied.has(file)) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
    return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

const thread = await import("./thread-state.js");
const { BridgeThreadStore, threadFileOf } = thread;

const roots: string[] = [];
afterEach(() => {
  denied.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = (): string => { const root = mkdtempSync(path.join(tmpdir(), "bridge-state-error-")); roots.push(root); return root; };
const next = { state: "replay" as const, previous: null, history: [{ role: "user" as const, content: "new" }] };

function persistedErrorClass(): new (...args: never[]) => Error {
  const value = (thread as Record<string, unknown>)["BridgeThreadStateError"];
  expect(value, "BridgeThreadStateError must be exported").toBeTypeOf("function");
  return value as new (...args: never[]) => Error;
}

function place(root: string, content: string): string {
  const file = threadFileOf(root, "echo", "t");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

const valid = { schema: "omega-bridge-thread/1", entryId: "echo", revision: 4, state: "replay", previous: null, history: [], updatedAt: "x" };
const CORRUPT: readonly (readonly [string, string])[] = [
  ["not JSON", "{not json"],
  ["empty", ""],
  ["null", "null"],
  ["an array", "[]"],
  ["another schema", JSON.stringify({ ...valid, schema: "omega-bridge-thread/0" })],
  ["another entry", JSON.stringify({ ...valid, entryId: "other" })],
  ["a bad revision", JSON.stringify({ ...valid, revision: -1 })],
  ["an unknown tier", JSON.stringify({ ...valid, state: "memory" })],
  ["a history that is not an array", JSON.stringify({ ...valid, history: { 0: { role: "user", content: "a" } } })],
  ["a history with a malformed turn", JSON.stringify({ ...valid, history: [{ role: "user", content: "a" }, { role: "system", content: "b" }] })]
];

describe("a thread's state file that is not a state", () => {
  it.each(CORRUPT)("BTS-CORRUPT-REFUSES: %s: read surfaces a named error and write at revision 0 refuses, keeping the bytes", (_label, content) => {
    const ErrorClass = persistedErrorClass();
    const root = scratch();
    const file = place(root, content);
    const store = new BridgeThreadStore(root, "echo");
    expect(() => store.read("t")).toThrow(ErrorClass);
    expect(() => store.write("t", 0, next)).toThrow(ErrorClass);
    expect(readFileSync(file, "utf8")).toBe(content);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("BTS-CORRUPT-REFUSES: the error says the state was kept and how to recover, without the data root's path", () => {
    const ErrorClass = persistedErrorClass();
    const root = scratch();
    place(root, "{not json");
    let caught: unknown;
    try { new BridgeThreadStore(root, "echo").read("t"); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ErrorClass);
    const message = (caught as Error).message;
    expect(message).toMatch(/not replaced/);
    expect(message).toMatch(/move it aside/);
    expect(message).not.toContain(root);
    expect((caught as Error).name).toBe("BridgeThreadStateError");
  });
});

describe("a thread's state file that cannot be read", () => {
  it("BTS-UNREADABLE-REFUSES: EACCES surfaces on read and write refuses, keeping the bytes", () => {
    const ErrorClass = persistedErrorClass();
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    store.write("t", 0, next);
    const file = threadFileOf(root, "echo", "t");
    const before = readFileSync(file, "utf8");
    denied.add(file);
    expect(() => store.read("t")).toThrow(ErrorClass);
    expect(() => store.write("t", 0, next)).toThrow(ErrorClass);
    expect(() => store.write("t", 1, next)).toThrow(ErrorClass);
    denied.clear();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(store.read("t")?.revision).toBe(1);
  });

  it("BTS-UNREADABLE-REFUSES: a directory where the file should be (EISDIR) surfaces too", () => {
    const ErrorClass = persistedErrorClass();
    const root = scratch();
    const file = threadFileOf(root, "echo", "t");
    mkdirSync(file, { recursive: true });
    const store = new BridgeThreadStore(root, "echo");
    expect(() => store.read("t")).toThrow(ErrorClass);
    expect(() => store.write("t", 0, next)).toThrow(ErrorClass);
  });
});

describe("a thread's state file that is a link to nothing", () => {
  it("BTS-DANGLING-REFUSES: a state file that is a link to a missing file is not absence: read surfaces, write refuses, the link stays", () => {
    const ErrorClass = persistedErrorClass();
    const root = scratch();
    const file = threadFileOf(root, "echo", "t");
    mkdirSync(path.dirname(file), { recursive: true });
    symlinkSync(path.join(root, "moved-volume", "t.json"), file);
    const store = new BridgeThreadStore(root, "echo");
    expect(() => store.read("t")).toThrow(ErrorClass);
    expect(() => store.write("t", 0, next)).toThrow(ErrorClass);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});

describe("a thread with no state file", () => {
  it("BTS-ENOENT-ABSENT: a missing file still reads as no state, and the first write is revision 1", () => {
    const root = scratch();
    const store = new BridgeThreadStore(root, "echo");
    expect(store.read("t")).toBeUndefined();
    expect(store.write("t", 0, next).revision).toBe(1);
  });

  it("BTS-COPY-UNCHANGED: copying a corrupt source is still a conflict and writes no target", () => {
    const root = scratch();
    place(root, "{not json");
    const store = new BridgeThreadStore(root, "echo");
    expect(() => store.copy("t", "copy")).toThrow(thread.BridgeThreadConflict);
    expect(existsSync(threadFileOf(root, "echo", "copy"))).toBe(false);
  });
});
