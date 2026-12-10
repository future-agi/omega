import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandboxProvider } from "./local-provider.js";
import { createArtifactFs } from "../../harness-os-artifact-fs.js";
import { SESSION_TASK_GUARDIAN } from "./session-task-script.js";
import { projectGuardianSelection } from "./session-task-scope.js";
import { supportsExistingSessionWorkspace } from "./session-workspace.js";

const roots: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(scope = "selected-project") {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-existing-project-"))); roots.push(base);
  const projectDir = path.join(base, "project"); const controlDir = path.join(base, "daemon-state");
  await mkdir(projectDir); await mkdir(controlDir, { mode: 0o700 });
  await writeFile(path.join(projectDir, "notes.md"), "user-owned notes\n");
  const identity = await stat(projectDir, { bigint: true });
  const spec = { projectDir, controlDir, ownershipScope: scope,
    expectedRootIdentity: { device: identity.dev.toString(), inode: identity.ino.toString() } };
  const options = { approvedBaseDir: controlDir, ownershipScope: scope };
  const provider = new LocalSandboxProvider({ baseDir: controlDir });
  return { base, projectDir, controlDir, spec, options, provider };
}
async function live(pid: number): Promise<boolean> {
  try { const result = await promisify(execFile)("ps", ["-o", "stat=", "-p", String(pid)]); return !!result.stdout.trim() && !result.stdout.trim().startsWith("Z"); }
  catch { return false; }
}
async function unusedPort(): Promise<number> {
  const server = createServer(); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port; await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); return port;
}
async function portOpen(port: number): Promise<boolean> {
  return new Promise(resolve => { const socket = connect(port, "127.0.0.1"); const finish = (open: boolean): void => { socket.destroy(); resolve(open); };
    socket.once("connect", () => finish(true)); socket.once("error", () => finish(false)); socket.setTimeout(500, () => finish(false)); });
}

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("non-owning local project sessions", () => {
  it("uses the real project for files and user imports while keeping control metadata private; detach preserves files", async () => {
    const f = await fixture(); expect(supportsExistingSessionWorkspace(f.provider)).toBe(true);
    await writeFile(path.join(f.projectDir, "project_module.py"), "VALUE = 'local import works'\n");
    // Trusted guardian imports must not load project-shadowed Python modules.
    await writeFile(path.join(f.projectDir, "json.py"), "raise RuntimeError('project json must not enter guardian')\n");
    const before = await readdir(f.projectDir);
    const workspace = await f.provider.attachSessionWorkspace(f.spec);
    expect(workspace.rootDir).toBe(f.projectDir);
    expect(workspace.projectAttachment?.controlDir.startsWith(f.controlDir + path.sep)).toBe(true);
    cleanups.push(() => f.provider.detachSessionWorkspace(workspace));
    expect((await f.provider.listWorkspaceDirectory(workspace, ".")).entries.map(e => e.name).sort()).toEqual(before.sort());
    const file = await f.provider.readWorkspaceFile(workspace, "notes.md");
    await f.provider.writeWorkspaceFile(workspace, "notes.md", { content: Buffer.from("intentional edit\n"), expectedRevision: file.revision });
    expect(await readFile(path.join(f.projectDir, "notes.md"), "utf8")).toBe("intentional edit\n");
    const artifactFs = createArtifactFs({ root: path.join(f.base, "artifacts") });
    const artifacts = await f.provider.collectArtifacts(workspace, ["*.md"], artifactFs);
    expect(artifacts).toHaveLength(1); expect(await artifactFs.getText(artifacts[0]!)).toBe("intentional edit\n");
    const task = await f.provider.createWorkspaceTaskScope(workspace, "actual-project-import");
    const result = await task.exec({ command: "python3", args: ["-c", "import os,project_module; print(os.getcwd()); print(project_module.VALUE)"], env: { PYTHONDONTWRITEBYTECODE: "1" } });
    expect(result.exitCode, result.stderr).toBe(0); expect(result.stdout.trim().split("\n")).toEqual([f.projectDir, "local import works"]);
    expect((await task.contain()).contained).toBe(true);
    await expect(f.provider.destroyWorkspace(workspace)).rejects.toMatchObject({ code: "unsafe_destroy" });
    const { projectAttachment: _private, ...stripped } = workspace;
    await expect(f.provider.destroyWorkspace(stripped)).rejects.toMatchObject({ code: "unsafe_destroy" });
    await expect(new LocalSandboxProvider().recoverWorkspaceCleanup(stripped, f.options)).rejects.toBeDefined();
    await f.provider.detachSessionWorkspace(workspace); await f.provider.detachSessionWorkspace(workspace);
    expect(await readdir(f.projectDir)).toEqual(before);
    expect(await readFile(path.join(f.projectDir, "notes.md"), "utf8")).toBe("intentional edit\n");
    await expect(f.provider.readWorkspaceFile(workspace, "notes.md")).rejects.toBeDefined();
    await expect(new LocalSandboxProvider().attachSessionWorkspace(f.spec)).rejects.toMatchObject({ code: "workspace_unavailable" });
  }, 20_000);

  it("classifies an unadopted project handle as requiring reconnect without taking ownership", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options));
    const restarted = new LocalSandboxProvider();
    const before = await f.provider.readWorkspaceFile(workspace, "notes.md");
    for (const operation of [
      () => restarted.inspectSessionWorkspace(workspace),
      () => restarted.readWorkspaceFile(workspace, "notes.md"),
      () => restarted.writeWorkspaceFile(workspace, "notes.md", { content: Buffer.from("must not write"), expectedRevision: before.revision }),
      () => restarted.exec(workspace, { command: "sh", args: ["-c", "echo must-not-run > unintended.txt"] })
    ]) await expect(operation()).rejects.toMatchObject({ name: "SandboxError", code: "invalid_workspace" });
    // Read attempts must not acquire ownership, execute work, or fence the original provider.
    expect((await f.provider.readWorkspaceFile(workspace, "notes.md")).revision).toBe(before.revision);
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
    await expect(restarted.prepareWorkspaceAdoption(workspace, { ...f.options, ownershipScope: "foreign" })).rejects.toBeDefined();
    const prepared = await restarted.prepareWorkspaceAdoption(workspace, f.options);
    await expect(restarted.readWorkspaceFile(prepared, "notes.md")).rejects.toMatchObject({ code: "invalid_workspace" });
    await restarted.commitWorkspaceAdoption(prepared, f.options);
    cleanups.push(() => restarted.detachSessionWorkspace(prepared));
    expect((await restarted.readWorkspaceFile(prepared, "notes.md")).revision).toBe(before.revision);
    await expect(f.provider.readWorkspaceFile(workspace, "notes.md")).rejects.toMatchObject({ code: "workspace_unavailable" });
  });

  it.each(["removed", "replaced"] as const)("keeps a %s selected project unavailable during explicit reconnect", async change => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    await rename(f.projectDir, path.join(f.base, "original-project"));
    if (change === "replaced") {
      await mkdir(f.projectDir); await writeFile(path.join(f.projectDir, "notes.md"), "replacement must stay untouched\n");
    }
    const unavailableCode = change === "removed" ? "workspace_not_found" : "workspace_unavailable";
    await expect(f.provider.inspectSessionWorkspace(workspace)).rejects.toMatchObject({ code: unavailableCode });
    const restarted = new LocalSandboxProvider();
    await expect(restarted.inspectSessionWorkspace(workspace)).rejects.toMatchObject({ code: "invalid_workspace" });
    await expect(restarted.prepareWorkspaceAdoption(workspace, f.options)).rejects.toMatchObject({ code: unavailableCode });
    await restarted.recoverSessionWorkspaceDetach(workspace, f.options);
    expect(await readFile(path.join(f.base, "original-project/notes.md"), "utf8")).toBe("user-owned notes\n");
    if (change === "replaced") expect(await readFile(path.join(f.projectDir, "notes.md"), "utf8")).toBe("replacement must stay untouched\n");
  });

  it("single-attaches a lost response, adopts in two phases, fences old epochs, and cleans task descendants after restart", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const peer = new LocalSandboxProvider(); expect(await peer.attachSessionWorkspace(f.spec)).toEqual(workspace);
    const originalMachine = await f.provider.inspectSessionWorkspace(workspace);
    const task = await f.provider.createWorkspaceTaskScope(workspace, "resident-task");
    const run = await task.exec({ command: "sh", args: ["-c", "sleep 300 </dev/null >/dev/null 2>&1 & echo $!"], timeoutMs: 5000 });
    expect(run.exitCode, run.stderr).toBe(0); const pid = Number(run.stdout.trim()); expect(await live(pid)).toBe(true);
    const prepared = await peer.prepareWorkspaceAdoption(workspace, f.options);
    await expect(peer.exec(prepared, { command: "true" })).rejects.toBeDefined();
    const restarted = new LocalSandboxProvider(); const adopted = await restarted.prepareWorkspaceAdoption(prepared, f.options);
    await restarted.commitWorkspaceAdoption(adopted, f.options);
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(adopted, f.options));
    expect(await restarted.inspectSessionWorkspace(adopted)).toEqual(originalMachine);
    expect(await live(pid)).toBe(true); // Handoff fences new admission, not an already-admitted task.
    await expect(f.provider.exec(workspace, { command: "true" })).rejects.toBeDefined();
    await expect(peer.commitWorkspaceAdoption(prepared, f.options)).rejects.toBeDefined();
    await expect(restarted.prepareWorkspaceAdoption(adopted, { ...f.options, ownershipScope: "foreign-owner" })).rejects.toBeDefined();
    // No reactivation is required to finish crash cleanup; all durable task scopes are discovered.
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(adopted, f.options);
    expect(await live(pid)).toBe(false);
    expect(await readFile(path.join(f.projectDir, "notes.md"), "utf8")).toBe("user-owned notes\n");
    await expect(restarted.exec(adopted, { command: "true" })).rejects.toBeDefined();
  }, 20_000);

  it("single-attaches concurrent requests without racing the first ownership lock creation", async () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const f = await fixture();
      const [one, two] = await Promise.all([f.provider.attachSessionWorkspace(f.spec), new LocalSandboxProvider().attachSessionWorkspace(f.spec)]);
      expect(one).toEqual(two);
      expect((await readdir(f.controlDir)).filter(name => name.startsWith("omega-attachment-"))).toHaveLength(1);
      await new LocalSandboxProvider().recoverSessionWorkspaceDetach(one, f.options);
      expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
    }
  }, 20_000);

  it("recovers a lost attachment handle by authenticated journal without opening a moved project", async () => {
    const f = await fixture(); const original = await f.provider.attachSessionWorkspace(f.spec);
    const prepared = await new LocalSandboxProvider().prepareWorkspaceAdoption(original, f.options);
    const moved = path.join(f.base, "moved-project"); await rename(f.projectDir, moved); await mkdir(f.projectDir);
    await writeFile(path.join(f.projectDir, "replacement"), "keep");
    const recovery = new LocalSandboxProvider();
    const found = await recovery.findSessionWorkspaceForCleanup(f.spec); expect(found).toEqual(prepared);
    await expect(recovery.findSessionWorkspaceForCleanup({ ...f.spec, expectedRootIdentity: { ...f.spec.expectedRootIdentity, inode: "1" } })).rejects.toBeDefined();
    await expect(recovery.findSessionWorkspaceForCleanup({ ...f.spec, projectDir: moved })).rejects.toBeDefined();
    await recovery.recoverSessionWorkspaceDetach(found!, f.options);
    await recovery.recoverSessionWorkspaceDetach(found!, f.options);
    expect(await recovery.findSessionWorkspaceForCleanup(f.spec)).toEqual(found);
    expect(await readdir(moved)).toEqual(["notes.md"]); expect(await readdir(f.projectDir)).toEqual(["replacement"]);
  });

  it("reports absence only with existing machine authority and no orphaned allocation custody", async () => {
    const f = await fixture(); const recovery = new LocalSandboxProvider();
    await expect(recovery.findSessionWorkspaceForCleanup(f.spec)).rejects.toBeDefined();
    expect(await readdir(f.controlDir)).toEqual([]);
    await recovery.inspectSessionMachine({ approvedBaseDir: f.controlDir });
    const moved = path.join(f.base, "moved-project"); await rename(f.projectDir, moved);
    expect(await recovery.findSessionWorkspaceForCleanup(f.spec)).toBeUndefined();
    expect((await readdir(f.controlDir)).filter(name => name.startsWith("omega-attachment-"))).toEqual([]);
    const key = path.join(f.controlDir, ".omega-session-ownership/host-key"); await rm(key);
    await expect(recovery.findSessionWorkspaceForCleanup(f.spec)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await expect(stat(key)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(moved)).toEqual(["notes.md"]);
  });

  it("refuses lost journals, incomplete proofs and foreign machine custody instead of reporting absence", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const area = path.join(f.controlDir, ".omega-session-ownership");
    const journal = path.join(area, `attachment-${createHash("sha256").update(f.spec.ownershipScope).digest("hex")}.json`);
    const journalBytes = await readFile(journal); await rm(journal);
    await expect(new LocalSandboxProvider().findSessionWorkspaceForCleanup(f.spec)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await writeFile(journal, journalBytes);
    const proof = path.join(area, workspace.id + ".json"); const proofBytes = await readFile(proof); await rm(proof);
    await expect(new LocalSandboxProvider().findSessionWorkspaceForCleanup(f.spec)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await writeFile(proof, proofBytes);
    const key = path.join(area, "host-key"); const keyBytes = await readFile(key); await writeFile(key, "c".repeat(64));
    await expect(new LocalSandboxProvider().findSessionWorkspaceForCleanup(f.spec)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await writeFile(key, keyBytes); await f.provider.detachSessionWorkspace(workspace);
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
  });

  it.each(["contain", "cancel"])("%s stops an active task after root replacement using control proof only", async action => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options));
    const task = await f.provider.createWorkspaceTaskScope(workspace, "active-at-root-move"); const controller = new AbortController();
    let begin!: () => void; const ready = new Promise<void>(resolve => { begin = resolve; }); let output = ""; let failure: unknown;
    const running = task.exec({ command: "python3", args: ["-u", "-c", "import os,time;print(os.getpid(),flush=True);time.sleep(300)"], signal: controller.signal }, chunk => {
      if (chunk.stream === "stdout") { output += chunk.data; if (output.includes("\n")) begin(); }
    }).catch(error => { failure = error; return undefined; });
    await ready; const pid = Number(output.trim()); expect(await live(pid)).toBe(true);
    const moved = path.join(f.base, "moved-project"); await rename(f.projectDir, moved); await mkdir(f.projectDir);
    await writeFile(path.join(f.projectDir, "replacement"), "keep");
    await expect(task.exec({ command: "true" })).rejects.toBeDefined();
    await expect(f.provider.createWorkspaceTaskScope(workspace, "new-after-move")).rejects.toBeDefined();
    if (action === "cancel") controller.abort(new Error("Task owner canceled after project move."));
    else expect((await task.contain()).contained).toBe(true);
    const result = await running; expect(failure).toBeUndefined(); expect(result?.cancelled).toBe(true);
    expect((await task.contain()).contained).toBe(true); expect(await live(pid)).toBe(false);
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options);
    expect(await readdir(moved)).toEqual(["notes.md"]); expect(await readdir(f.projectDir)).toEqual(["replacement"]);
  }, 20_000);

  it("recovers an existing task containment scope after restart and project replacement, never execution", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options));
    const scopeId = "persisted-task-lease"; const task = await f.provider.createWorkspaceTaskScope(workspace, scopeId);
    const run = await task.exec({ command: "sh", args: ["-c", "sleep 300 </dev/null >/dev/null 2>&1 & echo $!"] });
    expect(run.exitCode, run.stderr).toBe(0); const pid = Number(run.stdout.trim()); expect(await live(pid)).toBe(true);
    const moved = path.join(f.base, "moved-project"); await rename(f.projectDir, moved); await mkdir(f.projectDir);
    await writeFile(path.join(f.projectDir, "replacement"), "keep");
    const restarted = new LocalSandboxProvider();
    await expect(restarted.createWorkspaceTaskScope(workspace, scopeId)).rejects.toBeDefined();
    await expect(restarted.recoverWorkspaceTaskScopeForCleanup(workspace, scopeId, { ...f.options, ownershipScope: "foreign" })).rejects.toBeDefined();
    await expect(restarted.recoverWorkspaceTaskScopeForCleanup({ ...workspace, recoveryToken: "0".repeat(64) }, scopeId, f.options)).rejects.toBeDefined();
    const recovered = await restarted.recoverWorkspaceTaskScopeForCleanup(workspace, scopeId, f.options);
    await expect(recovered.exec({ command: "sh", args: ["-c", "echo forbidden > unexpected"] })).rejects.toBeDefined();
    expect((await recovered.contain()).contained).toBe(true); expect(await live(pid)).toBe(false);
    await expect(recovered.exec({ command: "true" })).rejects.toBeDefined();
    const retry = await new LocalSandboxProvider().recoverWorkspaceTaskScopeForCleanup(workspace, scopeId, f.options);
    expect((await retry.contain()).contained).toBe(true);
    await restarted.recoverSessionWorkspaceDetach(workspace, f.options);
    expect(await readdir(moved)).toEqual(["notes.md"]); expect(await readdir(f.projectDir)).toEqual(["replacement"]);
  }, 20_000);

  it("durably fences a persisted lease before registry creation so a delayed create cannot execute", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options));
    const scopeId = "lease-persisted-before-registry";
    const area = path.join(f.controlDir, ".omega-session-ownership", createHash("sha256").update(`${workspace.id}\0${scopeId}`).digest("hex"));
    const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    const controls = f.provider as unknown as { runSessionControl(script: string, stdin: string, gate?: () => boolean, onDispatch?: () => void): Promise<unknown> };
    const original = controls.runSessionControl.bind(f.provider);
    const spy = vi.spyOn(controls, "runSessionControl").mockImplementation(async (script, stdin, gate) => {
      if (JSON.parse(stdin).action === "create") { entered.resolve(); await resume.promise; }
      return original(script, stdin, gate);
    });
    const pending = f.provider.createWorkspaceTaskScope(workspace, scopeId);
    try {
      await entered.promise; await expect(stat(area)).rejects.toMatchObject({ code: "ENOENT" });
      const recovered = await new LocalSandboxProvider().recoverWorkspaceTaskScopeForCleanup(workspace, scopeId, f.options);
      expect(JSON.parse(await readFile(path.join(area, "scope.json"), "utf8"))).toEqual({ root: workspace.projectAttachment!.controlDir, fenced: true });
      await expect(recovered.exec({ command: "true" })).rejects.toMatchObject({ code: "workspace_busy" });
      expect(await recovered.contain()).toMatchObject({ contained: true, processGroups: 0 });
      expect((await readdir(area)).sort()).toEqual(["lock", "scope.json"]);
      resume.resolve(); const late = await pending;
      // The selected project remains valid and detach has not begun: only the exact task fence can refuse this payload.
      await expect(late.exec({ command: "sh", args: ["-c", "echo forbidden > stale-task-ran"] })).rejects.toMatchObject({ code: "workspace_busy" });
      const retry = await new LocalSandboxProvider().recoverWorkspaceTaskScopeForCleanup(workspace, scopeId, f.options);
      expect(await retry.contain()).toMatchObject({ contained: true, processGroups: 0 });
      expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
    } finally { resume.resolve(); await pending.catch(() => undefined); spy.mockRestore(); }
  }, 20_000);

  it.each([false, true])("fences an unstarted lease after root replacement, interrupted registry creation=%s", async interrupted => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options));
    const scopeId = "unstarted-lease";
    const area = path.join(f.controlDir, ".omega-session-ownership", createHash("sha256").update(`${workspace.id}\0${scopeId}`).digest("hex"));
    if (interrupted) { await mkdir(area, { mode: 0o700 }); await writeFile(path.join(area, "lock"), "", { mode: 0o600 }); }
    const moved = path.join(f.base, "moved-project"); await rename(f.projectDir, moved); await mkdir(f.projectDir);
    await writeFile(path.join(f.projectDir, "replacement"), "keep");
    const recovered = await new LocalSandboxProvider().recoverWorkspaceTaskScopeForCleanup(workspace, scopeId, f.options);
    expect(await recovered.contain()).toMatchObject({ contained: true, processGroups: 0 });
    await expect(recovered.exec({ command: "true" })).rejects.toMatchObject({ code: "workspace_busy" });
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options);
    expect(await readdir(moved)).toEqual(["notes.md"]); expect(await readdir(f.projectDir)).toEqual(["replacement"]);
  });

  it("refuses missing task state with execution custody instead of claiming absent containment", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options));
    const scopeId = "damaged-registry";
    const area = path.join(f.controlDir, ".omega-session-ownership", createHash("sha256").update(`${workspace.id}\0${scopeId}`).digest("hex"));
    await mkdir(area, { mode: 0o700 }); await writeFile(path.join(area, "lock"), "", { mode: 0o600 });
    const retained = path.join(area, `${"a".repeat(32)}.exec.json`); await writeFile(retained, "retained execution custody");
    await expect(new LocalSandboxProvider().recoverWorkspaceTaskScopeForCleanup(workspace, scopeId, f.options)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await expect(stat(path.join(area, "scope.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(retained, "utf8")).toBe("retained execution custody");
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
  });

  it("detaches a prepared-but-uncommitted epoch without deleting the project", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const prepared = await new LocalSandboxProvider().prepareWorkspaceAdoption(workspace, f.options);
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(prepared, f.options);
    await expect(f.provider.exec(workspace, { command: "true" })).rejects.toBeDefined();
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
  });

  it("refuses a guardian launch whose ownership epoch was superseded after inspection", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const task = await f.provider.createWorkspaceTaskScope(workspace, "old-epoch-launch");
    const replacement = new LocalSandboxProvider();
    const prepared = await replacement.prepareWorkspaceAdoption(workspace, f.options);
    cleanups.push(() => replacement.recoverSessionWorkspaceDetach(prepared, f.options));
    const guard = f.provider as unknown as { assertWorkspaceDir(workspace: typeof prepared): Promise<string> };
    const original = guard.assertWorkspaceDir.bind(f.provider);
    let committed = false;
    const spy = vi.spyOn(guard, "assertWorkspaceDir").mockImplementation(async candidate => {
      const root = await original(candidate);
      await replacement.commitWorkspaceAdoption(prepared, f.options); committed = true;
      return root;
    });
    try {
      const result = await task.exec({ command: "sh", args: ["-c", "echo stale > old-epoch-ran"] });
      expect(committed).toBe(true);
      expect(result.exitCode).toBe(125); expect(result.stderr).toContain("ownership epoch changed before command admission");
      expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
      const current = await replacement.createWorkspaceTaskScope(prepared, "new-epoch-launch");
      expect((await current.exec({ command: "true" })).exitCode).toBe(0);
      expect((await current.contain()).contained).toBe(true);
    } finally { spy.mockRestore(); }
  }, 20_000);

  it("keeps access fenced after a crash between the durable detach fence and the proof update", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    await writeFile(path.join(workspace.projectAttachment!.controlDir, ".detached"), "", { mode: 0o600 });
    await expect(f.provider.readWorkspaceFile(workspace, "notes.md")).rejects.toMatchObject({ code: "workspace_unavailable" });
    await expect(new LocalSandboxProvider().prepareWorkspaceAdoption(workspace, f.options)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await expect(new LocalSandboxProvider().attachSessionWorkspace(f.spec)).rejects.toMatchObject({ code: "workspace_unavailable" });
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options);
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
  });

  it("recovers descendants from direct exec after the original provider is lost", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options));
    const run = await f.provider.exec(workspace, { command: "sh", args: ["-c", "sleep 300 </dev/null >/dev/null 2>&1 & echo $!"], timeoutMs: 5000 });
    expect(run.exitCode, run.stderr).toBe(0); const pid = Number(run.stdout.trim()); expect(await live(pid)).toBe(true);
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options);
    expect(await live(pid)).toBe(false);
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
  }, 20_000);

  it("fences a scope creation paused after access inspection while detach completes", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    const controls = f.provider as unknown as { runSessionControl(script: string, stdin: string, gate?: () => boolean, onDispatch?: () => void): Promise<unknown> };
    const original = controls.runSessionControl.bind(f.provider);
    const spy = vi.spyOn(controls, "runSessionControl").mockImplementation(async (script, stdin, gate) => {
      if (JSON.parse(stdin).action === "create") { entered.resolve(); await resume.promise; }
      return original(script, stdin, gate);
    });
    const creation = f.provider.createWorkspaceTaskScope(workspace, "paused-admission");
    const refused = expect(creation).rejects.toMatchObject({ code: "workspace_unavailable" });
    await entered.promise;
    try { await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options); }
    finally { resume.resolve(); }
    await refused; spy.mockRestore();
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
  }, 20_000);

  it("fences a guardian launch that already passed access inspection before detach", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const scopeId = "late-guardian"; await f.provider.createWorkspaceTaskScope(workspace, scopeId);
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options);
    // Execute the actual trusted launcher directly to model a command paused just
    // after the provider's last inspection. The durable fence must stop its payload.
    const scopeHash = createHash("sha256").update(`${workspace.id}\0${scopeId}`).digest("hex");
    await expect(promisify(execFile)("python3", ["-I", "-S", "-c", SESSION_TASK_GUARDIAN,
      workspace.projectAttachment!.controlDir, scopeHash, "a".repeat(32), "5000", "--omega-project-session",
      projectGuardianSelection(workspace),
      "sh", "-c", "echo launched > unexpected"], { cwd: f.projectDir })).rejects.toMatchObject({ code: 125 });
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
  }, 20_000);

  it("refuses a project replaced after provider inspection but before command spawn", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const moved = path.join(f.base, "original-project");
    const provider = f.provider as unknown as { assertWorkspaceDir(...args: unknown[]): Promise<string>; executeWorkspaceCommand(...args: unknown[]): Promise<unknown> };
    const inspect = provider.assertWorkspaceDir.bind(f.provider);
    const launch = provider.executeWorkspaceCommand.bind(f.provider);
    const spy = vi.spyOn(provider, "executeWorkspaceCommand").mockImplementation(async (...args) => {
      const inspection = vi.spyOn(provider, "assertWorkspaceDir").mockImplementation(async (...inspectionArgs) => {
        const result = await inspect(...inspectionArgs); inspection.mockRestore();
        await rename(f.projectDir, moved); await mkdir(f.projectDir); await writeFile(path.join(f.projectDir, "replacement"), "keep");
        return result;
      });
      try { return await launch(...args); } finally { inspection.mockRestore(); }
    });
    try {
      const result = await f.provider.exec(workspace, { command: "sh", args: ["-c", "echo unsafe > unexpected"] });
      expect(result.exitCode).toBe(126); expect(result.stderr).toContain("identity changed before command launch");
    } finally { spy.mockRestore(); await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options); }
    expect(await readdir(moved)).toEqual(["notes.md"]); expect(await readdir(f.projectDir)).toEqual(["replacement"]);
  }, 20_000);

  it("keeps simultaneous attachments to one project distinct", async () => {
    const f = await fixture(); const one = await f.provider.attachSessionWorkspace(f.spec);
    const two = await f.provider.attachSessionWorkspace({ ...f.spec, ownershipScope: "second-session" });
    expect(two.id).not.toBe(one.id); expect(two.projectAttachment?.controlDir).not.toBe(one.projectAttachment?.controlDir);
    await f.provider.detachSessionWorkspace(one);
    expect(Buffer.from((await f.provider.readWorkspaceFile(two, "notes.md")).content).toString()).toBe("user-owned notes\n");
    await f.provider.detachSessionWorkspace(two);
  });

  it.each([1, 3])("refuses artifact collection if the project is replaced after inspection %i, without storing successor bytes", async (inspectionNumber) => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const moved = path.join(f.base, "original-project"); const artifactsDir = path.join(f.base, "artifacts"); await mkdir(artifactsDir);
    const artifactFs = createArtifactFs({ root: artifactsDir });
    const provider = f.provider as unknown as { assertWorkspaceDir(...args: unknown[]): Promise<string> };
    const inspect = provider.assertWorkspaceDir.bind(f.provider); let inspections = 0; let replaced = false;
    const spy = vi.spyOn(provider, "assertWorkspaceDir").mockImplementation(async (...args) => {
      const root = await inspect(...args);
      // Exercise both enumeration after collection admission and the final file
      // read after its own admission. Neither may publish successor-root bytes.
      if (++inspections === inspectionNumber) {
        spy.mockRestore(); await rename(f.projectDir, moved); await mkdir(f.projectDir);
        await writeFile(path.join(f.projectDir, "notes.md"), "successor bytes"); replaced = true;
      }
      return root;
    });
    try { await expect(f.provider.collectArtifacts(workspace, ["*.md"], artifactFs)).rejects.toBeDefined(); }
    finally { spy.mockRestore(); await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options); }
    expect(replaced).toBe(true); expect(await readdir(artifactsDir)).toEqual([]);
    expect(await readFile(path.join(moved, "notes.md"), "utf8")).toBe("user-owned notes\n");
    expect(await readFile(path.join(f.projectDir, "notes.md"), "utf8")).toBe("successor bytes");
  }, 20_000);

  it("refuses symlink selections, symlink ancestry, incorrect selection identity and overlapping control roots", async () => {
    const f = await fixture(); const link = path.join(f.base, "project-link"); await symlink(f.projectDir, link);
    await expect(f.provider.attachSessionWorkspace({ ...f.spec, projectDir: link })).rejects.toBeDefined();
    const ancestor = path.join(f.base, "parent-link"); await symlink(f.base, ancestor);
    await expect(f.provider.attachSessionWorkspace({ ...f.spec, projectDir: path.join(ancestor, "project") })).rejects.toBeDefined();
    await expect(f.provider.attachSessionWorkspace({ ...f.spec, expectedRootIdentity: { ...f.spec.expectedRootIdentity, inode: "1" } })).rejects.toBeDefined();
    await expect(f.provider.attachSessionWorkspace({ ...f.spec, controlDir: f.projectDir })).rejects.toBeDefined();
    await expect(f.provider.attachSessionWorkspace({ ...f.spec, controlDir: path.join(f.projectDir, "control") })).rejects.toBeDefined();
    await expect(f.provider.attachSessionWorkspace({ ...f.spec, controlDir: path.join(ancestor, "daemon-state") })).rejects.toBeDefined();
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]);
    expect(await readdir(f.controlDir)).toEqual([]);
  });

  it("refuses forged roots, control pins, scopes and replaced machine proof without changing project contents", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const foreign = path.join(f.base, "foreign"); await mkdir(foreign); await writeFile(path.join(foreign, "sentinel"), "keep");
    await expect(f.provider.writeWorkspaceFile({ ...workspace, rootDir: foreign }, "sentinel", { content: Buffer.from("bad"), expectedRevision: null })).rejects.toBeDefined();
    await expect(f.provider.inspectSessionWorkspace({ ...workspace, projectAttachment: { ...workspace.projectAttachment!, controlDir: foreign } })).rejects.toBeDefined();
    await expect(new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, { ...f.options, ownershipScope: "foreign" })).rejects.toBeDefined();
    await expect(new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, { ...f.options, approvedBaseDir: f.projectDir })).rejects.toBeDefined();
    await expect(new LocalSandboxProvider().prepareWorkspaceAdoption(workspace, { ...f.options, approvedBaseDir: foreign })).rejects.toBeDefined();
    expect(await readdir(f.projectDir)).toEqual(["notes.md"]); expect(await readdir(foreign)).toEqual(["sentinel"]);
    const key = path.join(f.controlDir, ".omega-session-ownership/host-key"); const original = await readFile(key);
    await writeFile(key, "c".repeat(64)); await expect(f.provider.inspectSessionWorkspace(workspace)).rejects.toBeDefined();
    await writeFile(key, original); await f.provider.detachSessionWorkspace(workspace);
    expect(await readFile(path.join(foreign, "sentinel"), "utf8")).toBe("keep");
    expect(await readFile(path.join(f.projectDir, "notes.md"), "utf8")).toBe("user-owned notes\n");
  });

  it("refuses replaced root access and adoption; proof-backed cleanup touches neither old nor replacement project", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const saved = path.join(f.base, "moved-project"); await rename(f.projectDir, saved); await mkdir(f.projectDir);
    await writeFile(path.join(f.projectDir, "replacement"), "survives");
    await expect(f.provider.exec(workspace, { command: "true" })).rejects.toBeDefined();
    await expect(new LocalSandboxProvider().prepareWorkspaceAdoption(workspace, f.options)).rejects.toBeDefined();
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options);
    expect(await readFile(path.join(saved, "notes.md"), "utf8")).toBe("user-owned notes\n");
    expect(await readFile(path.join(f.projectDir, "replacement"), "utf8")).toBe("survives");
  });

  it("opens proof-backed cleanup transport after root replacement, while refusing foreign or stripped authority before connection", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const moved = path.join(f.base, "moved-project"); await rename(f.projectDir, moved); await mkdir(f.projectDir);
    await writeFile(path.join(f.projectDir, "replacement"), "keep");
    let connections = 0;
    const server = createServer(socket => { connections++; socket.once("data", bytes => socket.end(Buffer.concat([Buffer.from("ack:"), bytes]))); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const restarted = new LocalSandboxProvider(); const options = { ...f.options, port };
    try {
      await expect(f.provider.openWorkspaceTransport(workspace, { port })).rejects.toBeDefined();
      await expect(restarted.openSessionWorkspaceCleanupTransport(workspace, { ...options, ownershipScope: "foreign" })).rejects.toBeDefined();
      await expect(restarted.openSessionWorkspaceCleanupTransport({ ...workspace, recoveryToken: "0".repeat(64) }, options)).rejects.toBeDefined();
      const { projectAttachment: _private, ...stripped } = workspace;
      await expect(restarted.openSessionWorkspaceCleanupTransport(stripped, options)).rejects.toBeDefined();
      await expect(restarted.openSessionWorkspaceCleanupTransport(workspace, { ...options, approvedBaseDir: f.projectDir })).rejects.toBeDefined();
      const key = path.join(f.controlDir, ".omega-session-ownership/host-key"); const originalKey = await readFile(key);
      await writeFile(key, "b".repeat(64));
      try { await expect(restarted.openSessionWorkspaceCleanupTransport(workspace, options)).rejects.toBeDefined(); }
      finally { await writeFile(key, originalKey); }
      expect(connections).toBe(0);
      // Extra runtime fields cannot redirect a local cleanup connection to an executable/remote relay.
      const transport = await restarted.openSessionWorkspaceCleanupTransport(workspace, Object.assign({}, options, {
        machine: { instanceId: "a".repeat(64), dockerBinary: "/nonexistent/omega-cleanup-must-not-spawn" },
      }));
      transport.write("shutdown-owned-supervisor"); const chunks: Buffer[] = [];
      for await (const chunk of transport) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString()).toBe("ack:shutdown-owned-supervisor"); expect(connections).toBe(1);
      await restarted.recoverSessionWorkspaceDetach(workspace, f.options);
      // A retry can retire an already-fenced owned registry after an interrupted close.
      const retry = await restarted.openSessionWorkspaceCleanupTransport(workspace, options);
      retry.write("retire-owned-supervisor"); for await (const _chunk of retry) { /* Drain close acknowledgement. */ }
      expect(connections).toBe(2);
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    expect(await readdir(moved)).toEqual(["notes.md"]); expect(await readdir(f.projectDir)).toEqual(["replacement"]);
  }, 20_000);

  it("refuses a changed selected root for an existing scope and an interrupted unsealed attachment", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    const other = await fixture(); await expect(f.provider.attachSessionWorkspace({ ...other.spec, controlDir: f.controlDir })).rejects.toBeDefined();
    const before = await readdir(f.controlDir);
    await rm(path.join(f.controlDir, ".omega-session-ownership", workspace.id + ".json"));
    await expect(new LocalSandboxProvider().attachSessionWorkspace(f.spec)).rejects.toBeDefined();
    expect(await readdir(f.controlDir)).toEqual(before);
    expect(await readFile(path.join(f.projectDir, "notes.md"), "utf8")).toBe("user-owned notes\n");
  });

  it("contains provider services after a daemon restart without removing their project", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec); const port = await unusedPort();
    cleanups.push(() => new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options));
    const service = await f.provider.startService(workspace, { id: "local-server", command: process.execPath,
      argv: ["-e", `require('node:net').createServer(s=>s.end('ok')).listen(${port},'127.0.0.1')`], ports: [{ containerPort: port }] });
    expect(service.status).toBe("running"); expect(await portOpen(port)).toBe(true);
    await new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options);
    await expect.poll(() => portOpen(port)).toBe(false);
    expect(await readFile(path.join(f.projectDir, "notes.md"), "utf8")).toBe("user-owned notes\n");
  }, 20_000);

  it("rejects traversal and project symlinks for file I/O", async () => {
    const f = await fixture(); const workspace = await f.provider.attachSessionWorkspace(f.spec);
    await symlink(f.controlDir, path.join(f.projectDir, "outside"));
    for (const name of ["../foreign", "outside/host-key", "/etc/passwd", "a\\b"]) {
      await expect(f.provider.readWorkspaceFile(workspace, name)).rejects.toMatchObject({ code: "workspace_path_refused" });
    }
    await f.provider.detachSessionWorkspace(workspace);
  });
});

async function guardedContainmentDeadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Guarded project containment deadline exceeded.")), 10_000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("guarded local project task containment", () => {
  it.each([{ id: "F5-P1", authorized: true }, { id: "F5-P2", authorized: false }])("$id", async row => {
    const f = await guardedContainmentDeadline(fixture());
    const workspace = await guardedContainmentDeadline(f.provider.attachSessionWorkspace(f.spec));
    cleanups.push(() => guardedContainmentDeadline(new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options)));
    const task = await guardedContainmentDeadline(f.provider.createWorkspaceTaskScope(workspace, "guarded-active-task"));
    const containWithAuthority = task.containWithAuthority;
    expect(typeof containWithAuthority === "function", "F5-P guarded containment capability is implemented").toBe(true);
    if (!containWithAuthority) throw new Error("Guarded containment capability is missing.");
    const ready = Promise.withResolvers<void>(); let output = ""; let executionRejected = false; const controls = observeGuardedTaskControls(f.provider);
    const running = task.exec({ command: "python3", args: ["-u", "-c", "import os,time;print(os.getpid(),flush=True);time.sleep(300)"], timeoutMs: 20_000 }, chunk => {
      if (chunk.stream === "stdout") { output += chunk.data; if (output.includes("\n")) ready.resolve(); }
    }).catch(() => { executionRejected = true; return undefined; });
    try {
      await guardedContainmentDeadline(ready.promise);
      const pid = Number(output.trim());
      expect(Number.isSafeInteger(pid) && pid > 1, "F5-P task reports a valid process identity").toBe(true);
      expect(await guardedContainmentDeadline(live(pid)), "F5-P task process is initially live").toBe(true);
      let checks = 0;
      const result = await guardedContainmentDeadline(containWithAuthority.call(task, () => {
        if (++checks > 1 && !row.authorized) throw undefined;
      }));
      if (row.authorized) {
        expect(result.contained === true && result.containment === "proved", "F5-P1 authorized active task containment is proved").toBe(true);
        expect(!(await guardedContainmentDeadline(live(pid))), "F5-P1 authorized containment stops the real task process").toBe(true); expect(controls.join(",") === "contain", "F5-P1 observer sees only the single contain command").toBe(true);
        const terminal = await guardedContainmentDeadline(running);
        expect(terminal?.exitCode === 125 && terminal.evidence.metadata?.taskScopeContained === true && !terminal.cancelled,
          "F5-P1 real guardian EOF carries the typed containment marker without cancellation").toBe(true);
      } else {
        expect(result.contained === false && result.reason === "authority_revoked" && result.containment === "unknown"
          && result.processGroups === 0 && result.scopeId === "guarded-active-task", "F5-P2 revocation resolves an unproved refusal").toBe(true);
        expect(checks === 2, "F5-P2 authority is revoked after entry and remains refused").toBe(true);
        expect(await guardedContainmentDeadline(live(pid)), "F5-P2 guarded refusal leaves the real task process alive").toBe(true); expect(controls.length === 0, "F5-P2 guarded refusal sends neither kill-exec nor contain").toBe(true);
      }
      const cleanup = await guardedContainmentDeadline(task.contain());
      expect(cleanup.contained === true && !Object.hasOwn(cleanup, "containment"), "F5-P plain safety cutoff retains its original receipt").toBe(true);
      expect(!(await guardedContainmentDeadline(live(pid))), "F5-P plain safety cutoff leaves no live task process").toBe(true);
      await guardedContainmentDeadline(running);
      expect(!executionRejected, "F5-P guardian containment does not reject the execution").toBe(true);
    } finally {
      await guardedContainmentDeadline(task.contain());
      await guardedContainmentDeadline(running);
    }
  }, 45_000);
});


async function guardedProcessStopped(pid: number): Promise<void> {
  const until = Date.now() + 8_000;
  while (await guardedContainmentDeadline(live(pid))) {
    if (Date.now() >= until) throw new Error("Guarded user cancellation left its task process alive.");
    await guardedContainmentDeadline(new Promise<void>(resolve => setTimeout(resolve, 25)));
  }
}

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("guarded project independent cancellation", () => {
  it("F5-R1", async () => {
    const f = await guardedContainmentDeadline(fixture());
    const workspace = await guardedContainmentDeadline(f.provider.attachSessionWorkspace(f.spec));
    cleanups.push(() => guardedContainmentDeadline(new LocalSandboxProvider().recoverSessionWorkspaceDetach(workspace, f.options)));
    const task = await guardedContainmentDeadline(f.provider.createWorkspaceTaskScope(workspace, "guarded-user-cancel-task"));
    const containWithAuthority = task.containWithAuthority;
    expect(typeof containWithAuthority === "function", "F5-R1 guarded containment capability is implemented").toBe(true);
    if (!containWithAuthority) throw new Error("Guarded containment capability is missing.");
    const ready = Promise.withResolvers<void>(); const user = new AbortController();
    let output = ""; let checks = 0; let rejected = false; let settled = false;
    const running = task.exec({ command: "python3", args: ["-u", "-c", "import os,time;print(os.getpid(),flush=True);time.sleep(300)"],
      timeoutMs: 60_000, signal: user.signal }, chunk => {
      if (chunk.stream === "stdout") { output += chunk.data; if (output.includes("\n")) ready.resolve(); }
    }).then(result => { settled = true; return result; }, () => { rejected = true; settled = true; return undefined; });
    try {
      await guardedContainmentDeadline(ready.promise);
      const pid = Number(output.trim());
      expect(Number.isSafeInteger(pid) && pid > 1, "F5-R1 task reports a valid owned process identity").toBe(true);
      expect(await guardedContainmentDeadline(live(pid)), "F5-R1 real task is initially alive").toBe(true);
      const refused = await guardedContainmentDeadline(containWithAuthority.call(task, () => {
        if (++checks > 1) throw undefined;
      }));
      expect(refused.contained === false && refused.reason === "authority_revoked" && refused.containment === "unknown"
        && refused.processGroups === 0 && refused.scopeId === "guarded-user-cancel-task", "F5-R1 guarded operation resolves an unproved refusal").toBe(true);
      expect(checks === 2 && !settled && await guardedContainmentDeadline(live(pid)), "F5-R1 guarded refusal leaves an active real task for independent cancellation").toBe(true);
      user.abort();
      await guardedContainmentDeadline(guardedProcessStopped(pid));
      await guardedContainmentDeadline(running);
      expect(settled && !rejected && checks === 2, "F5-R1 user abort settles execution without consulting revoked authority").toBe(true);
      expect(!(await guardedContainmentDeadline(live(pid))), "F5-R1 user abort kills the task before any plain containment fallback").toBe(true);
    } finally {
      user.abort(); await guardedContainmentDeadline(task.contain()); await guardedContainmentDeadline(running);
    }
  }, 45_000);
});


/** Observe actual control dispatch without suppressing or delaying the real process path. */
function observeGuardedTaskControls(provider: LocalSandboxProvider): string[] {
  const controls = provider as unknown as { runSessionControl(script: string, stdin: string, gate?: () => boolean, onDispatch?: () => void): Promise<unknown> };
  const original = controls.runSessionControl.bind(provider); const actions: string[] = [];
  const spy = vi.spyOn(controls, "runSessionControl").mockImplementation((script, stdin, gate, onDispatch) => {
    const call = JSON.parse(stdin) as { action?: unknown };
    const record = (): void => { if (call.action === "kill-exec" || call.action === "contain") actions.push(call.action); }; if (!gate) record();
    return original(script, stdin, gate ? () => { if (!gate()) return false; record(); return true; } : undefined, onDispatch);
  });
  cleanups.push(async () => { spy.mockRestore(); });
  return actions;
}
