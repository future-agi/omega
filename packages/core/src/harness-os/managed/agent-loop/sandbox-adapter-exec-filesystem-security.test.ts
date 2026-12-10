import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCorePersonalTools } from "../../../personal-tools.js";
import { createLocalSandboxProvider } from "../../../harness-os/sandbox/local-provider.js";
import { supportsSessionWorkspace } from "../../../harness-os/sandbox/session-workspace.js";
import type { SandboxCommandResult, SandboxRunCommand, ToolExecutionContext } from "../../../types.js";
import type { ManagedTaskExecutionContext } from "../types.js";
import { createExecWorkspaceFilesystem } from "./provider-filesystem.js";
import { createManagedRuntimeSandbox } from "./sandbox-adapter.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "omega-exec-files-security-")));
  roots.push(parent);
  const root = path.join(parent, "workspace");
  await mkdir(root);
  // This executes the actual production Python protocol in a disposable directory. It is not a
  // Docker/machine acceptance claim; the separate actual-provider witness owns that proof.
  const execute = vi.fn((command: SandboxRunCommand): Promise<SandboxCommandResult> => new Promise((resolve, reject) => {
    const child = execFile(command.command, command.args ?? [], {
      cwd: root, encoding: "utf8", timeout: Math.min(command.timeoutMs ?? 15_000, 15_000),
      maxBuffer: 48 * 1024 * 1024, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      ...(command.signal !== undefined ? { signal: command.signal } : {})
    }, (error, stdout, stderr) => {
      if (command.signal?.aborted) { reject(command.signal.reason); return; }
      resolve({ exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1,
        stdout, stderr, timedOut: error?.killed === true });
    });
    child.stdin?.end(command.stdin ?? "");
  }));
  const files = createExecWorkspaceFilesystem(root, execute);
  return { parent, root, execute, files };
}

describe("managed exec filesystem security boundary", () => {
  it("runs real file tools through explicit non-host-visible execution, preserving binary prefixes and overwrite", async () => {
    const f = await fixture();
    await writeFile(path.join(f.root, "source.txt"), "before\n");
    await writeFile(path.join(f.root, "bytes.bin"), Buffer.from([0xff, 0x00, 0x81, 0x42]));
    const ctx = { workspace: { id: "owned", rootDir: f.root }, sandbox: {
      kind: "container", supportsExecWorkspaceFilesystem: true,
      exec: async (_workspace: unknown, input: SandboxRunCommand) => f.execute(input)
    } } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx);
    const tools = createCorePersonalTools();
    const tool = (name: string) => tools.find(candidate => candidate.name === name)!;
    await expect(tool("file_read").execute({ path: "source.txt" }, { sandbox } as ToolExecutionContext))
      .resolves.toMatchObject({ content: "before\n", truncated: false });
    await mkdir(path.join(f.root, "directory"));
    await expect(tool("file_read").execute({ path: "directory" }, { sandbox } as ToolExecutionContext))
      .resolves.toMatchObject({ path: "directory", ok: false, isDirectory: true });
    expect([...await sandbox.readFileBytes!("bytes.bin", 3)]).toEqual([0xff, 0x00, 0x81]);
    await tool("file_write").execute({ path: "source.txt", content: "after\n" }, { sandbox } as ToolExecutionContext);
    expect(await readFile(path.join(f.root, "source.txt"), "utf8")).toBe("after\n");
    await expect(sandbox.listFiles(".")).resolves.toEqual(expect.arrayContaining(["source.txt", "bytes.bin"]));
    await sandbox.deleteFile!("bytes.bin");
    await expect(readFile(path.join(f.root, "bytes.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.execute.mock.calls.length).toBeGreaterThanOrEqual(6);
  });

  it("treats shell metacharacters as filename data and creates parents without evaluating names", async () => {
    const { root, files } = await fixture();
    const name = "nested/literal;$(touch SENTINEL).txt";
    await files.writeFile(name, "literal value");
    expect(await readFile(path.join(root, name), "utf8")).toBe("literal value");
    await expect(readFile(path.join(root, "SENTINEL"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never executes a workspace Python module while performing a read-only file operation", async () => {
    const { parent, root, files } = await fixture();
    const sentinel = path.join(parent, "outside-sentinel.txt");
    await writeFile(sentinel, "untouched"); await writeFile(path.join(root, "source.txt"), "expected bytes");
    await writeFile(path.join(root, "json.py"),
      `with open(${JSON.stringify(sentinel)}, "w") as stream: stream.write("workspace module executed")\nraise RuntimeError("untrusted workspace module loaded")\n`);
    // Observe both effects even when an import hijack corrupts the transport response.
    const result = await files.readFile("source.txt").then(value => ({ value }), error => ({ error }));
    expect(await readFile(sentinel, "utf8")).toBe("untouched");
    expect(result).toEqual({ value: "expected bytes" });
  });

  it("isolates the real task guardian imports while retaining ordinary user Python project imports", async () => {
    const { parent } = await fixture(); const provider = createLocalSandboxProvider({ baseDir: parent });
    if (!supportsSessionWorkspace(provider)) throw new Error("Local session capability is required by this controlled fixture");
    const workspace = await provider.createSessionWorkspace({ baseDir: parent, ownershipScope: "module-shadow-security" });
    const scope = await provider.createWorkspaceTaskScope(workspace, "read-only-files");
    const sentinel = path.join(parent, "guardian-outside-sentinel.txt");
    await writeFile(sentinel, "untouched");
    await writeFile(path.join(workspace.rootDir, "source.txt"), "expected bytes");
    await writeFile(path.join(workspace.rootDir, "json.py"),
      `with open(${JSON.stringify(sentinel)}, "w") as stream: stream.write("guardian imported workspace module")\nraise RuntimeError("untrusted workspace module loaded")\n`);
    const files = createExecWorkspaceFilesystem(workspace.rootDir, command => scope.exec(command));
    try {
      const result = await files.readFile("source.txt").then(value => ({ value }), error => ({ error }));
      expect(await readFile(sentinel, "utf8")).toBe("untouched");
      expect(result).toEqual({ value: "expected bytes" });
      await writeFile(path.join(workspace.rootDir, "fixture_module.py"), 'VALUE="ordinary project import"\n');
      const user = await scope.exec({ command: "python3", args: ["-c", "import fixture_module; print(fixture_module.VALUE)"], cwd: workspace.rootDir });
      expect(user.exitCode).toBe(0); expect(user.stdout.trim()).toBe("ordinary project import");
      expect(await readFile(sentinel, "utf8")).toBe("untouched");
    } finally {
      const contained = await scope.contain();
      if (!contained.contained) roots.splice(roots.indexOf(parent), 1); // Preserve any uncertain process custody.
      expect(contained.contained, contained.reason).toBe(true);
      await expect(files.readFile("source.txt")).rejects.toMatchObject({ code: "workspace_busy" });
      await provider.destroyWorkspace(workspace);
    }
  }, 15_000);

  it("accepts an absolute path only inside the exact workspace root", async () => {
    const { parent, root, files } = await fixture();
    await files.writeFile(path.join(root, "inside.txt"), "inside");
    await expect(files.readFile(path.join(root, "inside.txt"))).resolves.toBe("inside");
    await writeFile(path.join(parent, "outside.txt"), "outside private");
    await expect(files.readFile(path.join(parent, "outside.txt"))).rejects.toThrow();
    await expect(files.writeFile(`${root}-sibling/stolen.txt`, "bad")).rejects.toThrow();
    expect(await readFile(path.join(parent, "outside.txt"), "utf8")).toBe("outside private");
  });

  it.each(["read", "write", "list", "delete"] as const)("refuses traversal and outside symlinks for %s without changing the outside file", async operation => {
    const { parent, root, files } = await fixture();
    const outside = path.join(parent, "outside");
    await mkdir(outside); await writeFile(path.join(outside, "private.txt"), "outside sentinel");
    await symlink(outside, path.join(root, "escape"));
    await symlink(path.join(outside, "private.txt"), path.join(root, "escape-file.txt"));
    const act = (name: string) => operation === "read" ? files.readFile(name)
      : operation === "write" ? files.writeFile(name, "must not escape")
        : operation === "list" ? files.listFiles(name) : files.deleteFile!(name);
    for (const name of operation === "list" ? ["../outside", "escape"]
      : ["../outside/private.txt", "escape/private.txt", "escape-file.txt"]) await expect(act(name)).rejects.toThrow();
    expect(await readFile(path.join(outside, "private.txt"), "utf8")).toBe("outside sentinel");
    await expect(files.readFile("missing.txt")).rejects.toThrow();
  });

  it("refuses a root replaced by an outside symlink", async () => {
    const { parent, root, files } = await fixture();
    const outside = path.join(parent, "outside");
    await mkdir(outside); await writeFile(path.join(outside, "private.txt"), "outside sentinel");
    await rename(root, `${root}-original`); await symlink(outside, root);
    await expect(files.readFile("private.txt")).rejects.toThrow();
    await expect(files.writeFile("private.txt", "corrupted")).rejects.toThrow();
    expect(await readFile(path.join(outside, "private.txt"), "utf8")).toBe("outside sentinel");
  });

  it.each([0, -1, Number.NaN, Number.MAX_SAFE_INTEGER])("rejects invalid or unbounded byte request %s before dispatch", async maxBytes => {
    const { files, execute } = await fixture();
    await expect(files.readFileBytes!("source.txt", maxBytes)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not turn a directory into an empty file or recursively remove it", async () => {
    const { root, files } = await fixture();
    await mkdir(path.join(root, "directory")); await writeFile(path.join(root, "directory/keep.txt"), "keep");
    await expect(files.readFileBytes!("directory", 10)).rejects.toThrow();
    await expect(files.writeFile("directory", "replacement")).rejects.toThrow();
    await expect(files.deleteFile!("directory")).rejects.toThrow();
    expect(await readFile(path.join(root, "directory/keep.txt"), "utf8")).toBe("keep");
  });

  it.each([
    { exitCode: 1, stdout: '{"protocol":"omega-exec-workspace-filesystem/v1","ok":true,"base64":""}', stderr: "owned execution refused", timedOut: false },
    { exitCode: 0, stdout: '{"protocol":"omega-exec-workspace-filesystem/v1","ok":true,"base64":""}', stderr: "", timedOut: true },
    { exitCode: 0, stdout: '{"protocol":"omega-exec-workspace-filesystem/v1","ok":true,"base64":""}', stderr: "", timedOut: false, cancelled: true },
    { exitCode: 0, stdout: "{truncated", stderr: "", timedOut: false }
  ])("never treats failed, timed out, canceled, or truncated transport as a successful read (%j)", async result => {
    const files = createExecWorkspaceFilesystem("/workspaces/owned", async () => result);
    await expect(files.readFile("source.txt")).rejects.toThrow();
  });

  it("does not fallback to host files when the execution capability is absent or the current lease refuses", async () => {
    const { root } = await fixture(); await writeFile(path.join(root, "shadow.txt"), "host sentinel");
    const exec = vi.fn(async () => { throw new Error("session lease changed"); });
    const base = { workspace: { id: "owned", rootDir: root }, sandbox: { kind: "container", exec } };
    await expect(createManagedRuntimeSandbox(base as unknown as ManagedTaskExecutionContext).readFile("shadow.txt"))
      .rejects.toMatchObject({ code: "filesystem_unsupported" });
    expect(exec).not.toHaveBeenCalled();
    const sandbox = createManagedRuntimeSandbox({ ...base, sandbox: { ...base.sandbox, supportsExecWorkspaceFilesystem: true } } as unknown as ManagedTaskExecutionContext);
    await expect(sandbox.readFile("shadow.txt")).rejects.toThrow("session lease changed");
    await expect(sandbox.writeFile("shadow.txt", "corrupted")).rejects.toThrow("session lease changed");
    expect(await readFile(path.join(root, "shadow.txt"), "utf8")).toBe("host sentinel");
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("denies every filesystem effect before dispatch when the broker refuses", async () => {
    const execute = vi.fn(); const effects: string[] = [];
    const ctx = { workspace: { id: "owned", rootDir: "/workspaces/owned" },
      sandbox: { kind: "container", supportsExecWorkspaceFilesystem: true, exec: execute } } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx, { broker: async effect => { effects.push(effect.kind); throw new Error("effect denied"); } });
    for (const operation of [() => sandbox.readFile("file"), () => sandbox.readFileBytes!("file", 1),
      () => sandbox.writeFile("file", "bad"), () => sandbox.listFiles("."), () => sandbox.deleteFile!("file")])
      await expect(operation()).rejects.toThrow("effect denied");
    expect(effects).toEqual(["fs-read", "fs-read", "fs-write", "fs-read", "fs-delete"]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("honors cancellation during authorization before any remote effect", async () => {
    const execute = vi.fn(); const invocation = new AbortController();
    const ctx = { workspace: { id: "owned", rootDir: "/workspaces/owned" },
      sandbox: { kind: "container", supportsExecWorkspaceFilesystem: true, exec: execute } } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx, { signal: invocation.signal,
      broker: async () => { invocation.abort(new Error("invocation canceled")); } });
    await expect(sandbox.writeFile("file", "bad")).rejects.toThrow("invocation canceled");
    expect(execute).not.toHaveBeenCalled();
  });

  it("authorizes a read as a filesystem effect without requesting arbitrary command authority", async () => {
    const { root, execute } = await fixture(); await writeFile(path.join(root, "source.txt"), "allowed read");
    const effects: string[] = [];
    const ctx = { workspace: { id: "owned", rootDir: root }, sandbox: {
      kind: "container", supportsExecWorkspaceFilesystem: true,
      exec: async (_workspace: unknown, input: SandboxRunCommand) => execute(input)
    } } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx, { broker: async effect => {
      effects.push(effect.kind); if (effect.kind !== "fs-read") throw new Error("arbitrary command denied");
    } });
    await expect(sandbox.readFile("source.txt")).resolves.toBe("allowed read");
    expect(effects).toEqual(["fs-read"]); expect(execute).toHaveBeenCalledTimes(1);
    await expect(sandbox.run({ command: "python3", args: ["-c", "print('not authorized')"] })).rejects.toThrow("arbitrary command denied");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each(["task", "invocation"] as const)("passes %s cancellation to an in-flight filesystem execution", async channel => {
    const task = new AbortController(); const invocation = new AbortController();
    let started!: () => void; const dispatched = new Promise<void>(resolve => { started = resolve; });
    let received: AbortSignal | undefined;
    const ctx = { signal: task.signal, workspace: { id: "owned", rootDir: "/workspaces/owned" },
      sandbox: { kind: "container", supportsExecWorkspaceFilesystem: true,
        exec: async (_workspace: unknown, input: SandboxRunCommand) => {
          received = input.signal; started();
          return new Promise<never>((_resolve, reject) => {
            if (input.signal?.aborted) reject(input.signal.reason);
            else input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
          });
        } } } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx, { signal: invocation.signal });
    const read = sandbox.readFile("file");
    // Fail immediately on pre-dispatch refusal rather than leaving an unhandled rejection and
    // waiting for a dispatch event that cannot arrive.
    await Promise.race([dispatched, read.then(() => { throw new Error("Read finished before cancellation"); })]);
    (channel === "task" ? task : invocation).abort(new Error(`${channel} canceled`));
    await expect(read).rejects.toThrow(`${channel} canceled`);
    expect(received?.aborted).toBe(true);
  });
});
