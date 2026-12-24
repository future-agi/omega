/** `fileMutationGuard`: a host check run under the file's lock that can refuse `file_write` and `edit_file`. */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCoreAgentToolkit } from "./baseline-bash-tools.js";
import { withSandboxFileLock, type FileMutationGuardCall } from "./file-mutation-queue.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(guard: (call: FileMutationGuardCall) => Promise<string | undefined>) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-file-mutation-guard-"));
  roots.push(root);
  const sandbox = new LocalSandbox({ mode: "local", root });
  const tools = createCoreAgentToolkit({ fileMutationGuard: guard });
  const tool = (name: string): ToolDefinition =>
    tools.find((candidate) => candidate.name === name)!;
  const run = async (name: string, input: JsonObject) =>
    (await tool(name).execute(input, {
      sandbox,
      toolCallId: "call-7",
    } as ToolExecutionContext)) as JsonObject;
  return { root, sandbox, run };
}

describe("fileMutationGuard", () => {
  it("refuses file_write when the guard returns a reason, and the file is left as it was", async () => {
    const calls: FileMutationGuardCall[] = [];
    const { root, run } = await setup(async (call) => {
      calls.push(call);
      return "notes.txt changed since you approved this edit";
    });
    await writeFile(path.join(root, "notes.txt"), "mine\n");
    const result = await run("file_write", { path: "notes.txt", content: "theirs\n" });
    expect(result).toMatchObject({
      ok: false,
      error: "notes.txt changed since you approved this edit",
    });
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("mine\n");
    expect(calls).toEqual([{ toolName: "file_write", path: "notes.txt", toolCallId: "call-7" }]);
  });

  it("refuses edit_file when the guard returns a reason", async () => {
    const { root, run } = await setup(async () => "changed");
    await writeFile(path.join(root, "cfg.txt"), "debug = false\n");
    const result = await run("edit_file", {
      path: "cfg.txt",
      oldString: "false",
      newString: "true",
    });
    expect(result).toMatchObject({ ok: false, error: "changed" });
    expect(await readFile(path.join(root, "cfg.txt"), "utf8")).toBe("debug = false\n");
  });

  it("writes when the guard returns nothing", async () => {
    const { root, run } = await setup(async () => undefined);
    await writeFile(path.join(root, "cfg.txt"), "debug = false\n");
    expect(
      await run("edit_file", { path: "cfg.txt", oldString: "false", newString: "true" }),
    ).toMatchObject({ ok: true });
    expect(await run("file_write", { path: "new.txt", content: "x\n" })).toMatchObject({
      path: "new.txt",
    });
    expect(await readFile(path.join(root, "cfg.txt"), "utf8")).toBe("debug = true\n");
    expect(await readFile(path.join(root, "new.txt"), "utf8")).toBe("x\n");
  });

  it("runs under the file's lock: a concurrent locked writer waits until the guarded write is done", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inGuard = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { root, sandbox, run } = await setup(async () => {
      entered();
      await gate;
      return undefined;
    });
    await writeFile(path.join(root, "a.txt"), "0\n");
    const write = run("file_write", { path: "a.txt", content: "tool\n" });
    await inGuard;
    const other = withSandboxFileLock(sandbox, "a.txt", async () =>
      writeFile(path.join(root, "a.txt"), "other\n"),
    );
    release();
    await Promise.all([write, other]);
    expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("other\n");
  });
});
