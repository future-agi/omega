/**
 * DRAFT, NOT RUN. Intended destination: packages/core/src/file-read-missing-path.test.ts.
 * Predicted RED: R1 real ENOENT, R2 NFC equivalence, R3 ambiguity/cap,
 * R4 insertion/deletion, R5 protected sibling filtering, R6 entry kinds,
 * R7 enumeration arguments; r2 adds R8 leaf error compatibility and R9 Unicode order.
 * C5 now requires the exact base error and no discovery for a missing parent.
 * C13-C16 cover unsupported adapters, disabled permission enforcement, unreadable
 * candidates and deadline expiry during candidate validation.
 *
 * Grounding (absolute pinned paths):
 * packages/core/src/personal-tools.ts:587-608
 * packages/core/src/sandbox.ts:1053-1176
 * packages/core/src/sandbox.ts:1271-1328
 * packages/core/src/sandbox.ts:6277-6307
 * packages/core/src/personal-tools-directory-read.test.ts:10-70
 * Study contract:
 * internal OSS harness study OSS-STUDY-PASS2-SUCCESS-r1.json:294-303
 *
 * Real temporary files exercise existing confinement/protected-path guards.
 * Date.now is fixed: no wall-clock waits, models, shell calls or network.
 * R2 stubs its listing and initial ENOENT. R9 stubs raw directory enumeration,
 * retaining the real bounded-list comparator and candidate checks, to avoid
 * dependence on the host filesystem's Unicode normalization behavior.
 */
import { constants as fsConstants, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, type Dir } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCorePersonalTools, type CorePersonalToolOptions } from "./personal-tools.js";
import { InMemoryPermissionStore, PermissionController } from "./permissions.js";
import { LocalSandbox } from "./sandbox.js";
import type { Sandbox, SandboxBoundedDirectoryListing, ToolExecutionContext } from "./types.js";

// Expose writable spy targets while leaving all filesystem operations real by default.
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>()
}));

let root: string;
let outside: string | undefined;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "read-path-draft-"));
  vi.spyOn(Date, "now").mockReturnValue(1_000);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  if (outside !== undefined) rmSync(outside, { recursive: true, force: true });
  outside = undefined;
});

function missing(): Error & { code: string } {
  return Object.assign(new Error("ENOENT: missing requested source"), { code: "ENOENT" });
}

function listing(names: readonly string[]): SandboxBoundedDirectoryListing {
  return {
    entries: names.map((name) => ({ name, kind: "file" as const })),
    complete: true,
    truncated: false,
    totalEntries: names.length,
    enumeratedEntries: names.length
  };
}

function fixture(names: readonly string[], forbiddenPaths: readonly string[] = []) {
  mkdirSync(path.join(root, "src"), { recursive: true });
  for (const name of names) writeFileSync(path.join(root, "src", name), "safe fixture\n");
  const onViolation = vi.fn();
  const sandbox = new LocalSandbox({
    mode: "local", root,
    antiLeak: { forbiddenPaths, onViolation }
  });
  const enumerate = vi.spyOn(sandbox, "listEntriesBounded");
  const bytes = vi.spyOn(sandbox, "readFileBytes");
  const unboundedRead = vi.spyOn(sandbox, "readFile");
  const write = vi.spyOn(sandbox, "writeFile");
  return { sandbox, enumerate, bytes, unboundedRead, write, onViolation };
}

async function read(
  sandbox: Sandbox,
  filePath: string,
  options: CorePersonalToolOptions = {},
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const tool = createCorePersonalTools(options).find((entry) => entry.name === "file_read");
  if (tool === undefined) throw new Error("file_read is not registered");
  return await tool.execute({ path: filePath }, { sandbox, signal } as ToolExecutionContext) as Record<string, unknown>;
}

function expectSuggestions(result: Record<string, unknown>, requested: string, suggestions: string[]) {
  expect(result).toMatchObject({ path: requested, ok: false, notFound: true, suggestions });
  expect(result).not.toHaveProperty("content");
  expect(String(result.error)).toContain("unverified");
  expect(String(result.error)).toContain("new file_read call");
  expect(result.evidence).toEqual({ path: requested });
}

describe("missing read path suggestions: predicted RED", () => {
  it("R1 suggests a typo sibling after a real missing-path read without retrying it", async () => {
    const f = fixture(["report.ts"]);
    const result = await read(f.sandbox, "src/repott.ts");
    expectSuggestions(result, "src/repott.ts", ["src/report.ts"]);
    expect(f.bytes).toHaveBeenCalledTimes(1);
    expect(f.bytes).toHaveBeenCalledWith("src/repott.ts", expect.any(Number));
    expect(f.enumerate).toHaveBeenCalledTimes(1);
    expect(f.unboundedRead).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it("R2 suggests a unique NFC-equivalent name but does not silently reread it", async () => {
    const f = fixture(["café.ts"]);
    f.bytes.mockRejectedValueOnce(missing());
    f.enumerate.mockResolvedValueOnce(listing(["café.ts"]));
    const requested = "src/café.ts";
    expectSuggestions(await read(f.sandbox, requested), requested, ["src/café.ts"]);
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("R3 returns at most three ambiguous siblings, never content or a unique selection", async () => {
    const f = fixture(["cat.ts", "cot.ts", "cut.ts", "cyt.ts"]);
    const result = await read(f.sandbox, "src/cit.ts");
    expectSuggestions(result, "src/cit.ts", ["src/cat.ts", "src/cot.ts", "src/cut.ts"]);
    expect(result).not.toHaveProperty("selectedPath");
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it.each(["repot.ts", "repoort.ts"])("R4 accepts one insertion/deletion typo: %s", async (name) => {
    const f = fixture(["report.ts"]);
    expectSuggestions(await read(f.sandbox, `src/${name}`), `src/${name}`, ["src/report.ts"]);
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("R5 filters a protected sibling without returning its name or logging its rejected probe", async () => {
    const f = fixture(["cat.ts", "cot.ts"], ["src/cat.ts"]);
    const result = await read(f.sandbox, "src/cit.ts");
    expectSuggestions(result, "src/cit.ts", ["src/cot.ts"]);
    expect(JSON.stringify(result)).not.toContain("cat.ts");
    expect(f.onViolation).not.toHaveBeenCalled();
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("R6 skips directory and symlink siblings even when their names are similar", async () => {
    const f = fixture(["cot.ts"]);
    mkdirSync(path.join(root, "src", "cat.ts"));
    symlinkSync("cot.ts", path.join(root, "src", "cut.ts"));
    expectSuggestions(await read(f.sandbox, "src/cit.ts"), "src/cit.ts", ["src/cot.ts"]);
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("R7 asks only the immediate parent for bounded names, with no metadata reads", async () => {
    const f = fixture(["report.ts"]);
    await read(f.sandbox, "src/repott.ts");
    expect(f.enumerate).toHaveBeenCalledTimes(1);
    expect(f.enumerate).toHaveBeenCalledWith("src", {
      maxEntries: 64, maxFileMetadataEntries: 0, deadlineAtMs: 1_100
    });
  });

  it("R8 a missing leaf with no suggestions rethrows the base message with own ENOENT", async () => {
    const f = fixture([]);
    const result = read(f.sandbox, "src/repott.ts");
    await expect(result).rejects.toMatchObject({
      message: `No such file or directory: ${path.resolve(root, "src/repott.ts")}`
    });
    const original = await f.bytes.mock.results[0]!.value.catch((error: unknown) => error);
    expect(Object.getOwnPropertyDescriptor(original, "code")?.value).toBe("ENOENT");
    await expect(result).rejects.toBe(original);
    expect(f.enumerate).toHaveBeenCalledTimes(1);
    expect(f.bytes).toHaveBeenCalledTimes(1);
    expect(f.unboundedRead).not.toHaveBeenCalled();
  });

  it("R9 NFC-equivalent names have the same suggestion order in both enumeration orders", async () => {
    const nfc = "café.ts";
    const nfd = "café.ts";
    const f = fixture([nfc, nfd]);
    const opendir = vi.spyOn(fsPromises, "opendir");
    for (const names of [[nfc, nfd], [nfd, nfc]]) {
      opendir.mockResolvedValueOnce({
        async *[Symbol.asyncIterator]() {
          for (const name of names) {
            yield {
              name,
              isDirectory: () => false,
              isSymbolicLink: () => false,
              isFile: () => true
            };
          }
        },
        close: vi.fn().mockResolvedValue(undefined)
      } as unknown as Dir);
      expectSuggestions(await read(f.sandbox, "src/cafè.ts"), "src/cafè.ts", [
        `src/${nfd}`, `src/${nfc}`
      ]);
    }
    expect(opendir).toHaveBeenCalledTimes(2);
    expect(f.enumerate).toHaveBeenCalledTimes(2);
    expect(f.bytes).toHaveBeenCalledTimes(2);
    expect(f.unboundedRead).not.toHaveBeenCalled();
  });
});

describe("missing read path suggestions: nonregression controls", () => {
  it("C1 preserves ordinary successful text reads without listing", async () => {
    const f = fixture(["report.ts"]);
    const result = await read(f.sandbox, "src/report.ts");
    expect(result.content).toContain("safe fixture");
    expect(result.ok).not.toBe(false);
    expect(f.enumerate).not.toHaveBeenCalled();
  });

  it("C2 preserves directory guidance without listing", async () => {
    const f = fixture([]);
    f.bytes.mockRejectedValueOnce(Object.assign(new Error("EISDIR: directory"), { code: "EISDIR" }));
    expect(await read(f.sandbox, "src")).toMatchObject({ ok: false, isDirectory: true });
    expect(f.enumerate).not.toHaveBeenCalled();
  });

  it.each(["EACCES", "EPERM", "EIO"])("C3 preserves %s without listing or guessed reads", async (code) => {
    const f = fixture(["report.ts"]);
    const error = Object.assign(new Error("operation refused"), { code });
    f.bytes.mockRejectedValueOnce(error);
    await expect(read(f.sandbox, "src/repott.ts")).rejects.toBe(error);
    expect(f.enumerate).not.toHaveBeenCalled();
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("C4 does not classify message-only or inherited ENOENT (inherited=%s)", async (inherited) => {
    const f = fixture(["report.ts"]);
    const error = new Error("ENOENT: permission denied by an adapter");
    if (inherited) Object.setPrototypeOf(error, Object.assign(Object.create(Error.prototype), { code: "ENOENT" }));
    f.bytes.mockRejectedValueOnce(error);
    await expect(read(f.sandbox, "src/repott.ts")).rejects.toBe(error);
    expect(f.enumerate).not.toHaveBeenCalled();
  });

  it("C5 a missing parent preserves the exact code-less base error without enumeration", async () => {
    const f = fixture(["report.ts"]);
    const result = read(f.sandbox, "absent/repott.ts");
    await expect(result).rejects.toMatchObject({
      message: `No such file or directory: ${path.resolve(root, "absent/repott.ts")}`
    });
    const error = await result.catch((error: unknown) => error);
    expect(Object.prototype.hasOwnProperty.call(error, "code")).toBe(false);
    expect(f.enumerate).not.toHaveBeenCalled();
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("C6 a protected requested path fails before any sibling listing", async () => {
    const f = fixture(["report.ts"], ["src/repott.ts"]);
    await expect(read(f.sandbox, "src/repott.ts")).rejects.toThrow(/protected path/iu);
    expect(f.enumerate).not.toHaveBeenCalled();
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it.each(["lexical", "symlink"])("C7 an escaping %s path causes no sibling listing", async (kind) => {
    const f = fixture([]);
    outside = mkdtempSync(path.join(tmpdir(), "read-path-outside-"));
    writeFileSync(path.join(outside, "report.ts"), "outside fixture\n");
    symlinkSync(outside, path.join(root, "src", "escape"));
    const requested = kind === "lexical" ? path.join(outside, "repott.ts") : "src/escape/repott.ts";
    await expect(read(f.sandbox, requested)).rejects.toThrow();
    expect(f.enumerate).not.toHaveBeenCalled();
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("R10 a missing leaf under an escaping symlink is an escape error, never a missing-leaf ENOENT", async () => {
    const f = fixture([]);
    outside = mkdtempSync(path.join(tmpdir(), "read-path-outside-"));
    writeFileSync(path.join(outside, "report.ts"), "outside fixture\n");
    symlinkSync(outside, path.join(root, "src", "escape"));
    const result = read(f.sandbox, "src/escape/repott.ts");
    await expect(result).rejects.toThrow(/escapes root/iu);
    const error = await result.catch((error: unknown) => error);
    expect(Object.prototype.hasOwnProperty.call(error, "code")).toBe(false);
    expect(f.enumerate).not.toHaveBeenCalled();
  });

  it("C17 suggestReadPaths itself refuses an escaping symlink parent before any listing", async () => {
    const f = fixture([]);
    outside = mkdtempSync(path.join(tmpdir(), "read-path-outside-"));
    writeFileSync(path.join(outside, "report.ts"), "outside fixture\n");
    symlinkSync(outside, path.join(root, "src", "escape"));
    await expect(f.sandbox.suggestReadPaths("src/escape/repott.ts")).rejects.toThrow(/escapes root/iu);
    expect(f.enumerate).not.toHaveBeenCalled();
  });

  it("C8 does not broaden a permission-controller tool into implicit parent discovery", async () => {
    const f = fixture(["report.ts"]);
    const error = missing();
    f.bytes.mockRejectedValueOnce(error);
    const permissionController = new PermissionController(new InMemoryPermissionStore());
    await expect(read(f.sandbox, "src/repott.ts", { permissionController })).rejects.toBe(error);
    expect(f.enumerate).not.toHaveBeenCalled();
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("C9 adapters without the optional capability preserve the original error", async () => {
    const error = missing();
    const readFileBytes = vi.fn().mockRejectedValue(error);
    const sandbox = { readFileBytes } as unknown as Sandbox;
    await expect(read(sandbox, "src/repott.ts")).rejects.toBe(error);
    expect(readFileBytes).toHaveBeenCalledTimes(1);
  });

  it("C10 hides parent-list denial and does not substitute it for the original read error", async () => {
    const f = fixture(["report.ts"]);
    const original = missing();
    f.bytes.mockRejectedValueOnce(original);
    f.enumerate.mockRejectedValueOnce(Object.assign(new Error("parent listing denied"), { code: "EACCES" }));
    await expect(read(f.sandbox, "src/repott.ts")).rejects.toBe(original);
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it.each(["empty", "incomplete", "expired", "entry-cap"])("C11 %s discovery preserves the missing read error", async (mode) => {
    const names = mode === "entry-cap"
      ? [...Array.from({ length: 64 }, (_, i) => `a${String(i).padStart(3, "0")}.ts`), "report.ts"]
      : mode === "empty" ? [] : ["report.ts"];
    const f = fixture(names);
    const original = missing();
    f.bytes.mockRejectedValueOnce(original);
    if (mode === "incomplete") {
      f.enumerate.mockResolvedValueOnce({ entries: [], complete: false, truncated: true, enumeratedEntries: 1, stopReason: "deadline" });
    } else if (mode === "expired") {
      f.enumerate.mockImplementationOnce(async () => {
        vi.mocked(Date.now).mockReturnValue(1_100);
        return listing(["report.ts"]);
      });
    }
    await expect(read(f.sandbox, "src/repott.ts")).rejects.toBe(original);
    expect(f.bytes).toHaveBeenCalledTimes(1);
    expect(f.unboundedRead).not.toHaveBeenCalled();
  });

  it.each(["before", "during"])("C12 cancellation %s recovery never returns suggestions", async (when) => {
    const error = missing();
    const controller = new AbortController();
    if (when === "before") controller.abort();
    const readFileBytes = vi.fn().mockRejectedValue(error);
    const suggestReadPaths = vi.fn(async () => {
      controller.abort();
      return ["src/report.ts"];
    });
    const sandbox = { readFileBytes, suggestReadPaths } as unknown as Sandbox;
    await expect(read(sandbox, "src/repott.ts", {}, controller.signal)).rejects.toBe(error);
    expect(readFileBytes).toHaveBeenCalledTimes(1);
    if (when === "before") expect(suggestReadPaths).not.toHaveBeenCalled();
  });

  it("C13 an adapter without suggestions keeps the real missing-leaf base message without recovery", async () => {
    const f = fixture([]);
    const sandbox = { readFileBytes: f.sandbox.readFileBytes.bind(f.sandbox) } as unknown as Sandbox;
    const result = read(sandbox, "src/repott.ts");
    await expect(result).rejects.toMatchObject({
      message: `No such file or directory: ${path.resolve(root, "src/repott.ts")}`
    });
    const original = await f.bytes.mock.results[0]!.value.catch((error: unknown) => error);
    await expect(result).rejects.toBe(original);
    expect(sandbox.suggestReadPaths).toBeUndefined();
    expect(f.enumerate).not.toHaveBeenCalled();
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("C14 a permission controller prevents discovery even when permissionEnforcement is false", async () => {
    const f = fixture(["report.ts"]);
    const original = missing();
    f.bytes.mockRejectedValueOnce(original);
    const permissionController = new PermissionController(new InMemoryPermissionStore());
    await expect(read(f.sandbox, "src/repott.ts", {
      permissionController, permissionEnforcement: false
    })).rejects.toBe(original);
    expect(f.enumerate).not.toHaveBeenCalled();
    expect(f.bytes).toHaveBeenCalledTimes(1);
  });

  it("C15 an unreadable candidate is excluded without reading its contents", async () => {
    const f = fixture(["cat.ts", "cot.ts"]);
    const access = vi.spyOn(fsPromises, "access").mockRejectedValueOnce(
      Object.assign(new Error("candidate is unreadable"), { code: "EACCES" })
    );
    expectSuggestions(await read(f.sandbox, "src/cit.ts"), "src/cit.ts", ["src/cot.ts"]);
    expect(access).toHaveBeenNthCalledWith(1, path.resolve(root, "src/cat.ts"), fsConstants.R_OK);
    expect(access).toHaveBeenNthCalledWith(2, path.resolve(root, "src/cot.ts"), fsConstants.R_OK);
    expect(f.bytes).toHaveBeenCalledTimes(1);
    expect(f.unboundedRead).not.toHaveBeenCalled();
    expect(f.onViolation).not.toHaveBeenCalled();
  });

  it("C16 deadline expiry during candidate validation rethrows the original read error", async () => {
    const f = fixture(["report.ts"]);
    const original = missing();
    f.bytes.mockRejectedValueOnce(original);
    const access = vi.spyOn(fsPromises, "access").mockImplementationOnce(async () => {
      vi.mocked(Date.now).mockReturnValue(1_100);
    });
    await expect(read(f.sandbox, "src/repott.ts")).rejects.toBe(original);
    expect(access).toHaveBeenCalledWith(path.resolve(root, "src/report.ts"), fsConstants.R_OK);
    expect(f.enumerate).toHaveBeenCalledTimes(1);
    expect(f.bytes).toHaveBeenCalledTimes(1);
    expect(f.unboundedRead).not.toHaveBeenCalled();
  });
});
