import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createArtifactFs } from "../harness-os-artifact-fs.js";
import * as managedSandboxModule from "../harness-os-managed-sandbox.js";
import {
  createManagedSandbox,
  createManagedSandboxMeterStore,
  createManagedSandboxRegistry,
  createManagedServiceIntentRegistry,
  OMEGA_MANAGED_SANDBOX_SERVICE_PROTOCOL,
  type ManagedStartServiceInput
} from "../harness-os-managed-sandbox.js";
import type {
  SandboxExecInput,
  SandboxExecResult,
  SandboxProvider,
  SandboxSensitiveEnvironmentExecutor,
  SandboxSensitiveEnvironmentVariable,
  SandboxServiceHost,
  SandboxWorkspace,
  ServiceRecord,
  StartServiceInput
} from "../harness-os-sandbox.js";
import { createSecretBroker, type SecretBroker } from "../harness-os-sandbox-secrets.js";
import { resolveManagedExecInput } from "./managed-sandbox/provider-support.js";

// Only BASE exports are named imports. The added option is structurally passed to
// the existing lifecycle API; optional C-1 exports must never gate the safety checks.
type CredentialMode = "allow" | "refuse";
type LifecycleOptions = Parameters<typeof createManagedSandbox>[0] & {
  credentialInjection?: CredentialMode;
};
type Runtime = ReturnType<typeof createManagedSandbox>;
type OptionalPolicyApi = { managedSandboxCredentialInjectionMode?: () => CredentialMode };
const optionalModuleApi = managedSandboxModule as unknown as OptionalPolicyApi;

// Deterministic synthetic provider/source fixtures, not live sandbox or network evidence.
const AT = "2026-11-08T00:00:00.000Z";
const KEY = "C1_SYNTHETIC_BROKER_KEY";
const VALUE = "c1-synthetic-broker-value";
const USER_VALUE = "c1-synthetic-user-value";
const MESSAGE = "Managed sandbox broker credential injection is disabled.";
const roots: string[] = [];

beforeEach(() => {
  vi.stubEnv("OMEGA_CLOUD_ONLY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function execResult(input: SandboxExecInput): SandboxExecResult {
  return {
    exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, truncated: false,
    evidence: { command: [input.command, ...(input.args ?? [])], exitCode: 0, durationMs: 1 }
  };
}

function fixture(options: { credentialInjection?: CredentialMode } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-c1-synthetic-"));
  roots.push(root);
  const artifacts = createArtifactFs({ root });
  const sourceGet = vi.fn((key: string) => key === KEY ? VALUE : undefined);
  let grantNumber = 0;
  const broker = createSecretBroker({
    source: { get: sourceGet }, clock: () => 0, idFactory: () => `c1-grant-${++grantNumber}`
  });
  // Capture the real BASE-compatible resolver before spying. Late-policy rows can
  // defer this same granted path rather than substitute an ungranted result.
  const resolveGrantedInjection = broker.resolveInjection.bind(broker);
  const resolveInjection = vi.spyOn(broker, "resolveInjection");
  let workspaceNumber = 0;
  const services = new Map<string, ServiceRecord>();
  const provider = {
    kind: "c1-synthetic",
    supportsServices: true,
    supportsSensitiveEnvironment: true,
    createWorkspace: vi.fn(async (): Promise<SandboxWorkspace> => {
      workspaceNumber += 1;
      const id = `c1-workspace-${workspaceNumber}`;
      broker.grant({ key: KEY, scope: { kind: "workspace", workspaceId: id }, reason: "synthetic C-1 regression fixture" });
      return { id, rootDir: "/c1-synthetic-workspace", providerId: "c1-provider", createdAt: AT };
    }),
    exec: vi.fn(async (_workspace: SandboxWorkspace, input: SandboxExecInput) => execResult(input)),
    execWithSensitiveEnv: vi.fn(async (
      _workspace: SandboxWorkspace, input: SandboxExecInput, _values: readonly SandboxSensitiveEnvironmentVariable[]
    ) => execResult(input)),
    collectArtifacts: async () => [],
    destroyWorkspace: async () => { services.clear(); },
    startService: vi.fn(async (workspace: SandboxWorkspace, input: StartServiceInput): Promise<ServiceRecord> => {
      const record: ServiceRecord = {
        id: input.id, workspaceId: workspace.id, providerKind: "c1-synthetic", status: "running", startedAt: AT,
        ports: input.ports.map((port) => ({
          containerPort: port.containerPort, protocol: port.protocol ?? "tcp", hostPort: port.containerPort, host: "127.0.0.1"
        }))
      };
      services.set(input.id, record);
      return record;
    }),
    stopService: vi.fn(async (workspace: SandboxWorkspace, id: string): Promise<ServiceRecord> => {
      const record: ServiceRecord = {
        id, workspaceId: workspace.id, providerKind: "c1-synthetic", status: "killed", ports: [], startedAt: AT, stoppedAt: AT
      };
      services.set(id, record);
      return record;
    }),
    listServices: async () => [...services.values()],
    serviceLogs: async () => ({ stdout: "", stderr: "", truncated: false })
  } satisfies SandboxProvider & SandboxServiceHost & SandboxSensitiveEnvironmentExecutor;
  const intents = createManagedServiceIntentRegistry();
  const deps: LifecycleOptions = {
    provider, artifacts, secretBroker: broker,
    stateStore: { registry: createManagedSandboxRegistry(), meter: createManagedSandboxMeterStore(), serviceIntents: intents },
    nowIso: () => AT, nowMs: () => 0,
    ...options
  };
  return { runtime: createManagedSandbox(deps), deps, provider, broker, resolveInjection, resolveGrantedInjection, sourceGet, intents };
}

type Fixture = ReturnType<typeof fixture>;

function serviceInput(): ManagedStartServiceInput {
  return { id: "c1-service", command: "synthetic-command", ports: [{ containerPort: 43210 }], secretKeys: [KEY], env: { [KEY]: USER_VALUE } };
}

async function refusal(f: Fixture, operation: () => Promise<unknown>): Promise<void> {
  // Snapshot before the operation: earlier allowed starts are not refusal failures.
  const execs = f.provider.exec.mock.calls.length;
  const starts = f.provider.startService.mock.calls.length;
  const sensitiveExecs = f.provider.execWithSensitiveEnv.mock.calls.length;
  const outcome = await operation().then(
    () => ({ rejected: false as const, error: undefined }),
    (error: unknown) => ({ rejected: true as const, error })
  );
  const newExecs = f.provider.exec.mock.calls.slice(execs);
  const newStarts = f.provider.startService.mock.calls.slice(starts);
  const dispatchedValues = [...newExecs, ...newStarts].map(([, input]) => input.env?.[KEY]);
  // These run BEFORE any error/class/accessor checks, even if BASE resolves normally.
  // Soft checks preserve all observable safety diagnostics before the rejection check.
  expect.soft(dispatchedValues, "refused requests must not dispatch the broker value").not.toContain(VALUE);
  expect.soft(dispatchedValues, "refusal must not fall back to caller-owned env").not.toContain(USER_VALUE);
  expect.soft(newExecs, "refused requests must not reach provider.exec").toHaveLength(0);
  expect.soft(newStarts, "refused requests must not reach provider.startService").toHaveLength(0);
  expect.soft(f.provider.execWithSensitiveEnv.mock.calls.slice(sensitiveExecs)).toHaveLength(0);
  expect.soft(outcome.rejected, "the managed operation must reject, not report success").toBe(true);
  const error = outcome.error;
  expect(error).toMatchObject({
    name: "ManagedSandboxCredentialInjectionRefusedError", code: "managed_sandbox_credential_injection_refused", message: MESSAGE
  });
  // BASE has no new constructor export; fixed fields above are the primary contract.
  const RefusedError: unknown = Reflect.get(managedSandboxModule, "ManagedSandboxCredentialInjectionRefusedError");
  if (typeof RefusedError === "function") expect(error).toBeInstanceOf(RefusedError);
  expect(Object.hasOwn(error as object, "cause")).toBe(false);
  const projection = JSON.stringify(error);
  for (const forbidden of [KEY, VALUE, USER_VALUE]) expect(projection).not.toContain(forbidden);
}

function assertModeIfPresent(runtime: Runtime, expected: CredentialMode): void {
  const mode = (runtime as unknown as OptionalPolicyApi).managedSandboxCredentialInjectionMode;
  if (mode !== undefined) expect(mode()).toBe(expected);
}

function suspendedIntent(f: Fixture): void {
  // Represents an already present/imported intent, not a new start under refuse mode.
  f.intents.upsert({
    protocol: OMEGA_MANAGED_SANDBOX_SERVICE_PROTOCOL, sandboxId: "desk", serviceId: "c1-service",
    command: "synthetic-command", argv: [], ports: [{ containerPort: 43210 }], secretKeys: [KEY],
    env: { [KEY]: USER_VALUE }, status: "suspended", createdAt: AT, updatedAt: AT
  });
}

async function action(f: Fixture, verb: "exec" | "start" | "resume", runtime = f.runtime): Promise<unknown> {
  if (verb === "exec") return runtime.exec("desk", { command: "synthetic-command", secretKeys: [KEY], env: { [KEY]: USER_VALUE } });
  if (verb === "start") return runtime.startService("desk", serviceInput());
  return runtime.resume("desk");
}

describe("FZ-SEC-001 C-1 managed credential injection policy", () => {
  it.each(["exec", "start"] as const)("explicit refuse blocks %s before broker and provider with no ordinary-env fallback", async (verb) => {
    const f = fixture({ credentialInjection: "refuse" });
    await f.runtime.allocate({ id: "desk" });
    await refusal(f, () => action(f, verb));
    expect(f.resolveInjection).not.toHaveBeenCalled();
    expect(f.sourceGet).not.toHaveBeenCalled();
    expect(f.provider.exec).not.toHaveBeenCalled();
    expect(f.provider.startService).not.toHaveBeenCalled();
    expect(f.intents.listForSandbox("desk")).toEqual([]);
    expect(f.runtime.report("desk").execCount).toBe(0);
  });

  it("explicit refuse applies at the shared exec boundary before resolution, including missing-broker errors", async () => {
    const f = fixture({ credentialInjection: "refuse" });
    await f.runtime.allocate({ id: "desk" });
    // First prove the safety refusal on the existing lifecycle API with a valid grant.
    // BASE ignores the additive option and dispatches VALUE, rather than failing on API shape.
    await refusal(f, () => action(f, "exec"));
    expect(f.resolveInjection).not.toHaveBeenCalled();
    const workspace: SandboxWorkspace = { id: "direct", rootDir: "/direct", providerId: "synthetic", createdAt: AT };
    // Loose additive argument typing keeps BASE's three-argument signature loadable.
    const resolveWithPolicy = resolveManagedExecInput as (
      workspace: SandboxWorkspace, input: Parameters<typeof resolveManagedExecInput>[1],
      broker: SecretBroker | undefined, mode?: CredentialMode
    ) => Promise<SandboxExecInput>;
    await refusal(f, () => resolveWithPolicy(workspace, { command: "synthetic", secretKeys: [KEY] }, undefined, "refuse"));
  });

  it("refuses a pre-existing suspended intent through a new explicitly refusing lifecycle", async () => {
    const f = fixture();
    await f.runtime.allocate({ id: "desk" });
    await f.runtime.startService("desk", serviceInput());
    await f.runtime.hibernate("desk");
    expect(f.intents.get("desk", "c1-service")?.status).toBe("suspended");
    const options: LifecycleOptions = { ...f.deps, credentialInjection: "refuse" };
    const production = createManagedSandbox(options);
    const brokerCalls = f.resolveInjection.mock.calls.length;
    const starts = f.provider.startService.mock.calls.length;
    await refusal(f, () => production.resume("desk"));
    expect(f.resolveInjection).toHaveBeenCalledTimes(brokerCalls);
    expect(f.provider.startService).toHaveBeenCalledTimes(starts);
    expect(f.intents.get("desk", "c1-service")).toMatchObject({ status: "exited", detail: MESSAGE });
    // Workspace restoration precedes service restart in the existing lifecycle. No service ran.
    expect(production.get("desk")?.state).toBe("active");
    expect(JSON.stringify(f.intents.listForSandbox("desk"))).not.toContain(VALUE);
  });

  it("refuses an imported suspended intent even if it never started in this process", async () => {
    const f = fixture({ credentialInjection: "refuse" });
    await f.runtime.allocate({ id: "desk" });
    suspendedIntent(f);
    await f.runtime.hibernate("desk");
    await refusal(f, () => f.runtime.resume("desk"));
    expect(f.resolveInjection).not.toHaveBeenCalled();
    expect(f.provider.startService).not.toHaveBeenCalled();
    expect(f.intents.get("desk", "c1-service")).toMatchObject({ status: "exited", detail: MESSAGE });
  });

  it.each([undefined, "allow"] as const)("mode %s preserves injection for exec, service start, and resumed service", async (mode) => {
    const f = fixture(mode === undefined ? {} : { credentialInjection: mode });
    await f.runtime.allocate({ id: "desk" });
    await action(f, "exec");
    await action(f, "start");
    await f.runtime.hibernate("desk");
    await f.runtime.resume("desk");
    expect(f.provider.exec).toHaveBeenCalledTimes(1);
    expect(f.provider.exec.mock.calls[0]?.[1].env).toEqual({ [KEY]: VALUE });
    expect(f.provider.startService).toHaveBeenCalledTimes(2);
    for (const [, input] of f.provider.startService.mock.calls) {
      expect(input.env).toEqual({ [KEY]: VALUE });
      expect(Object.hasOwn(input, "secretKeys")).toBe(false);
    }
    expect(f.resolveInjection).toHaveBeenCalledTimes(3);
    expect(f.sourceGet).toHaveBeenCalledTimes(3);
    expect(f.intents.get("desk", "c1-service")?.status).toBe("running");
    expect(JSON.stringify(f.intents.listForSandbox("desk"))).not.toContain(VALUE);
  });

  it.each([{ keys: undefined }, { keys: [] }, { keys: ["", " "] }] as const)("refuse permits user-owned env when normalized secretKeys are empty: %j", async ({ keys }) => {
    const f = fixture({ credentialInjection: "refuse" });
    await f.runtime.allocate({ id: "desk" });
    const request = { env: { [KEY]: USER_VALUE }, ...(keys === undefined ? {} : { secretKeys: keys }) };
    await f.runtime.exec("desk", { command: "synthetic", ...request });
    await f.runtime.startService("desk", { id: "user-service", command: "synthetic", ports: [{ containerPort: 43210 }], ...request });
    await f.runtime.hibernate("desk");
    await f.runtime.resume("desk");
    expect(f.resolveInjection).not.toHaveBeenCalled();
    expect(f.provider.exec.mock.calls[0]?.[1].env).toEqual({ [KEY]: USER_VALUE });
    expect(f.provider.startService).toHaveBeenCalledTimes(2);
    for (const [, input] of f.provider.startService.mock.calls) expect(input.env).toEqual({ [KEY]: USER_VALUE });
  });

  it("does not reclassify caller-owned sensitive environment as broker injection", async () => {
    const f = fixture({ credentialInjection: "refuse" });
    await f.runtime.allocate({ id: "desk" });
    await f.runtime.execWithSensitiveEnv("desk", { command: "synthetic" }, [{ name: "C1_USER_TOKEN", value: USER_VALUE }]);
    expect(f.provider.execWithSensitiveEnv).toHaveBeenCalledTimes(1);
    expect(f.provider.exec).not.toHaveBeenCalled();
    expect(f.resolveInjection).not.toHaveBeenCalled();
  });

  it.each(["1", "true", "false", "0", " "])("any non-empty cloud selector refuses without exposing its value: %j", async (selector) => {
    const f = fixture({ credentialInjection: "allow" });
    await f.runtime.allocate({ id: "desk" });
    vi.stubEnv("OMEGA_CLOUD_ONLY", selector);
    await refusal(f, () => action(f, "exec"));
    await refusal(f, () => action(f, "start"));
    assertModeIfPresent(f.runtime, "refuse");
    expect(f.resolveInjection).not.toHaveBeenCalled();
    expect(f.sourceGet).not.toHaveBeenCalled();
    expect(f.provider.exec).not.toHaveBeenCalled();
    expect(f.provider.startService).not.toHaveBeenCalled();
  });

  it("cloud-only set after hibernation refuses existing service restart", async () => {
    const f = fixture({ credentialInjection: "allow" });
    await f.runtime.allocate({ id: "desk" });
    await action(f, "start");
    await f.runtime.hibernate("desk");
    vi.stubEnv("OMEGA_CLOUD_ONLY", "synthetic-cloud-profile");
    await refusal(f, () => f.runtime.resume("desk"));
    expect(f.provider.startService).toHaveBeenCalledTimes(1);
    expect(f.resolveInjection).toHaveBeenCalledTimes(1);
    expect(f.intents.get("desk", "c1-service")).toMatchObject({ status: "exited", detail: MESSAGE });
  });

  for (const verb of ["exec", "start", "resume"] as const) {
    it.each(["resolve", "reject"] as const)(`rechecks cloud policy across pending ${verb} broker %s`, async (outcome) => {
      const f = fixture({ credentialInjection: "allow" });
      await f.runtime.allocate({ id: "desk" });
      if (verb === "resume") {
        suspendedIntent(f);
        await f.runtime.hibernate("desk");
      }
      f.resolveInjection.mockImplementationOnce(async (workspace, keys) => {
        await Promise.resolve();
        vi.stubEnv("OMEGA_CLOUD_ONLY", "synthetic-late-cloud-profile");
        if (outcome === "reject") throw new Error(VALUE);
        return f.resolveGrantedInjection(workspace, keys);
      });
      await refusal(f, () => action(f, verb));
      expect(f.resolveInjection).toHaveBeenCalledTimes(1);
      expect(f.provider.exec).not.toHaveBeenCalled();
      expect(f.provider.startService).not.toHaveBeenCalled();
      if (verb === "resume") expect(f.intents.get("desk", "c1-service")).toMatchObject({ status: "exited", detail: MESSAGE });
    });
  }

  it("value-free accessors distinguish independent instance options and live process policy", async () => {
    const allowed = fixture();
    const refused = fixture({ credentialInjection: "refuse" });
    await allowed.runtime.allocate({ id: "desk" });
    await refused.runtime.allocate({ id: "desk" });
    // First observe policy through BASE APIs; a missing accessor cannot be the RED.
    await refusal(refused, () => action(refused, "exec"));
    await action(allowed, "exec");
    expect(allowed.provider.exec.mock.calls[0]?.[1].env).toEqual({ [KEY]: VALUE });
    expect(refused.resolveInjection).not.toHaveBeenCalled();
    const allowedCalls = allowed.resolveInjection.mock.calls.length;
    const processMode = optionalModuleApi.managedSandboxCredentialInjectionMode;
    if (processMode !== undefined) expect(processMode()).toBe("allow");
    assertModeIfPresent(allowed.runtime, "allow");
    assertModeIfPresent(refused.runtime, "refuse");
    const bound = (refused.runtime as unknown as OptionalPolicyApi).managedSandboxCredentialInjectionMode;
    if (bound !== undefined) expect(bound()).toBe("refuse");
    vi.stubEnv("OMEGA_CLOUD_ONLY", "synthetic-status-sentinel");
    await refusal(allowed, () => action(allowed, "exec"));
    await refusal(refused, () => action(refused, "exec"));
    const allowedMode = (allowed.runtime as unknown as OptionalPolicyApi).managedSandboxCredentialInjectionMode;
    const statuses = [processMode?.(), allowedMode?.(), bound?.()].filter((status) => status !== undefined);
    for (const status of statuses) expect(status).toBe("refuse");
    expect(JSON.stringify(statuses)).not.toContain("synthetic-status-sentinel");
    expect(allowed.resolveInjection).toHaveBeenCalledTimes(allowedCalls);
    expect(refused.resolveInjection).not.toHaveBeenCalled();
  });

  it("captures the explicit option so mutation of the caller object cannot downgrade it", async () => {
    const f = fixture({ credentialInjection: "refuse" });
    (f.deps as { credentialInjection?: CredentialMode }).credentialInjection = "allow";
    await f.runtime.allocate({ id: "desk" });
    await refusal(f, () => action(f, "exec"));
    await refusal(f, () => action(f, "start"));
    assertModeIfPresent(f.runtime, "refuse");
    expect(f.resolveInjection).not.toHaveBeenCalled();
  });

  it("invalid untyped configuration fails value-free before runtime construction", () => {
    const f = fixture();
    const invalid = "synthetic-invalid-mode" as CredentialMode;
    const options: LifecycleOptions = { ...f.deps, credentialInjection: invalid };
    let error: unknown;
    try { createManagedSandbox(options); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: "invalid_options", message: "Invalid managed sandbox credential injection mode." });
    expect(JSON.stringify(error)).not.toContain(invalid);
  });
});

// Type-only witness uses existing signatures, not type exports absent at BASE.
function compatiblePublicTypes(options: LifecycleOptions): Runtime {
  return createManagedSandbox(options);
}
void compatiblePublicTypes;
