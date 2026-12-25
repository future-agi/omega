import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownCopy, ownField } from "../../own-fields.js";
import { createContainerSandboxProvider } from "./provider.js";
import { buildRunArgs } from "./run-args.js";
import { ContainerSandboxError, type ContainerSandboxProviderConfig, type ContainerWorkspaceRemovalPreparation, type ContainerWorkspaceRemovalTarget, type SandboxWorkspace } from "./types.js";

export interface PreparationFixture {
  readonly scratch: string;
  readonly baseDir: string;
  readonly runtime: string;
  readonly calls: string;
  readonly state: string;
  readonly observations: ContainerWorkspaceRemovalTarget[][];
}
export type RuntimeFailure = "none" | "ps-unavailable" | "rm-fails" | "survives" | "absence-unavailable" | "late-survivor";
interface FakeContainer { readonly id: string; readonly labels: Readonly<Record<string, string>>; readonly root: string }
interface RuntimeState { readonly containers: readonly FakeContainer[]; readonly failure: RuntimeFailure; readonly removed: boolean }

/** Stateful Docker-shaped CLI, not a daemon claim. Its containers derive labels and binds from real issued handles.
 * No argument/token is logged: events contain only command/outcome and fixed full-ID fixture identifiers.
 */
export function fixture(): PreparationFixture {
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-preparation-r4-")));
  chmodSync(scratch, 0o700);
  const baseDir = path.join(scratch, "private-base"); mkdirSync(baseDir, { mode: 0o700 });
  const runtime = path.join(scratch, "runtime.cjs"), state = path.join(scratch, "runtime-state.json"), calls = path.join(scratch, "runtime-events");
  writeFileSync(state, JSON.stringify({ containers: [], failure: "none", removed: false }), { mode: 0o600 });
  writeFileSync(runtime, `#!${process.execPath}\n` + String.raw`
const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const statePath = ${JSON.stringify(state)}, callsPath = ${JSON.stringify(calls)};
const own = (value, key) => Object.getOwnPropertyDescriptor(value ?? {}, key)?.value;
const state = JSON.parse(readFileSync(statePath, "utf8")), args = process.argv.slice(2);
const event = (name) => appendFileSync(callsPath, name + "\n", { mode: 0o600 });
const save = () => writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
const containers = own(state, "containers"), failure = own(state, "failure");
if (args[0] === "ps") {
  if (failure === "ps-unavailable") { event("ps:unavailable"); process.exit(1); }
  const filters = [];
  for (let i = 0; i < args.length; i++) if (args[i] === "--filter") filters.push(args[++i]);
  const matched = containers.filter((container) => filters.every((filter) => {
    if (typeof filter !== "string" || !filter.startsWith("label=")) return false;
    const split = filter.indexOf("=", 6);
    return split > 6 && own(own(container, "labels"), filter.slice(6, split)) === filter.slice(split + 1);
  }));
  if (failure === "late-survivor" && own(state, "removed") === true) {
    event("ps:survivor"); process.stdout.write("e".repeat(64) + "\n"); process.exit(0);
  }
  event(matched.length === 0 ? "ps:empty" : "ps:found");
  for (const container of matched) process.stdout.write(own(container, "id") + "\n");
  process.exit(0);
}
if (args[0] === "inspect") {
  const id = args[args.length - 1], container = containers.find((candidate) => own(candidate, "id") === id);
  if (!container) {
    if (failure === "absence-unavailable" && own(state, "removed") === true) {
      event("inspect:unavailable:" + id); process.stderr.write("daemon unavailable\n"); process.exit(1);
    }
    event("inspect:absent:" + id); process.stderr.write("Error: No such container\n"); process.exit(1);
  }
  event("inspect:found:" + id);
  process.stdout.write(JSON.stringify([{ Id: id, Config: { Labels: own(container, "labels") },
    Mounts: [{ Type: "bind", Source: own(container, "root"), Destination: "/workspace", RW: true }] }]));
  process.exit(0);
}
if (args[0] === "rm" && args[1] === "-f") {
  const id = args[2];
  if (!containers.some((container) => own(container, "id") === id)) process.exit(1);
  if (failure === "rm-fails") { event("rm:failed:" + id); process.exit(1); }
  event("rm:" + id);
  if (failure !== "survives") {
    state.containers = containers.filter((container) => own(container, "id") !== id);
    state.removed = true; save();
  }
  process.exit(0);
}
event("unexpected"); process.exit(42);
`, { mode: 0o700 });
  return { scratch, baseDir, runtime, state, calls, observations: [] };
}

/** Every ordinary provider in the suite has its own counter, including the original owner. */
export function observedProvider(
  f: PreparationFixture,
  behaviour: ContainerWorkspaceRemovalPreparation = async () => undefined,
  config: Omit<ContainerSandboxProviderConfig, "workspaceRemovalPreparation"> = {}
) {
  const seen: ContainerWorkspaceRemovalTarget[] = [];
  f.observations.push(seen);
  const provider = createContainerSandboxProvider({
    baseDir: f.baseDir, binaryPath: f.runtime, workspaceDeletion: { mode: "portable" }, ...config,
    workspaceRemovalPreparation: async (target) => { seen.push(target); await behaviour(target); }
  });
  return { provider, seen };
}
export const options = (f: PreparationFixture) => ({ approvedBaseDir: f.baseDir, ownershipScope: "container" });
export const request = (f: PreparationFixture) => ({ ...options(f), allocationKey: "preparation-allocation" });
export function markerPath(f: PreparationFixture, workspace: SandboxWorkspace): string {
  const key = createHash("sha256").update(ownField(workspace, "id")!).digest("hex");
  return path.join(f.baseDir, ".omega-container-workspace-ownership", `${key}.json`);
}
export function trashPath(f: PreparationFixture, workspace: SandboxWorkspace): string {
  const suffix = createHash("sha256").update(ownField(workspace, "providerId")!).digest("hex").slice(0, 32);
  return path.join(f.baseDir, `.omega-csbx-trash-${suffix}`, `${ownField(workspace, "id")!}-${ownField(workspace, "recoveryToken")!}`);
}
export function preparationCount(f: PreparationFixture): number { return f.observations.reduce((sum, seen) => sum + seen.length, 0); }
export function runtimeEvents(f: PreparationFixture): string[] {
  return existsSync(f.calls) ? readFileSync(f.calls, "utf8").split("\n").filter(Boolean) : [];
}
export function addContainer(f: PreparationFixture, workspace: SandboxWorkspace, digit: "a" | "b" = "a"): string {
  const state = readRuntimeState(f), id = digit.repeat(64);
  const root = ownField(workspace, "rootDir")!;
  if (!lstatSync(root).isDirectory()) throw new Error("Runtime fixture requires a real workspace bind.");
  // As every container with these labels, it comes from a command line that Core built.
  buildRunArgs(createContainerSandboxProvider({ baseDir: f.baseDir, binaryPath: f.runtime }).isolationPolicy, {
    containerName: `standing-${digit}`, workspaceId: ownField(workspace, "id")!, providerId: ownField(workspace, "providerId")!,
    ownershipNonce: ownField(workspace, "recoveryToken")!, launchNonce: "fixture", workspaceHostRoot: root,
    containerWorkdir: "/workspace", network: "none", envArgs: [], command: "true", commandArgs: []
  });
  const container: FakeContainer = { id, root, labels: {
    "omega.sandbox": "1", "omega.sandbox.workspace": ownField(workspace, "id")!,
    "omega.sandbox.provider": ownField(workspace, "providerId")!, "omega.sandbox.ownership": ownField(workspace, "recoveryToken")!
  } };
  writeRuntimeState(f, { ...state, containers: [...state.containers, container] });
  return id;
}
export function setRuntimeFailure(f: PreparationFixture, failure: RuntimeFailure): void { writeRuntimeState(f, { ...readRuntimeState(f), failure }); }
export function runtimeEmpty(f: PreparationFixture): boolean { return readRuntimeState(f).containers.length === 0; }
function readRuntimeState(f: PreparationFixture): RuntimeState { return ownCopy(JSON.parse(readFileSync(f.state, "utf8"))) as RuntimeState; }
function writeRuntimeState(f: PreparationFixture, state: RuntimeState): void { writeFileSync(f.state, JSON.stringify(state), { mode: 0o600 }); }

/** Compare only the resulting digest boolean in assertions. Contents, names, and tokens never reach matcher output.
 * Includes directory/file/link identity, ownership, mode, and file bytes. Unreadable directories are represented without
 * changing permissions; atime/ctime are intentionally omitted because the proof itself reads files.
 */
export function snapshot(directory: string): string {
  const hash = createHash("sha256");
  const walk = (entry: string): void => {
    const info = lstatSync(entry, { bigint: true });
    hash.update(JSON.stringify([path.relative(directory, entry), String(info.dev), String(info.ino), String(info.mode), String(info.uid), String(info.gid)]));
    if (info.isSymbolicLink()) { hash.update(readlinkSync(entry)); return; }
    if (info.isFile()) { hash.update(readFileSync(entry)); return; }
    if (!info.isDirectory()) return;
    let names: string[];
    try { names = readdirSync(entry).sort(); }
    catch (error) { if (ownField(error, "code") !== "EACCES") throw error; hash.update("unreadable"); return; }
    for (const name of names) walk(path.join(entry, name));
  };
  walk(directory); return hash.digest("hex");
}
export function cleanFixture(f: PreparationFixture): void {
  const unlock = (entry: string): void => {
    const info = lstatSync(entry);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    chmodSync(entry, 0o700);
    for (const name of readdirSync(entry)) unlock(path.join(entry, name));
  };
  unlock(f.scratch); rmSync(f.scratch, { recursive: true, force: true });
}
export async function deadline<T>(pending: Promise<T>, milliseconds = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Preparation regression deadline exceeded.")), milliseconds);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
export function barrier(): { readonly wait: Promise<void>; release(): void } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}
export type Attempt<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };
export async function attempt<T>(operation: () => Promise<T>, milliseconds = 15_000): Promise<Attempt<T>> {
  try { return { ok: true, value: await deadline(operation(), milliseconds) }; }
  catch (error) { return { ok: false, error }; }
}
export async function success<T>(operation: () => Promise<T>): Promise<T> {
  const result = await attempt(operation);
  if (!result.ok) throw new Error("Public preparation lifecycle operation unexpectedly failed.");
  return result.value;
}
export function hasCode(error: unknown, codes: readonly string[] = ["unsafe_destroy", "invalid_workspace"]): boolean {
  if (error instanceof ContainerSandboxError) return codes.includes(ownField(error, "code")!);
  if (!(error instanceof AggregateError)) return false;
  const errors = ownField(error, "errors");
  return (Array.isArray(errors) && errors.some((cause: unknown) => hasCode(cause, codes))) || hasCode(ownField(error, "cause"), codes);
}
export async function typedRefusal(operation: () => Promise<unknown>, codes?: readonly string[]): Promise<boolean> {
  const result = await attempt(operation);
  return !result.ok && hasCode(result.error, codes);
}
