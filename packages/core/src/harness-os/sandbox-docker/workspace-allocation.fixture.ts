import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownField, regExpTest } from "../../own-fields.js";
import { createContainerSandboxProvider } from "./provider.js";
import type { ContainerSandboxProviderConfig, ContainerWorkspaceAllocationCut, SandboxWorkspace } from "./types.js";
import type { SandboxWorkspaceAllocationRequest } from "../sandbox/types.js";

export interface AllocationFixture { readonly scratch: string; readonly baseDir: string; readonly runtime: string; readonly calls: string; readonly request: SandboxWorkspaceAllocationRequest }
export interface ChildPlan {
  readonly mode: "create" | "live" | "race" | "mirror" | "compact" | "reconcile" | "rollback";
  readonly cut?: ContainerWorkspaceAllocationCut;
  readonly occurrence?: number;
  readonly pause?: boolean;
  readonly legacy?: boolean;
  readonly corrupt?: "temp" | "torn" | "gap" | "owner" | "final" | "intermediate" | "beyond-final" | "after-settled";
}
export function fixture(): AllocationFixture {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-allocation-")));
  chmodSync(scratch, 0o700);
  const baseDir = path.join(scratch, "private-base"); mkdirSync(baseDir, { mode: 0o700 });
  const runtime = path.join(scratch, "runtime.sh"), calls = path.join(scratch, "runtime-calls");
  writeFileSync(runtime, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(calls)}\nif [ "$1" = ps ]; then exit 0; fi\nexit 42\n`, { mode: 0o700 });
  return { scratch, baseDir, runtime, calls, request: { allocationKey: "allocation-under-test", ownershipScope: "test-scope", approvedBaseDir: baseDir } };
}
export function provider(f: AllocationFixture, config: Partial<ContainerSandboxProviderConfig> = {}) {
  return createContainerSandboxProvider({ baseDir: f.baseDir, binaryPath: f.runtime, workspaceDeletion: { mode: "portable" }, ...config });
}
export function options(f: AllocationFixture) { return { ownershipScope: f.request.ownershipScope, approvedBaseDir: f.baseDir }; }
export function ledgerPaths(f: AllocationFixture, key = f.request.allocationKey): { digest: string; shard: string } {
  const digest = createHash("sha256").update(f.request.ownershipScope).update("\0").update(key).digest("hex");
  return { digest, shard: path.join(f.baseDir, ".omega-container-workspace-ownership", "allocations", digest.slice(0, 2)) };
}
export function reservation(f: AllocationFixture, key = f.request.allocationKey): object {
  const { digest, shard } = ledgerPaths(f, key);
  const result: unknown = JSON.parse(readFileSync(path.join(shard, `${digest}.1`), "utf8"));
  if (typeof result !== "object" || result === null) throw new Error("Reservation fixture is unavailable.");
  return result;
}
export function reservedRoot(f: AllocationFixture, key = f.request.allocationKey): string {
  const rootName = ownField(ownField(reservation(f, key), "identity"), "rootName");
  if (typeof rootName !== "string") throw new Error("Reserved root fixture is unavailable.");
  return path.join(f.baseDir, rootName);
}
/** Test evidence is a boolean; no path, marker, token, file bytes, or error object reaches assertion diffs. */
export function baseInvariant(f: AllocationFixture): boolean {
  const allowed = new Set<string>([".omega-container-workspace-ownership"]);
  const ledger = path.join(f.baseDir, ".omega-container-workspace-ownership", "allocations");
  if (existsSync(ledger)) for (const shard of readdirSync(ledger)) for (const name of readdirSync(path.join(ledger, shard))) {
    if (!regExpTest(/^[a-f0-9]{64}\.1$/u, name)) continue;
    const value: unknown = JSON.parse(readFileSync(path.join(ledger, shard, name), "utf8"));
    const rootName = ownField(ownField(value, "identity"), "rootName");
    if (typeof rootName === "string") allowed.add(rootName);
  }
  return readdirSync(f.baseDir).every((name) => allowed.has(name) || regExpTest(/^\.omega-csbx-trash-[a-f0-9]{32}$/u, name));
}
/** Snapshot only for equality; callers assert its equality, never either snapshot's contents. */
export function snapshot(directory: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name), info = lstatSync(full, { bigint: true });
      hash.update(name).update(String(info.mode)).update(String(info.ino));
      if (info.isDirectory()) walk(full); else if (info.isFile()) hash.update(readFileSync(full));
    }
  };
  walk(directory); return hash.digest("hex");
}
/** True when the operation throws. With `codes`, a throw of any other error code does not count as a refusal (a wrong-reason failure is not a pass). */
export async function refused(operation: () => Promise<unknown>, codes?: readonly string[]): Promise<boolean> {
  try { await operation(); return false; } catch (error) { return codes === undefined || (error as { code?: unknown }).code !== undefined && codes.includes(String((error as { code?: unknown }).code)); }
}
export async function waitFor(predicate: () => boolean, message = "Child did not reach its barrier."): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}
export interface RunningChild { readonly process: ChildProcess; readonly done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>; readonly label: string }
export function launch(f: AllocationFixture, plan: ChildPlan, label = "child", actor = new URL("./workspace-allocation.child.ts", import.meta.url)): RunningChild {
  const input = path.join(f.scratch, `plan-${label}.json`);
  writeFileSync(input, JSON.stringify({ fixture: f, plan, label }), { mode: 0o600 });
  const childPath = fileURLToPath(actor);
  const child = spawn(process.execPath, ["--import", "tsx", childPath, input], {
    cwd: path.dirname(childPath), stdio: "ignore",
    env: { PATH: ownField(process.env, "PATH") ?? "/usr/bin:/bin", TMPDIR: os.tmpdir() }
  });
  const done = boundedChildExit(child);
  // Every process wait, including teardown, has a deadline and owns only this exact child.
  // stdout/stderr stay ignored; a child failure never serializes its handles or marker bytes.
  // The deadline kills only the ChildProcess this fixture spawned.
  return { process: child, done, label };
}
export function signalFile(f: AllocationFixture, name: string): void { writeFileSync(path.join(f.scratch, name), "ready", { mode: 0o600 }); }
export function hasSignal(f: AllocationFixture, name: string): boolean { return existsSync(path.join(f.scratch, name)); }
export function childResult(f: AllocationFixture, label: string): { allocated: boolean; refused: boolean; liveOwnerNamed: boolean; gen: number } {
  const value: unknown = JSON.parse(readFileSync(path.join(f.scratch, `result-${label}.json`), "utf8"));
  return { allocated: ownField(value, "allocated") === true, refused: ownField(value, "refused") === true,
    liveOwnerNamed: ownField(value, "liveOwnerNamed") === true, gen: Number(ownField(value, "gen")) };
}
export function readHandle(f: AllocationFixture): SandboxWorkspace {
  // A real provider-returned handle in a private fixture, never synthetic authority.
  return JSON.parse(readFileSync(path.join(f.scratch, "handle.json"), "utf8")) as SandboxWorkspace;
}
export async function stopChild(child: RunningChild): Promise<void> {
  if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill("SIGKILL");
  await child.done;
}
export function cleanFixture(f: AllocationFixture): void {
  const unlock = (directory: string): void => {
    if (!existsSync(directory)) return;
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory)) unlock(path.join(directory, entry));
  };
  unlock(f.scratch);
  rmSync(f.scratch, { recursive: true, force: true });
}

function boundedChildExit(child: ChildProcess): RunningChild["done"] {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      reject(new Error("Allocation child exceeded its exit deadline."));
    }, 60_000);
    child.once("error", () => { clearTimeout(timer); reject(new Error("Allocation child could not start.")); });
    child.once("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}
