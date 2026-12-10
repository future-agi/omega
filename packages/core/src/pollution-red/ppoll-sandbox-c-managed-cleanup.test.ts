/**
 * PPOLL-SANDBOX-c FINAL 2, HIGH-2: the managed sandbox reads a record's `workspace` and `pendingCleanup`
 * as the record holds them wherever the record may lack them: destroy, the hibernate cleanup retry, resume, the activity
 * stamp (`touch`, `ensureActive`, a service start or stop), the restart fence, recovery, the service list and the SQLite
 * store's cleanup step.
 *
 * Only a live (active or frozen) record holds a `workspace`, and only a record whose provider cleanup is unconfirmed holds
 * a `pendingCleanup`. At a0eaa00d66 (and before 18316332dc), in a process that never calls hardenIntrinsics(), these sites
 * read both with plain reads, so a workspace handle only Object.prototype held was taken as the record's:
 * - `destroy` and `hibernate` of a hibernated sandbox asked the provider to delete that workspace, and `resume` refused
 *   with cleanup_pending;
 * - the activity stamp copied it into the record: into a hibernated record as unconfirmed cleanup, where it stayed after
 *   the pollution was gone, and an active record failed with corrupt_state (a service start after the service came up);
 * - the restart fence took it as an active record's binding, and recovery adopted it for a record that held none;
 * - the SQLite store wrote a cleanup confirmation as a new row carrying that workspace id, and the service list named it
 *   as a hibernated sandbox's workspace.
 *
 * The inherited handle is a copy of another live sandbox's own workspace (the victim's), so each case shows whether that
 * workspace is handed to the provider, made durable or deleted. The provider is the REAL local provider with
 * `destroyWorkspace` recorded (and then run) and its service verbs replaced by recorders. Object.prototype is polluted only
 * around the managed calls under test, in `value` and `accessor` mode; each case also runs on a clean prototype as its
 * control. No model call and no network.
 */
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installPollution, type PollutionMode } from "../../../../scripts/lib/pollution-harness.mjs";
import { createArtifactFs, type ArtifactFS } from "../harness-os-artifact-fs.js";
import { createLocalSandboxProvider, type SandboxProvider, type SandboxWorkspace, type ServiceRecord } from "../harness-os-sandbox.js";
import {
  createManagedSandbox,
  createManagedSandboxSqliteStateStore,
  type ManagedSandbox,
  type ManagedSandboxDeps
} from "../harness-os/managed-sandbox/index.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (file: string) => { prepare(sql: string): { all(...params: unknown[]): unknown[] }; close(): void };
};

/** How a case runs its polluted calls: with Object.prototype[field] holding the victim's handle, or on a clean prototype. */
type Pollute = <T>(handle: SandboxWorkspace, run: () => Promise<T> | T) => Promise<T>;
interface Condition {
  readonly name: string;
  readonly pollute: Pollute;
}

const clean: Condition = { name: "control, clean prototype", pollute: async (_handle, run) => run() };
const CONDITIONS: readonly Condition[] = [
  clean,
  ...(["pendingCleanup", "workspace"] as const).flatMap((field) =>
    (["value", "accessor"] as const satisfies readonly PollutionMode[]).map((mode): Condition => ({
      name: `Object.prototype.${field} (${mode})`,
      pollute: async (handle, run) => {
        const restore = installPollution({ mode, fields: [field], values: { [field]: { ...handle } }, ...(mode === "value" ? { enumerable: true } : {}) });
        try {
          return await run();
        } finally {
          restore();
        }
      }
    }))
  )
];

function serviceRecord(workspace: SandboxWorkspace, id: string, status: "running" | "killed"): ServiceRecord {
  const at = new Date().toISOString();
  return status === "running"
    ? { id, workspaceId: workspace.id, status, providerKind: "local", ports: [{ containerPort: 4100, protocol: "tcp", hostPort: 4100, host: "127.0.0.1" }], startedAt: at }
    : { id, workspaceId: workspace.id, status, providerKind: "local", ports: [], startedAt: at, stoppedAt: at };
}

interface Rig {
  readonly provider: SandboxProvider;
  /** The id of every workspace the runtime asked the provider to delete. */
  readonly destroyed: string[];
}

/** The local provider with `destroyWorkspace` recorded (then run) and its service verbs recorded (none runs anything). */
function rig(base: SandboxProvider): Rig {
  const destroyed: string[] = [];
  const provider = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "destroyWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          destroyed.push(workspace.id);
          await target.destroyWorkspace(workspace);
        };
      }
      if (prop === "startService") return async (workspace: SandboxWorkspace, input: { readonly id: string }) => serviceRecord(workspace, input.id, "running");
      if (prop === "stopService") return async (workspace: SandboxWorkspace, id: string) => serviceRecord(workspace, id, "killed");
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
  return { provider, destroyed };
}

let baseDir: string;
let artifactRoot: string;
let managedRoot: string;
let artifacts: ArtifactFS;

beforeEach(() => {
  baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-ppoll-c-clean-base-"));
  artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-ppoll-c-clean-art-"));
  managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-ppoll-c-clean-root-"));
  artifacts = createArtifactFs({ root: artifactRoot });
});

afterEach(async () => {
  for (const dir of [baseDir, artifactRoot, managedRoot]) await rm(dir, { recursive: true, force: true });
});

const runtime = (r: Rig, extra: Partial<ManagedSandboxDeps> = {}): ManagedSandbox =>
  createManagedSandbox({ provider: r.provider, artifacts, rootDir: managedRoot, ...extra });

/** Every registry line for `id`, as the file holds it. */
function linesOnDisk(id: string): Record<string, unknown>[] {
  return readFileSync(path.join(managedRoot, "registry.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record.id === id);
}
const lastOnDisk = (id: string): Record<string, unknown> => linesOnDisk(id).at(-1)!;
/** Whether any registry line for `id` ever held the handle `handle`. */
const everHeld = (id: string, handle: SandboxWorkspace): boolean => linesOnDisk(id).some((line) => JSON.stringify(line).includes(handle.id));
const outcome = (pending: Promise<{ readonly state: string }>): Promise<string> =>
  pending.then((record) => `resolved ${record.state}`, (error: { readonly code?: string; readonly message?: string }) => `rejected ${error.code ?? error.message}`);

/** A live sandbox (the victim) and a hibernated one (`box`) on one runtime; the provider's record of deletes starts empty. */
async function besideVictim(r: Rig, m: ManagedSandbox): Promise<SandboxWorkspace> {
  const victim = await m.allocate({ id: "victim" });
  await m.allocate({ id: "box" });
  await m.startService("box", { id: "web", command: "recorded-server", argv: [], ports: [{ containerPort: 4100 }] });
  await m.hibernate("box");
  r.destroyed.length = 0;
  return victim.workspace!;
}

describe("PPOLL-SANDBOX-c FINAL 2: a record's workspace and pendingCleanup as the record holds them", () => {
  for (const condition of CONDITIONS) {
    const { name, pollute } = condition;

    it(`${name}: destroy of a hibernated sandbox never hands the provider, or makes durable, a handle the record does not hold`, async () => {
      const r = rig(createLocalSandboxProvider({ baseDir }));
      const m = runtime(r);
      const victim = await besideVictim(r, m);
      // At a0eaa00d66, under Object.prototype.pendingCleanup, the tombstone took the inherited handle as unconfirmed
      // cleanup and the provider deleted the victim's workspace.
      const destroyed = await outcome(pollute(victim, () => m.destroy("box")));
      expect.soft(existsSync(victim.rootDir), "the victim's workspace is still there").toBe(true);
      expect.soft(r.destroyed, "workspaces the provider was asked to delete").toEqual([]);
      expect.soft(everHeld("box", victim), "a registry line held the victim's handle").toBe(false);
      expect.soft(destroyed).toBe("resolved destroyed");
      expect.soft(lastOnDisk("box")).toMatchObject({ state: "destroyed" });
      expect.soft(Object.hasOwn(lastOnDisk("box"), "pendingCleanup")).toBe(false);
    });

    it(`${name}: hibernate of a hibernated sandbox is refused as not active, and never hands the provider that handle`, async () => {
      const r = rig(createLocalSandboxProvider({ baseDir }));
      const m = runtime(r);
      const victim = await besideVictim(r, m);
      // At a0eaa00d66, under Object.prototype.pendingCleanup, the cleanup retry deleted the victim's workspace and resolved.
      const hibernated = await outcome(pollute(victim, () => m.hibernate("box")));
      expect.soft(existsSync(victim.rootDir), "the victim's workspace is still there").toBe(true);
      expect.soft(r.destroyed, "workspaces the provider was asked to delete").toEqual([]);
      expect.soft(everHeld("box", victim), "a registry line held the victim's handle").toBe(false);
      expect.soft(hibernated).toBe("rejected not_active");
    });

    it(`${name}: resume of a hibernated sandbox resumes onto a fresh workspace`, async () => {
      const r = rig(createLocalSandboxProvider({ baseDir }));
      const m = runtime(r);
      const victim = await besideVictim(r, m);
      // At a0eaa00d66, under Object.prototype.pendingCleanup, resume was refused with cleanup_pending.
      expect.soft(await outcome(pollute(victim, () => m.resume("box")))).toBe("resolved active");
      expect.soft(lastOnDisk("box")).toMatchObject({ state: "active" });
      expect.soft((lastOnDisk("box").workspace as { readonly id?: string } | undefined)?.id).not.toBe(victim.id);
      expect.soft(Object.hasOwn(lastOnDisk("box"), "pendingCleanup")).toBe(false);
    });

    it(`${name}: touch of a hibernated sandbox writes no handle, and a later resume and destroy act on its own workspace only`, async () => {
      const r = rig(createLocalSandboxProvider({ baseDir }));
      const m = runtime(r);
      const victim = await besideVictim(r, m);
      // At a0eaa00d66 touch copied the inherited field into the record: a workspace failed with corrupt_state, and a
      // pendingCleanup stayed in the record after the pollution was gone, so the resume below was refused and the destroy
      // deleted the victim's workspace.
      expect.soft(await outcome(pollute(victim, async () => m.touch("box")))).toBe("resolved hibernated");
      expect.soft(everHeld("box", victim), "a registry line held the victim's handle").toBe(false);
      expect.soft(await outcome(m.resume("box"))).toBe("resolved active");
      const own = m.get("box")?.workspace?.id;
      expect.soft(await outcome(m.destroy("box"))).toBe("resolved destroyed");
      expect.soft(existsSync(victim.rootDir), "the victim's workspace is still there").toBe(true);
      expect.soft(r.destroyed, "workspaces the provider was asked to delete").toEqual(own === undefined ? [] : [own]);
    });

    it(`${name}: touch, ensureActive and a service start and stop on an active sandbox succeed and write no handle`, async () => {
      const r = rig(createLocalSandboxProvider({ baseDir }));
      const m = runtime(r);
      const victim = await besideVictim(r, m);
      const api = { id: "api", command: "recorded-server", argv: [], ports: [{ containerPort: 4100 }] };
      // At a0eaa00d66, under Object.prototype.pendingCleanup, each failed with corrupt_state (the start after the service came up).
      const outcomes = await pollute(victim, async () => [
        await outcome((async () => m.touch("victim"))()),
        await outcome(m.ensureActive("victim").then((result) => result.record)),
        await outcome(m.startService("victim", api).then((record) => ({ state: record.status }))),
        await outcome(m.stopService("victim", "api").then((record) => ({ state: record.status })))
      ]);
      expect.soft(outcomes).toEqual(["resolved active", "resolved active", "resolved running", "resolved killed"]);
      expect.soft(lastOnDisk("victim")).toMatchObject({ state: "active", workspace: { id: victim.id } });
      expect.soft(linesOnDisk("victim").some((line) => Object.hasOwn(line, "pendingCleanup"))).toBe(false);
    });

    it(`${name}: the service list names a hibernated sandbox, not a workspace it does not hold`, async () => {
      const r = rig(createLocalSandboxProvider({ baseDir }));
      const m = runtime(r);
      const victim = await besideVictim(r, m);
      // At a0eaa00d66, under Object.prototype.workspace, the suspended service's view named the victim's workspace.
      const views = await pollute(victim, () => m.listServices("box"));
      expect(views.map((view) => [view.record.id, view.record.workspaceId, view.intentStatus])).toEqual([["web", "box", "suspended"]]);
    });

    it(`${name}: a restart fences an active record that holds no workspace without a handle, and recovery refuses it`, async () => {
      const r = rig(createLocalSandboxProvider({ baseDir }));
      const victim = (await runtime(r).allocate({ id: "victim" })).workspace!;
      // An active record without a workspace, which the registry's validator accepts, replayed from the file.
      const { workspace: _bound, ...ghost } = lastOnDisk("victim");
      appendFileSync(path.join(managedRoot, "registry.jsonl"), `${JSON.stringify({ ...ghost, id: "ghost" })}\n`);
      // At a0eaa00d66, under Object.prototype.workspace, the fence took the inherited handle as the record's binding; under
      // Object.prototype.pendingCleanup, recovery took it as the binding to adopt. Either way the victim's workspace was
      // adopted as the ghost's.
      const recovered = await pollute(victim, () => outcome(runtime(rig(createLocalSandboxProvider({ baseDir }))).recover("ghost", { approvedBaseDir: baseDir })));
      expect.soft(recovered).toBe("rejected recovery_required");
      expect.soft(everHeld("ghost", victim), "a registry line held the victim's handle").toBe(false);
      expect.soft(lastOnDisk("ghost")).toMatchObject({ state: "recovery_required" });
      expect.soft(Object.hasOwn(lastOnDisk("ghost"), "cleanupError")).toBe(false);
    });

    it(`${name}: the SQLite store writes a hibernate's cleanup confirmation over its row, with no workspace id`, async () => {
      const databasePath = path.join(managedRoot, "state.db");
      const r = rig(createLocalSandboxProvider({ baseDir }));
      const m = createManagedSandbox({ provider: r.provider, artifacts, stateStore: createManagedSandboxSqliteStateStore({ databasePath }) });
      const victim = (await m.allocate({ id: "victim" })).workspace!;
      const box = (await m.allocate({ id: "box" })).workspace!;
      // At a0eaa00d66 the confirmation was a third row: under Object.prototype.workspace the hibernated rows carried the
      // victim's workspace id.
      expect((await pollute(victim, () => m.hibernate("box"))).state).toBe("hibernated");
      m.close?.();
      const db = new DatabaseSync(databasePath);
      try {
        const rows = db.prepare("SELECT state, workspace_id FROM omega_managed_sandbox_records WHERE sandbox_id = ? ORDER BY row_seq").all("box");
        expect(rows.map((row) => ({ ...(row as object) }))).toEqual([
          { state: "active", workspace_id: box.id },
          { state: "hibernated", workspace_id: null }
        ]);
      } finally {
        db.close();
      }
    });
  }
});
