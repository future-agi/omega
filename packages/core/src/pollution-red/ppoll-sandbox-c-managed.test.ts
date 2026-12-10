/**
 * PPOLL-SANDBOX-c: the managed sandbox (`createManagedSandbox`) decides on what the caller, the usage delta or the stored
 * record set, never on what only Object.prototype holds.
 *
 * At 18316332dc, in a process that never calls hardenIntrinsics():
 * - the meter read a usage delta's `kind` and `eventId` with plain reads, and no delta an exec builds has either. An
 *   inherited `kind: "service"` made every exec's charge throw `corrupt_state` after its command ran, and an inherited
 *   `eventId` made every exec after the first a duplicate, in the JSONL store and the SQLite store alike, and on replay;
 * - the managed exec and service start read `secretKeys` with a plain read, so an inherited list reached the broker, or
 *   refused the call where no broker was configured. When any secret was requested they copied an inherited `env` into the
 *   provider input, and their `{ ...input }` copy dropped an `env` a class or base object held. A service's durable intent
 *   copied an inherited `env`, `envPassthrough` and `secretKeys`, and a resume handed them to the provider as own fields;
 * - recovery and adoption decided on plain reads of a record's `frozenAt`, `workspace` and `pendingCleanup`, which a record
 *   replayed from JSON legitimately lacks. An inherited `frozenAt` re-froze a binding that was active instead of thawing
 *   it, refused its recovery on a provider that cannot freeze, and made every record that was not frozen malformed; an
 *   inherited `workspace` or `pendingCleanup` refused the adoption of that pooled workspace.
 *
 * The provider is the REAL local provider (workspaces, snapshots, adoption), with its exec and service verbs replaced by
 * recorders, so a case reads exactly what the provider was handed and what the runtime made durable. Object.prototype is
 * polluted only around the managed calls under test. No model call and no network.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installPollution, type PollutionMode } from "../../../../scripts/lib/pollution-harness.mjs";
import { createArtifactFs, type ArtifactFS } from "../harness-os-artifact-fs.js";
import {
  createLocalSandboxProvider,
  type SandboxExecResult,
  type SandboxProvider,
  type SandboxWorkspace,
  type ServiceRecord
} from "../harness-os-sandbox.js";
import { createSecretBroker, type SecretBroker } from "../harness-os-sandbox-secrets.js";
import {
  createManagedSandbox,
  createManagedSandboxSqliteStateStore,
  managedSandboxResourceEventId,
  type ManagedSandbox,
  type ManagedSandboxDeps,
  type SandboxPooledClaimOptions
} from "../harness-os/managed-sandbox/index.js";

const CONTROL = "control, clean prototype";
const MODES: readonly PollutionMode[] = ["value", "accessor"];
/** The inherited `env` map and its one entry (a stand-in, not a credential). */
const INHERITED_NAME = ["PPOLL", "INHERITED", "SECRET"].join("_");
const INHERITED_ENV = Object.freeze({ [INHERITED_NAME]: "x" });
/** A host variable name an `envPassthrough` list names (the recorder never reads the host). */
const HOST_ONLY = ["PPOLL", "MANAGED", "HOST"].join("_");
/** The secret the broker holds and grants to the `ppoll` label. */
const GRANTED = ["PPOLL", "GRANTED", "TOKEN"].join("_");
const GRANTED_VALUE = ["granted", "value"].join("-");
const PROXY_ONLY_VALUE = ["proxy", "only", "value"].join("-");
const FROZEN_AT = "2026-01-02T03:04:05.000Z";
/** What three recorded execs charge: each takes 7 ms and prints "ok". */
const THREE_EXECS = { execCount: 3, wallMs: 21, outputBytes: 6 };

/** Object.prototype carries `field` with `value`, in `mode`, for the length of `run` (also when it throws). */
async function polluted<T>(mode: PollutionMode, field: string, value: unknown, run: () => Promise<T> | T): Promise<T> {
  const restore = installPollution({ mode, fields: [field], values: { [field]: value }, ...(mode === "value" ? { enumerable: true } : {}) });
  try {
    return await run();
  } finally {
    restore();
  }
}

/** What a provider was handed: the input's own keys, and its own `env` entries and `envPassthrough` names. */
interface Seen {
  readonly keys: readonly string[];
  readonly env: Readonly<Record<string, string>> | null | undefined;
  readonly envPassthrough: readonly string[] | null | undefined;
}

function seen(input: object): Seen {
  const fields = input as { readonly env?: unknown; readonly envPassthrough?: unknown };
  const env = Object.hasOwn(fields, "env") ? fields.env : undefined;
  const list = Object.hasOwn(fields, "envPassthrough") ? fields.envPassthrough : undefined;
  return {
    keys: Reflect.ownKeys(input).map(String).sort(),
    env: env === undefined || env === null ? env : Object.fromEntries(Object.entries(env as object)),
    envPassthrough: list === undefined || list === null ? list : [...(list as string[])]
  };
}

function execResult(): SandboxExecResult {
  return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 7, timedOut: false, truncated: false, evidence: { command: ["recorded"] } } as unknown as SandboxExecResult;
}

function serviceRecord(workspace: SandboxWorkspace, id: string, status: "running" | "killed"): ServiceRecord {
  const at = new Date().toISOString();
  return status === "running"
    ? { id, workspaceId: workspace.id, status, providerKind: "local", ports: [{ containerPort: 4100, protocol: "tcp", hostPort: 4100, host: "127.0.0.1" }], startedAt: at }
    : { id, workspaceId: workspace.id, status, providerKind: "local", ports: [], startedAt: at, stoppedAt: at };
}

/** Host-side freeze state, shared across "restarts" the way a dockerd with live-restore keeps it. */
interface Host {
  readonly frozen: Set<string>;
  readonly calls: string[];
}

interface Recorder {
  readonly provider: SandboxProvider;
  readonly execs: Seen[];
  readonly starts: Seen[];
}

/**
 * The local provider with `exec`, `startService` and `stopService` recorded (none runs anything), plus, with `host`, the
 * freeze capability, and with `pool`, a pooled-workspace claim that hands over an unclaimed member once.
 */
function recorder(base: SandboxProvider, options: { readonly host?: Host; readonly pool?: Map<string, SandboxWorkspace> } = {}): Recorder {
  const execs: Seen[] = [];
  const starts: Seen[] = [];
  const claimed = new Set<string>();
  const provider = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "exec") return async (_workspace: SandboxWorkspace, input: object) => (execs.push(seen(input)), execResult());
      if (prop === "startService") {
        return async (workspace: SandboxWorkspace, input: { readonly id: string }) => (starts.push(seen(input)), serviceRecord(workspace, input.id, "running"));
      }
      if (prop === "stopService") return async (workspace: SandboxWorkspace, id: string) => serviceRecord(workspace, id, "killed");
      const host = options.host;
      if (host !== undefined && prop === "supportsWorkspaceFreeze") return true;
      if (host !== undefined && (prop === "freezeWorkspace" || prop === "unfreezeWorkspace")) {
        return async (workspace: SandboxWorkspace) => {
          const freeze = prop === "freezeWorkspace";
          host.calls.push(`${freeze ? "freeze" : "thaw"}:${workspace.id}`);
          if (freeze) host.frozen.add(workspace.id);
          else host.frozen.delete(workspace.id);
        };
      }
      const pool = options.pool;
      if (pool !== undefined && prop === "supportsPooledWorkspaceClaim") return true;
      if (pool !== undefined && prop === "claimPooledWorkspace") {
        return async (workspace: SandboxWorkspace, claim: SandboxPooledClaimOptions) => {
          const member = pool.get(workspace.id);
          if (member === undefined || claimed.has(workspace.id)) throw new Error("not an unclaimed member of this pool");
          claimed.add(workspace.id);
          return { ...member, ...(claim.label !== undefined ? { label: claim.label } : {}) };
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
  return { provider, execs, starts };
}

let baseDir: string;
let artifactRoot: string;
let managedRoot: string;
let artifacts: ArtifactFS;

beforeEach(() => {
  baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-ppoll-c-msbx-base-"));
  artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-ppoll-c-msbx-art-"));
  managedRoot = mkdtempSync(path.join(os.tmpdir(), "omega-ppoll-c-msbx-root-"));
  artifacts = createArtifactFs({ root: artifactRoot });
});

afterEach(async () => {
  for (const dir of [baseDir, artifactRoot, managedRoot]) await rm(dir, { recursive: true, force: true });
});

const local = (): SandboxProvider => createLocalSandboxProvider({ baseDir });
const runtime = (rec: Recorder, extra: Partial<ManagedSandboxDeps> = {}): ManagedSandbox =>
  createManagedSandbox({ provider: rec.provider, artifacts, rootDir: managedRoot, ...extra });

/** A broker that holds GRANTED and grants it to the `ppoll` label. */
function grantingBroker(): SecretBroker {
  const broker = createSecretBroker({ source: { get: (key) => (key === GRANTED ? GRANTED_VALUE : undefined) } });
  broker.grant({ key: GRANTED, scope: { kind: "label", label: "ppoll" }, reason: "the test command needs it" });
  return broker;
}
const decisions = (broker: SecretBroker) => broker.audit().filter((entry) => entry.kind === "inject" || entry.kind === "deny");

/** Every service intent the runtime made durable, as the file holds it. */
function intentsOnDisk(): Record<string, unknown>[] {
  const file = path.join(managedRoot, "service-intents.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

/** The last registry line for `id`, as the file holds it. */
function recordOnDisk(id: string): Record<string, unknown> | undefined {
  const lines = readFileSync(path.join(managedRoot, "registry.jsonl"), "utf8").split("\n").filter(Boolean);
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((record) => record.id === id).at(-1);
}

const service = (extra: object = {}) => ({ id: "web", command: "recorded-server", argv: [], ports: [{ containerPort: 4100 }], ...extra });
const exec = (extra: object = {}) => ({ command: "recorded", ...extra });

describe("PPOLL-SANDBOX-c the managed service start: secretKeys, env and envPassthrough as the caller set them", () => {
  it("control: own env, envPassthrough and secretKeys reach the provider, the intent and the resumed start (clean prototype)", async () => {
    const rec = recorder(local());
    const m = runtime(rec, { secretBroker: grantingBroker() });
    await m.allocate({ id: "svc", label: "ppoll" });
    await m.startService("svc", service({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY], secretKeys: [GRANTED] }));
    await m.hibernate("svc");
    await m.resume("svc");
    const expected = { env: { PPOLL_OWN: "own", [GRANTED]: GRANTED_VALUE }, envPassthrough: [HOST_ONLY] };
    expect(rec.starts, CONTROL).toMatchObject([expected, expected]);
    expect(intentsOnDisk()[0], CONTROL).toMatchObject({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY], secretKeys: [GRANTED] });
  });

  for (const mode of MODES) {
    it(`Object.prototype.env = { ${INHERITED_NAME}: "x" } (${mode}): neither the provider nor the intent gets it, also after a resume`, async () => {
      const rec = recorder(local());
      const m = runtime(rec);
      await m.allocate({ id: "svc" });
      await polluted(mode, "env", INHERITED_ENV, () => m.startService("svc", service()));
      await m.hibernate("svc");
      await polluted(mode, "env", INHERITED_ENV, () => m.resume("svc"));
      // At 18316332dc the intent held the inherited map and the resumed start was handed it as its own env.
      expect(rec.starts.map((start) => start.env)).toEqual([undefined, undefined]);
      expect(intentsOnDisk().map((intent) => Object.hasOwn(intent, "env"))).toEqual(intentsOnDisk().map(() => false));
    });

    it(`Object.prototype.envPassthrough = ["${HOST_ONLY}"] (${mode}): neither the provider nor the intent gets it, also after a resume`, async () => {
      const rec = recorder(local());
      const m = runtime(rec);
      await m.allocate({ id: "svc" });
      await polluted(mode, "envPassthrough", [HOST_ONLY], () => m.startService("svc", service()));
      await m.hibernate("svc");
      await polluted(mode, "envPassthrough", [HOST_ONLY], () => m.resume("svc"));
      expect(rec.starts.map((start) => start.envPassthrough)).toEqual([undefined, undefined]);
      expect(intentsOnDisk().map((intent) => Object.hasOwn(intent, "envPassthrough"))).toEqual(intentsOnDisk().map(() => false));
    });

    it(`Object.prototype.secretKeys = ["${GRANTED}"] (${mode}): the broker is never asked, and a runtime without one is not refused`, async () => {
      const broker = grantingBroker();
      const rec = recorder(local());
      const m = runtime(rec, { secretBroker: broker });
      await m.allocate({ id: "svc", label: "ppoll" });
      // At 18316332dc the broker injected the granted secret into a start that asked for none.
      await polluted(mode, "secretKeys", [GRANTED], () => m.startService("svc", service()));
      expect(decisions(broker)).toEqual([]);
      expect(rec.starts[0]?.env).toBeUndefined();
      expect(intentsOnDisk().map((intent) => Object.hasOwn(intent, "secretKeys"))).toEqual([false]);
      const bare = runtime(recorder(local()), { rootDir: path.join(managedRoot, "bare") });
      await bare.allocate({ id: "svc" });
      // At 18316332dc this start was refused with secret_broker_unavailable.
      await expect(polluted(mode, "secretKeys", [GRANTED], () => bare.startService("svc", service()))).resolves.toMatchObject({ status: "running" });
    });

    it(`an own secretKeys under Object.prototype.env (${mode}): the provider gets the granted variable and nothing inherited`, async () => {
      const rec = recorder(local());
      const m = runtime(rec, { secretBroker: grantingBroker() });
      await m.allocate({ id: "svc", label: "ppoll" });
      await polluted(mode, "env", INHERITED_ENV, () => m.startService("svc", service({ secretKeys: [GRANTED] })));
      // At 18316332dc the merge copied the inherited entry beside the granted one.
      expect(rec.starts[0]?.env).toEqual({ [GRANTED]: GRANTED_VALUE });
    });
  }

  it("an env and an envPassthrough a base object holds reach the provider and the intent", async () => {
    const rec = recorder(local());
    const m = runtime(rec);
    await m.allocate({ id: "svc" });
    const input = Object.assign(Object.create({ env: { PPOLL_BASE: "base" }, envPassthrough: [HOST_ONLY] }) as object, service());
    await m.startService("svc", input as never);
    // At 18316332dc the { ...input } copy handed the provider neither field.
    expect(rec.starts[0]).toMatchObject({ env: { PPOLL_BASE: "base" }, envPassthrough: [HOST_ONLY] });
    expect(intentsOnDisk()[0]).toMatchObject({ env: { PPOLL_BASE: "base" }, envPassthrough: [HOST_ONLY] });
  });

  it("a Proxy that answers env only through its get trap is refused naming the field, before any start or intent", async () => {
    const rec = recorder(local());
    const m = runtime(rec);
    await m.allocate({ id: "svc" });
    const input = new Proxy(service(), { get: (target, key, receiver) => (key === "env" ? { PPOLL_PROXY: PROXY_ONLY_VALUE } : Reflect.get(target, key, receiver)) });
    const error = (await m.startService("svc", input as never).catch((caught: unknown) => caught)) as { code?: unknown; message?: string };
    // At 18316332dc the start went ahead and the intent made the trap's map durable.
    expect(error.code).toBe("service_invalid");
    expect(error.message).toContain('"env"');
    expect(error.message).not.toContain(PROXY_ONLY_VALUE);
    expect(rec.starts).toEqual([]);
    expect(intentsOnDisk()).toEqual([]);
  });

  for (const field of ["envPassthrough", "secretKeys"] as const) {
    it(`a ${field} of null means none: the service starts and its intent has no ${field}`, async () => {
      const rec = recorder(local());
      const m = runtime(rec);
      await m.allocate({ id: "svc" });
      // At 18316332dc the intent's copy threw a TypeError after the service had started, and the start was undone.
      await expect(m.startService("svc", service({ [field]: null }) as never)).resolves.toMatchObject({ status: "running" });
      expect(rec.starts[0]?.keys).not.toContain(field);
      expect(intentsOnDisk().map((intent) => Object.hasOwn(intent, field))).toEqual([false]);
    });
  }
});

describe("PPOLL-SANDBOX-c the managed exec: secretKeys, env and envPassthrough as the caller set them", () => {
  it("control: an own env and secretKeys reach the provider (clean prototype)", async () => {
    const rec = recorder(local());
    const m = runtime(rec, { secretBroker: grantingBroker() });
    await m.allocate({ id: "box", label: "ppoll" });
    await m.exec("box", exec({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY], secretKeys: [GRANTED] }));
    expect(rec.execs[0], CONTROL).toMatchObject({ env: { PPOLL_OWN: "own", [GRANTED]: GRANTED_VALUE }, envPassthrough: [HOST_ONLY] });
  });

  for (const mode of MODES) {
    it(`Object.prototype.secretKeys = ["${GRANTED}"] (${mode}): the broker is never asked, and a runtime without one is not refused`, async () => {
      const broker = grantingBroker();
      const rec = recorder(local());
      const m = runtime(rec, { secretBroker: broker });
      await m.allocate({ id: "box", label: "ppoll" });
      await polluted(mode, "secretKeys", [GRANTED], () => m.exec("box", exec()));
      expect(decisions(broker)).toEqual([]);
      expect(rec.execs[0]?.env).toBeUndefined();
      const bare = runtime(recorder(local()), { rootDir: path.join(managedRoot, "bare") });
      await bare.allocate({ id: "box" });
      // At 18316332dc this exec was refused with secret_broker_unavailable.
      await expect(polluted(mode, "secretKeys", [GRANTED], () => bare.exec("box", exec()))).resolves.toMatchObject({ exitCode: 0 });
    });

    it(`an own secretKeys under Object.prototype.env (${mode}): the provider gets the granted variable and nothing inherited`, async () => {
      const rec = recorder(local());
      const m = runtime(rec, { secretBroker: grantingBroker() });
      await m.allocate({ id: "box", label: "ppoll" });
      await polluted(mode, "env", INHERITED_ENV, () => m.exec("box", exec({ secretKeys: [GRANTED] })));
      expect(rec.execs[0]?.env).toEqual({ [GRANTED]: GRANTED_VALUE });
    });
  }

  it("a hole in an own secretKeys list is skipped, never answered by Object.prototype[0] (value)", async () => {
    const broker = grantingBroker();
    const rec = recorder(local());
    const m = runtime(rec, { secretBroker: broker });
    await m.allocate({ id: "box", label: "ppoll" });
    // eslint-disable-next-line no-sparse-arrays
    const holed = exec({ secretKeys: [, GRANTED] });
    // At 18316332dc `for...of` read the hole as Object.prototype[0], so the broker was asked for that name and denied it.
    await expect(polluted("value", "0", "PPOLL_UNGRANTED", () => m.exec("box", holed))).resolves.toMatchObject({ exitCode: 0 });
    expect(rec.execs[0]?.env).toEqual({ [GRANTED]: GRANTED_VALUE });
    expect(decisions(broker).map((entry) => `${entry.kind}:${entry.key}`)).toEqual([`inject:${GRANTED}`]);
  });

  it("an env a base object holds reaches the provider", async () => {
    const rec = recorder(local());
    const m = runtime(rec);
    await m.allocate({ id: "box" });
    await m.exec("box", Object.assign(Object.create({ env: { PPOLL_BASE: "base" } }) as object, exec()) as never);
    expect(rec.execs[0]?.env).toEqual({ PPOLL_BASE: "base" });
  });

  it("a Proxy that answers envPassthrough only through its get trap is refused naming the field, before the provider", async () => {
    const rec = recorder(local());
    const m = runtime(rec);
    await m.allocate({ id: "box" });
    const input = new Proxy(exec(), { get: (target, key, receiver) => (key === "envPassthrough" ? [PROXY_ONLY_VALUE] : Reflect.get(target, key, receiver)) });
    const error = (await m.exec("box", input as never).catch((caught: unknown) => caught)) as { code?: unknown; message?: string };
    expect(error.code).toBe("invalid_options");
    expect(error.message).toContain('"envPassthrough"');
    expect(error.message).not.toContain(PROXY_ONLY_VALUE);
    expect(rec.execs).toEqual([]);
  });
});

describe("PPOLL-SANDBOX-c the managed meter: a delta's kind and eventId as the delta holds them", () => {
  for (const store of ["jsonl", "sqlite"] as const) {
    const databasePath = () => path.join(managedRoot, "state.db");
    const meterRuntime = (rec: Recorder) =>
      store === "jsonl" ? runtime(rec) : createManagedSandbox({ provider: rec.provider, artifacts, stateStore: createManagedSandboxSqliteStateStore({ databasePath: databasePath() }) });
    const threeExecs = async (m: ManagedSandbox) => {
      for (let index = 0; index < 3; index += 1) await m.exec("box", exec());
    };

    it(`control: three execs charge 3 execs and 21 ms, also after a restart (${store}, clean prototype)`, async () => {
      const rec = recorder(local());
      const m = meterRuntime(rec);
      await m.allocate({ id: "box" });
      await threeExecs(m);
      expect(m.report("box"), CONTROL).toMatchObject(THREE_EXECS);
      expect(meterRuntime(rec).report("box"), CONTROL).toMatchObject(THREE_EXECS);
    });

    for (const mode of MODES) {
      it(`Object.prototype.kind = "service" (${mode}, ${store}): every exec is charged as on a clean prototype`, async () => {
        const rec = recorder(local());
        const m = meterRuntime(rec);
        await m.allocate({ id: "box" });
        // At 18316332dc each exec's charge threw corrupt_state after its command ran.
        await polluted(mode, "kind", "service", () => threeExecs(m));
        expect(m.report("box")).toMatchObject(THREE_EXECS);
      });

      it(`Object.prototype.eventId = "ppoll-event" (${mode}, ${store}): every exec is charged, also on replay`, async () => {
        const rec = recorder(local());
        const m = meterRuntime(rec);
        await m.allocate({ id: "box" });
        // At 18316332dc every exec after the first was a duplicate: execCount 1.
        await polluted(mode, "eventId", "ppoll-event", () => threeExecs(m));
        expect(m.report("box")).toMatchObject(THREE_EXECS);
        expect(await polluted(mode, "eventId", "ppoll-event", () => meterRuntime(rec).report("box"))).toMatchObject(THREE_EXECS);
      });
    }

    it(`an inherited eventId equal to a later reading's key never swallows that reading (${store})`, async () => {
      const rec = recorder(local());
      const m = meterRuntime(rec);
      await m.allocate({ id: "box" });
      const key = managedSandboxResourceEventId("local", "box", "tick-1");
      // At 18316332dc the exec's charge remembered the inherited key, so the reading that owns it read as a duplicate.
      await polluted("value", "eventId", key, () => m.exec("box", exec()));
      expect(m.meterResources("box", { cpuSeconds: 2, memoryGiBSeconds: 3, eventId: "tick-1" })).toMatchObject({ execCount: 1, resourceSampleCount: 1, cpuSeconds: 2 });
    });

    it(`an inherited eventId equal to an earlier reading's key never swallows a later exec (${store})`, async () => {
      const rec = recorder(local());
      const m = meterRuntime(rec);
      await m.allocate({ id: "box" });
      m.meterResources("box", { cpuSeconds: 2, memoryGiBSeconds: 3, eventId: "tick-1" });
      const key = managedSandboxResourceEventId("local", "box", "tick-1");
      // At 18316332dc the exec's delta read as carrying the reading's key, so it was a duplicate and never charged.
      await polluted("value", "eventId", key, () => m.exec("box", exec()));
      expect(m.report("box")).toMatchObject({ execCount: 1, wallMs: 7, resourceSampleCount: 1 });
    });
  }

  it("Object.prototype.eventId = 42, no identifier (value): an exec's charge is accepted", async () => {
    const rec = recorder(local());
    const m = runtime(rec);
    await m.allocate({ id: "box" });
    // At 18316332dc the delta read as malformed, so the charge threw corrupt_state after the command ran.
    await polluted("value", "eventId", 42, () => m.exec("box", exec()));
    expect(m.report("box")).toMatchObject({ execCount: 1, wallMs: 7 });
  });

  it("Object.prototype.serviceWallMs = 5 (value): an exec's charge is accepted", async () => {
    const rec = recorder(local());
    const m = runtime(rec);
    await m.allocate({ id: "box" });
    // At 18316332dc an exec's delta read as holding a service's field, so the charge threw corrupt_state.
    await polluted("value", "serviceWallMs", 5, () => m.exec("box", exec()));
    expect(m.report("box")).toMatchObject({ execCount: 1, wallMs: 7, serviceWallMs: 0 });
  });
});

describe("PPOLL-SANDBOX-c managed recovery and adoption: a record's frozenAt, workspace and pendingCleanup as it holds them", () => {
  it("control: a frozen binding recovers frozen, and a handle a live sandbox holds is not adopted (clean prototype)", async () => {
    const host: Host = { frozen: new Set(), calls: [] };
    const m = runtime(recorder(local(), { host }));
    const frozen = await m.allocate({ id: "was-frozen" });
    await m.freeze("was-frozen");
    host.calls.length = 0;
    const recovered = await runtime(recorder(local(), { host })).recover("was-frozen", { approvedBaseDir: baseDir });
    expect(recovered.state, CONTROL).toBe("frozen");
    expect(host.calls, CONTROL).toEqual([`freeze:${frozen.workspace!.id}`]);

    const pool = new Map<string, SandboxWorkspace>();
    const pooled = runtime(recorder(local(), { pool }), { rootDir: path.join(managedRoot, "pool") });
    const live = await pooled.allocate({ id: "live" });
    pool.set(live.workspace!.id, live.workspace!);
    await expect(pooled.adopt({ id: "claimed", workspace: live.workspace! }), CONTROL).rejects.toMatchObject({ code: "adoption_failed" });
  });

  for (const mode of MODES) {
    it(`Object.prototype.frozenAt (${mode}): a replayed recovery_required record that was active recovers thawed`, async () => {
      const host: Host = { frozen: new Set(), calls: [] };
      const active = await runtime(recorder(local(), { host })).allocate({ id: "was-active" });
      host.frozen.add(active.workspace!.id); // a host-side freeze the crashed process never released
      runtime(recorder(local(), { host })); // a restart fences the binding
      host.calls.length = 0;
      const recovered = await polluted(mode, "frozenAt", FROZEN_AT, () =>
        runtime(recorder(local(), { host })).recover("was-active", { approvedBaseDir: baseDir })
      );
      // At 18316332dc the restart refused the registry, whose earlier line for the sandbox (active) has no frozenAt; with
      // that read alone fixed, the recovery re-froze the workspace and landed the sandbox in frozen.
      expect(recovered.state).toBe("active");
      expect(host.calls).toEqual([`thaw:${active.workspace!.id}`]);
      expect(host.frozen.has(active.workspace!.id)).toBe(false);
      expect(recordOnDisk("was-active")).toMatchObject({ state: "active" });
      expect(Object.hasOwn(recordOnDisk("was-active")!, "frozenAt")).toBe(false);
    });

    it(`Object.prototype.frozenAt (${mode}): a provider that cannot freeze recovers a binding that was active`, async () => {
      await runtime(recorder(local())).allocate({ id: "was-active" });
      runtime(recorder(local()));
      // At 18316332dc the restart refused the registry; with that read alone fixed, recovery_unsupported refused it.
      const recovered = await polluted(mode, "frozenAt", FROZEN_AT, () => runtime(recorder(local())).recover("was-active", { approvedBaseDir: baseDir }));
      expect(recovered.state).toBe("active");
    });

    it(`Object.prototype.frozenAt (${mode}): a restart fences an active record without one, and recovery thaws it`, async () => {
      const host: Host = { frozen: new Set(), calls: [] };
      const active = await runtime(recorder(local(), { host })).allocate({ id: "was-active" });
      // At 18316332dc the restart refused the registry: every record that was not frozen read as malformed. With that read
      // alone fixed, the fence copied the inherited frozenAt onto the record, and the recovery re-froze the workspace.
      const recovered = await polluted(mode, "frozenAt", FROZEN_AT, () =>
        runtime(recorder(local(), { host })).recover("was-active", { approvedBaseDir: baseDir })
      );
      expect(recovered.state).toBe("active");
      expect(host.calls).toEqual([`thaw:${active.workspace!.id}`]);
      expect(Object.hasOwn(recordOnDisk("was-active")!, "frozenAt")).toBe(false);
    });

    for (const field of ["workspace", "pendingCleanup"] as const) {
      it(`Object.prototype.${field} (${mode}): after a restart, adopting an unbound pooled handle succeeds`, async () => {
        const pool = new Map<string, SandboxWorkspace>();
        const m = runtime(recorder(local(), { pool }));
        await m.allocate({ id: "gone" });
        await m.destroy("gone");
        const member = await local().createWorkspace({ prefix: "omega-ppoll-c-pool-", ownershipScope: "pool" });
        pool.set(member.id, member);
        const inherited = { id: member.id, rootDir: member.rootDir };
        // At 18316332dc the restart refused the registry, whose destroyed record read as holding the inherited field; with
        // that read alone fixed, the field matched the handle, so the adoption was refused.
        const adopted = await polluted(mode, field, inherited, () => runtime(recorder(local(), { pool })).adopt({ id: "claimed", workspace: member }));
        expect(adopted).toMatchObject({ state: "active", workspace: { id: member.id } });
        expect(recordOnDisk("claimed")).toMatchObject({ state: "active", workspace: { id: member.id } });
        expect(Object.hasOwn(recordOnDisk("claimed")!, "pendingCleanup")).toBe(false);
      });
    }
  }
});
