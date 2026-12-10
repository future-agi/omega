import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createLocalSandboxProvider } from "./local-provider.js";
import { createMachineExecSandboxProvider } from "../machine/machine-exec-provider.js";
import type { MachineRecord } from "../machine/types.js";
import { supportsSessionWorkspace, type SessionWorkspaceProvider } from "./session-workspace.js";
import type { SandboxProvider, SandboxWorkspaceAdoptionEpochProvider, SandboxWorkspaceCleanupRecoverer } from "./types.js";

type SessionProvider = SandboxProvider & SessionWorkspaceProvider & SandboxWorkspaceAdoptionEpochProvider & SandboxWorkspaceCleanupRecoverer;
function session(provider: SandboxProvider): SessionProvider {
  expect(supportsSessionWorkspace(provider)).toBe(true);
  return provider as SessionProvider;
}
const roots: string[] = [];
afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });
async function localBase(): Promise<string> { const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-session-"))); roots.push(root); return root; }

async function exercise(first: SessionProvider, replacement: () => SessionProvider, approvedBaseDir: string): Promise<void> {
  const scope = `session:${randomUUID()}`;
  const workspace = await first.createSessionWorkspace({ ownershipScope: scope, baseDir: approvedBaseDir });
  const initial = await first.inspectSessionWorkspace(workspace);
  // Lost create response: a new provider finds exactly the reserved handle, without a second directory.
  expect(await replacement().createSessionWorkspace({ ownershipScope: scope, baseDir: approvedBaseDir })).toEqual(workspace);
  const a = await first.writeWorkspaceFile(workspace, "a.txt", { content: Buffer.from("first"), expectedRevision: null });
  expect(a.sizeBytes).toBe(5);
  await expect(first.writeWorkspaceFile(workspace, "a.txt", { content: Buffer.from("collision"), expectedRevision: null })).rejects.toMatchObject({ code: "workspace_conflict" });
  const read = await first.readWorkspaceFile(workspace, "a.txt");
  expect(Buffer.from(read.content).toString()).toBe("first");
  const second = replacement();
  const prepared = await second.prepareWorkspaceAdoption(workspace, { approvedBaseDir, ownershipScope: scope });
  expect(prepared.recoveryToken).not.toBe(workspace.recoveryToken);
  await expect(second.exec(prepared, { command: "true" })).rejects.toBeDefined();
  // Crash after durable prepare: persisted prepared epoch can be prepared by the next daemon.
  let third = replacement();
  let recovered = await third.prepareWorkspaceAdoption(prepared, { approvedBaseDir, ownershipScope: scope });
  await third.commitWorkspaceAdoption(recovered, { approvedBaseDir, ownershipScope: scope });
  expect(await third.inspectSessionWorkspace(recovered)).toEqual(initial);
  await expect(first.exec(workspace, { command: "true" })).rejects.toBeDefined();
  await expect(second.commitWorkspaceAdoption(prepared, { approvedBaseDir, ownershipScope: scope })).rejects.toBeDefined();
  await expect(third.prepareWorkspaceAdoption(recovered, { approvedBaseDir, ownershipScope: "foreign" })).rejects.toBeDefined();
  expect(Buffer.from((await third.readWorkspaceFile(recovered, "a.txt")).content).toString()).toBe("first");
  await third.exec(recovered, { command: "sh", args: ["-c", "printf agent > a.txt; ln -s /etc outside"] });
  await expect(third.writeWorkspaceFile(recovered, "a.txt", { content: Buffer.from("lost update"), expectedRevision: read.revision })).rejects.toMatchObject({ code: "workspace_conflict" });
  for (const escaped of ["../escape", "outside/passwd", "/etc/passwd", "a\\b", "a\0b"]) {
    await expect(third.readWorkspaceFile(recovered, escaped)).rejects.toMatchObject({ code: "workspace_path_refused" });
  }
  await expect(third.readWorkspaceFile(recovered, "missing")).rejects.toMatchObject({ code: "workspace_not_found" });
  await expect(third.readWorkspaceFile(recovered, "a.txt", 1)).rejects.toMatchObject({ code: "workspace_too_large" });
  const listing = await third.listWorkspaceDirectory(recovered, ".", 1);
  expect(listing.entries).toHaveLength(1); expect(listing.truncated).toBe(true);
  let task = await third.createWorkspaceTaskScope(recovered, "task-A");
  const user = await third.exec(recovered, { command: "python3", args: ["-c", "import subprocess; p=subprocess.Popen(['sleep','300'],start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);print(p.pid)"] });
  const userPid = Number(user.stdout.trim());
  expect(userPid).toBeGreaterThan(1);
  try {
    const result = await task.exec({ command: "sh", args: ["-c", "sleep 300 </dev/null >/dev/null 2>&1 & echo $!"], timeoutMs: 5000 });
    expect(result.exitCode).toBe(0);
    const taskPid = Number(result.stdout.trim());
    expect(taskPid).toBeGreaterThan(1);
    const live = await third.exec(recovered, { command: "kill", args: ["-0", String(taskPid)] });
    expect(live.exitCode).toBe(0);
    // Replace the daemon/provider while a successful command's background child is still live.
    const fourth = replacement();
    recovered = await fourth.prepareWorkspaceAdoption(recovered, { approvedBaseDir, ownershipScope: scope });
    await fourth.commitWorkspaceAdoption(recovered, { approvedBaseDir, ownershipScope: scope });
    third = fourth;
    task = await third.createWorkspaceTaskScope(recovered, "task-A");
    const receipt = await task.contain();
    expect(receipt.contained, receipt.reason).toBe(true);
    expect(receipt.processGroups).toBeGreaterThan(0);
    expect(await task.contain()).toEqual(receipt);
    await expect(task.exec({ command: "true" })).rejects.toMatchObject({ code: "workspace_busy" });
    // A crash between containment and durable lease release must allow cleanup replay, never execution.
    const fifth = replacement();
    recovered = await fifth.prepareWorkspaceAdoption(recovered, { approvedBaseDir, ownershipScope: scope });
    await fifth.commitWorkspaceAdoption(recovered, { approvedBaseDir, ownershipScope: scope });
    third = fifth;
    task = await third.createWorkspaceTaskScope(recovered, "task-A");
    await expect(task.exec({ command: "true" })).rejects.toMatchObject({ code: "workspace_busy" });
    const replay = await task.contain();
    expect(replay.contained, replay.reason).toBe(true);
    expect(replay.processGroups).toBe(0);
    expect(await task.contain()).toEqual(replay);
    await expect(task.exec({ command: "true" })).rejects.toMatchObject({ code: "workspace_busy" });
    const check = await third.exec(recovered, { command: "python3", args: ["-c", "import os,subprocess,sys; p=int(sys.argv[1]); r=subprocess.run(['ps','-o','stat=','-p',str(p)],capture_output=True,text=True); print('live' if r.returncode==0 and r.stdout.strip() and not r.stdout.strip().startswith('Z') else 'dead')", String(taskPid)] });
    expect(check.stdout.trim()).toBe("dead");
    expect((await third.exec(recovered, { command: "kill", args: ["-0", String(userPid)] })).exitCode).toBe(0);
  } finally {
    await task.contain();
    await third.exec(recovered, { command: "kill", args: ["-9", String(userPid)] });
  }
  if (third.kind === "machine-exec") {
    const daemonTask = await third.createWorkspaceTaskScope(recovered, "task-daemonized-child");
    try {
      const run = await daemonTask.exec({ command: "python3", args: ["-c", "import subprocess; p=subprocess.Popen(['sleep','300'],start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);print(p.pid)"] });
      expect(run.exitCode).toBe(0);
      const pid = Number(run.stdout.trim()); expect(pid).toBeGreaterThan(1);
      expect((await daemonTask.contain()).contained).toBe(true);
      const check = await third.exec(recovered, { command: "python3", args: ["-c", "import subprocess,sys; r=subprocess.run(['ps','-o','stat=','-p',sys.argv[1]],capture_output=True,text=True);print('dead' if r.returncode or not r.stdout.strip() or r.stdout.strip().startswith('Z') else 'live')", String(pid)] });
      expect(check.stdout.trim()).toBe("dead");
    } finally { await daemonTask.contain(); }
  }
  const timed = await third.createWorkspaceTaskScope(recovered, "task-timeout");
  try {
    const result = await timed.exec({ command: "python3", args: ["-c", "import time;time.sleep(30)"], timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect((await timed.contain()).contained).toBe(true);
  } finally { await timed.contain(); }

  const canceled = await third.createWorkspaceTaskScope(recovered, "task-cancel");
  try {
    const controller = new AbortController();
    let begun!: () => void; const ready = new Promise<void>((resolve) => { begun = resolve; });
    const running = canceled.exec({ command: "python3", args: ["-u", "-c", "import time;print('started',flush=True);time.sleep(30)"], signal: controller.signal }, (output) => { if (output.data.includes("started")) begun(); });
    await ready;
    controller.abort(new Error("task owner canceled"));
    const result = await running;
    expect(result.cancelled).toBe(true);
    expect((await canceled.contain()).contained).toBe(true);
  } finally { await canceled.contain(); }

  const launch = await third.exec(recovered, { command: "python3", args: ["-c", `import json,os,socket
s=socket.socket();s.bind(('127.0.0.1',0));s.listen(8)
pid=os.fork()
if pid:
 print(json.dumps({'pid':pid,'port':s.getsockname()[1]}));s.close()
else:
 os.setsid();fd=os.open('/dev/null',os.O_RDWR)
 for n in (0,1,2):os.dup2(fd,n)
 while True:
  c,_=s.accept()
  try:
   while True:
    data=c.recv(65536)
    if not data:break
    c.sendall(data)
  except (ConnectionResetError,BrokenPipeError):pass
  finally:c.close()
`] });
  const listener = JSON.parse(launch.stdout) as { pid: number; port: number };
  try {
    const exchange = async (payload: Buffer): Promise<void> => {
      const stream = await third.openWorkspaceTransport(recovered, { port: listener.port });
      const data = once(stream, "data");
      stream.write(payload);
      expect((await data)[0]).toEqual(payload);
      const closed = new Promise<void>((resolve) => stream.once("close", resolve));
      stream.destroy(); await closed;
    };
    await exchange(Buffer.from([0, 255, 1, 42]));
    await exchange(Buffer.from("same resident server after transport detach"));
    const controller = new AbortController(); const reason = new Error("owned transport abort");
    const stream = await third.openWorkspaceTransport(recovered, { port: listener.port, signal: controller.signal });
    const closed = new Promise<void>((resolve) => stream.once("close", resolve));
    controller.abort(reason); await closed;
    await expect(third.openWorkspaceTransport(recovered, { port: listener.port, signal: controller.signal })).rejects.toBe(reason);
    await exchange(Buffer.from("still resident after cancellation"));
  } finally { await third.exec(recovered, { command: "kill", args: ["-9", String(listener.pid)] }); }
  await third.destroyWorkspace(recovered);
  await expect(third.inspectSessionWorkspace(recovered)).rejects.toBeDefined();
  await replacement().recoverWorkspaceCleanup(recovered, { approvedBaseDir, ownershipScope: scope });
  await expect(replacement().createSessionWorkspace({ ownershipScope: scope, baseDir: approvedBaseDir })).rejects.toMatchObject({ code: "workspace_unavailable" });
}

describe("persistent session workspace actual provider", () => {
  it("keeps a local directory through prepared restart, fences old epochs and confines revisioned file I/O", async () => {
    const baseDir = await localBase();
    await exercise(session(createLocalSandboxProvider({ baseDir })), () => session(createLocalSandboxProvider({ baseDir })), baseDir);
  }, 30_000);

  it("single-allocates concurrent lost responses and refuses an unsealed existing allocation", async () => {
    const baseDir = await localBase(); const owner = session(createLocalSandboxProvider({ baseDir }));
    const peer = session(createLocalSandboxProvider({ baseDir }));
    const spec = { ownershipScope: `allocation:${randomUUID()}`, baseDir };
    const [one, two] = await Promise.all([owner.createSessionWorkspace(spec), peer.createSessionWorkspace(spec)]);
    expect(two).toEqual(one);
    const dirs = (await readdir(baseDir)).filter((name) => name.startsWith("omega-session-"));
    expect(dirs).toHaveLength(1);
    // Simulate a crash/corruption before proof sealing; the reserved directory must not be guessed or replaced.
    await rm(path.join(baseDir, ".omega-session-ownership", `${one.id}.json`));
    await expect(session(createLocalSandboxProvider({ baseDir })).createSessionWorkspace(spec)).rejects.toMatchObject({ code: "workspace_unavailable" });
    expect((await readdir(baseDir)).filter((name) => name.startsWith("omega-session-"))).toEqual(dirs);
  });

  it("refuses a replaced local directory", async () => {
    const baseDir = await localBase(); const provider = session(createLocalSandboxProvider({ baseDir }));
    const workspace = await provider.createSessionWorkspace({ ownershipScope: "session-replaced" });
    await rm(workspace.rootDir, { recursive: true });
    await symlink(baseDir, workspace.rootDir);
    await expect(provider.inspectSessionWorkspace(workspace)).rejects.toBeDefined();
    await expect(provider.destroyWorkspace(workspace)).rejects.toBeDefined();
    await writeFile(path.join(baseDir, "untouched"), "survives");
  });

  it.skipIf(process.env.OMEGA_TEST_SESSION_MACHINE !== "1")("proves real Docker instance ownership, restart and I/O without host fallback", async () => {
    const machineId = `session-proof-${randomUUID()}`; const nonce = randomUUID(); const name = `omega-${machineId}`;
    const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const instance = docker("run", "-d", "--network", "none", "--name", name, "--label", `omega.machine.id=${machineId}`, "--label", `omega.machine.nonce=${nonce}`, "omega-agent:multinode-a1");
    const record: MachineRecord = { protocol: "omega-machine/v1", machineId, ownershipNonce: nonce, providerRef: name, state: "bound", desiredState: "ready", tenantId: "session-proof", driverKind: "docker", isolationClass: "container", templateId: "test", region: "local", createdAtMs: 0, updatedAtMs: 0 };
    try {
      await exercise(session(createMachineExecSandboxProvider({ machine: record })), () => session(createMachineExecSandboxProvider({ machine: record })), "/workspaces");
      const owner = session(createMachineExecSandboxProvider({ machine: record }));
      const workspace = await owner.createSessionWorkspace({ ownershipScope: "pinned" });
      expect((await owner.inspectSessionWorkspace(workspace)).machine.instanceId).toBe(instance);
      docker("rm", "-f", name);
      docker("run", "-d", "--network", "none", "--name", name, "--label", `omega.machine.id=${machineId}`, "--label", `omega.machine.nonce=${nonce}`, "omega-agent:multinode-a1");
      await expect(owner.inspectSessionWorkspace(workspace)).rejects.toMatchObject({ code: "workspace_unavailable" });
      const wrong = session(createMachineExecSandboxProvider({ machine: { ...record, ownershipNonce: "foreign" } }));
      await expect(wrong.createSessionWorkspace({ ownershipScope: "foreign" })).rejects.toMatchObject({ code: "workspace_unavailable" });
    } finally { docker("rm", "-f", name); }
  }, 60_000);
});
