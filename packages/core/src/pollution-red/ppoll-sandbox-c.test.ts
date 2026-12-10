/**
 * PPOLL-SANDBOX-c: the container provider's service start reads its input's `env` and
 * `envPassthrough` as the caller set them, by rule R (lead rulings 192 and 249), and an isolated verification attempt
 * reads its exec input's `signal` as declared, before any copy.
 *
 * At PPOLL-SANDBOX-b's final (c7ad4a32a) the service start handed its input to `projectEnvArgs` as the caller passed it,
 * so an `env` map or an `envPassthrough` list that only Object.prototype held (a JSON merge that wrote
 * `__proto__.envPassthrough`) reached the container: its entries as `--env NAME=VALUE`, and the host's value of each name
 * it listed (`--env HOME`, the value from the runtime CLI's environment). And the attempt's exec combined an inherited
 * `signal` with its own. Each case below runs a clean-prototype control first, then the same call with Object.prototype
 * polluted in `value` mode (an enumerable data property, as a JSON `__proto__` merge leaves it) and in `accessor` mode (a
 * getter and a setter). It is red at c7ad4a32a and green here. The proof is the runtime CLI's recorded argv, which is
 * what the run-args builders produced: the fixture's fake runtime records each invocation and starts nothing, so no
 * container runs and no Docker daemon is needed. A Proxy that answers either field only through its traps is refused
 * here, with a reason that names the field (it was taken at c7ad4a32a); plain objects, class instances, `Object.create`
 * bags and transparent Proxies over a target that holds the field are the controls, and read as before. The process never
 * calls hardenIntrinsics() (a library embedder). No model call and no network.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installPollution, type PollutionMode } from "../../../../scripts/lib/pollution-harness.mjs";
import { createContainerSandboxProvider } from "../harness-os/sandbox-docker/provider.js";
import { projectEnvArgs } from "../harness-os/sandbox-docker/run-args.js";
import type { SandboxWorkspace } from "../harness-os/sandbox/types.js";
import { createSandboxFixture, recordingResult, type SandboxFixture } from "./ppoll-sandbox.fixture.js";

const CONTROL = "control, clean prototype";
const CASE_TIMEOUT_MS = 60_000;
/** A host variable an own `envPassthrough` forwards (not secret-shaped). */
const HOST_ONLY = ["PPOLL", "SANDBOX", "C", "HOST"].join("_");
const HOST_ONLY_VALUE = ["host", "only", "value"].join("-");
/** The inherited `env` map and its one entry (a stand-in, not a credential). */
const INHERITED_NAME = ["PPOLL", "INHERITED", "SECRET"].join("_");
const INHERITED_ENV = Object.freeze({ [INHERITED_NAME]: "x" });
/** A host variable every host sets, which only an inherited `envPassthrough` would forward into the container. */
const INHERITED_PASSTHROUGH = Object.freeze(["HOME"]);
const MODES: readonly PollutionMode[] = ["value", "accessor"];

let fixture: SandboxFixture;
beforeAll(async () => {
  fixture = await createSandboxFixture();
  process.env[HOST_ONLY] = HOST_ONLY_VALUE;
});
afterAll(async () => {
  delete process.env[HOST_ONLY];
  await fixture?.cleanup();
});

/** Object.prototype carries `field` with `value`, in `mode`, for the length of `run` (also when it throws). */
async function polluted<T>(mode: PollutionMode, field: string, value: unknown, run: () => Promise<T> | T): Promise<T> {
  const restore = installPollution({ mode, fields: [field], values: { [field]: value }, ...(mode === "value" ? { enumerable: true } : {}) });
  try {
    return await run();
  } finally {
    restore();
  }
}

/** The values of every `--env` flag in a runtime argv, in order. */
function envFlags(args: readonly string[]): string[] {
  const flags: string[] = [];
  args.forEach((arg, index) => {
    if (arg === "--env" && index + 1 < args.length) flags.push(args[index + 1]!);
  });
  return flags;
}

interface ServiceOutcome {
  /** `--env` flags of the service's `run` argv (what the container's environment would hold), or null with no `run`. */
  readonly containerEnv: string[] | null;
  /** The runtime CLI's own variables that name the inherited or forwarded host variables. */
  readonly cliEnv: string[];
  /** How the start ended: the error's code and, for a refusal before any `run`, its message. */
  readonly ended: { readonly code: unknown; readonly message?: string | undefined };
}

/**
 * Starts a service on the container provider with the fixture's fake runtime (no daemon): its `run -d` prints no
 * container id, so the start ends `service_start_failed` after the runtime CLI recorded the argv it was given.
 */
async function serviceStart(input: object): Promise<ServiceOutcome> {
  writeFileSync(fixture.runtimeLog, "");
  const provider = createContainerSandboxProvider({ baseDir: fixture.containerBase, binaryPath: fixture.runtime });
  const workspace = await provider.createWorkspace();
  try {
    const error = await provider.startService(workspace, input as never).then(() => undefined, (failure: unknown) => failure as { code?: unknown; message?: string });
    const calls = readFileSync(fixture.runtimeLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[]; env: string[] });
    const run = calls.filter((call) => call.args[0] === "run").at(-1);
    const watched = new Set([HOST_ONLY, INHERITED_NAME]);
    return {
      containerEnv: run === undefined ? null : envFlags(run.args),
      cliEnv: run === undefined ? [] : run.env.filter((name) => watched.has(name)),
      ended: run === undefined ? { code: error?.code, message: error?.message } : { code: error?.code }
    };
  } finally {
    await provider.destroyWorkspace(workspace).catch(() => undefined);
  }
}

const service = (extra: object = {}): object => ({ id: "web", command: "sh", argv: ["-c", "true"], ports: [{ containerPort: 8080 }], ...extra });
/** The start every case expects when the request's environment is the caller's own (or none). */
const STARTED = { code: "service_start_failed" };

describe("PPOLL-SANDBOX-c the container service start: env and envPassthrough by rule R", () => {
  it("control: an own env and envPassthrough reach the container as --env flags (clean prototype)", async () => {
    const outcome = await serviceStart(service({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY] }));
    expect(outcome, CONTROL).toEqual({ containerEnv: ["PPOLL_OWN=own", HOST_ONLY], cliEnv: [HOST_ONLY], ended: STARTED });
    expect(await serviceStart(service()), CONTROL).toEqual({ containerEnv: [], cliEnv: [], ended: STARTED });
  }, CASE_TIMEOUT_MS);

  for (const mode of MODES) {
    it(`Object.prototype.env = { ${INHERITED_NAME}: "x" } (${mode}): the inherited map never reaches the container`, async () => {
      const clean = await serviceStart(service());
      expect(clean, CONTROL).toEqual({ containerEnv: [], cliEnv: [], ended: STARTED });
      const outcome = await polluted(mode, "env", INHERITED_ENV, () => serviceStart(service()));
      // At c7ad4a32a the run argv held `--env PPOLL_INHERITED_SECRET=x`.
      expect(outcome).toEqual(clean);
    }, CASE_TIMEOUT_MS);

    it(`Object.prototype.envPassthrough = ["HOME"] (${mode}): the host's HOME never reaches the container`, async () => {
      const clean = await serviceStart(service());
      const outcome = await polluted(mode, "envPassthrough", INHERITED_PASSTHROUGH, () => serviceStart(service()));
      // At c7ad4a32a the run argv held `--env HOME`, so the container got the host's HOME from the runtime CLI's environment.
      expect(outcome).toEqual(clean);
    }, CASE_TIMEOUT_MS);

    it(`an own env and envPassthrough are unchanged while Object.prototype carries both (${mode})`, async () => {
      const own = service({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY] });
      const clean = await serviceStart(own);
      const outcome = await polluted(mode, "env", INHERITED_ENV, () => polluted(mode, "envPassthrough", INHERITED_PASSTHROUGH, () => serviceStart(own)));
      expect(outcome).toEqual(clean);
    }, CASE_TIMEOUT_MS);
  }

  it("a Proxy that answers env only through its get trap is refused, naming the field (it reached the container)", async () => {
    const input = new Proxy(service(), { get: (target, key, receiver) => (key === "env" ? INHERITED_ENV : Reflect.get(target, key, receiver)) });
    const outcome = await serviceStart(input);
    expect(outcome.containerEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('The service input is a Proxy, and it answers "env" only through its get trap');
    expect(outcome.ended.message).not.toContain(INHERITED_NAME); // the refusal names the field, never the value
  }, CASE_TIMEOUT_MS);

  it("a Proxy that answers envPassthrough only through its get trap is refused, naming the field", async () => {
    const input = new Proxy(service(), { get: (target, key, receiver) => (key === "envPassthrough" ? INHERITED_PASSTHROUGH : Reflect.get(target, key, receiver)) });
    const outcome = await serviceStart(input);
    expect(outcome.containerEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('answers "envPassthrough" only through its get trap');
  }, CASE_TIMEOUT_MS);

  it("a transparent Proxy over an input without env, while Object.prototype carries env (value), is refused: its get trap forwards the inherited map", async () => {
    const clean = await serviceStart(new Proxy(service(), {}));
    expect(clean, CONTROL).toEqual({ containerEnv: [], cliEnv: [], ended: STARTED });
    const outcome = await polluted("value", "env", INHERITED_ENV, () => serviceStart(new Proxy(service(), {})));
    expect(outcome.containerEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('has no property descriptor for "env", while Object.prototype holds "env"');
  }, CASE_TIMEOUT_MS);

  it("controls (clean prototype, unchanged): a transparent Proxy, a class instance and an Object.create bag read as the own input", async () => {
    const fields = { env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY] };
    const own = await serviceStart(service(fields));
    class ClassHeld {
      readonly id = "web";
      readonly command = "sh";
      readonly argv = ["-c", "true"];
      readonly ports = [{ containerPort: 8080 }];
      get env(): Record<string, string> { return { PPOLL_OWN: "own" }; }
      get envPassthrough(): string[] { return [HOST_ONLY]; }
    }
    const shapes = {
      proxy: await serviceStart(new Proxy(service(fields), {})),
      classHeld: await serviceStart(new ClassHeld()),
      base: await serviceStart(Object.assign(Object.create(fields) as object, service()))
    };
    expect(shapes).toEqual({ proxy: own, classHeld: own, base: own });
  }, CASE_TIMEOUT_MS);

  it("control (clean prototype, unchanged): an out-of-type envPassthrough: null or env: null means none, and the service starts with no --env flag", async () => {
    // The verify of e6d2f0ce3 (HIGH-1): `envPassthrough: null` threw `TypeError: list is not iterable` before the runtime
    // ran. At c7ad4a32a, `input.envPassthrough ?? []` read it as none, as the local, machine and hosted providers still do.
    const none = { containerEnv: [], cliEnv: [], ended: STARTED };
    expect(await serviceStart(service({ envPassthrough: null })), CONTROL).toEqual(none);
    expect(await serviceStart(service({ env: null })), CONTROL).toEqual(none);
    expect(await serviceStart(service({ env: null, envPassthrough: null })), CONTROL).toEqual(none);
  }, CASE_TIMEOUT_MS);

  it("an input whose prototype is a Proxy is refused with a message that says so, not that the input is a Proxy (value)", async () => {
    // The verify of e6d2f0ce3 (LOW-2): the refusal said "The service input is a Proxy" for a plain input.
    const input = (): object => Object.assign(Object.create(new Proxy({}, {})) as object, service());
    const clean = await serviceStart(input());
    expect(clean, CONTROL).toEqual({ containerEnv: [], cliEnv: [], ended: STARTED });
    const outcome = await polluted("value", "env", INHERITED_ENV, () => serviceStart(input()));
    expect(outcome.containerEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('The service input has a Proxy on its prototype chain, and it has no property descriptor for "env"');
    expect(outcome.ended.message).not.toContain("is a Proxy,");
    expect(outcome.ended.message).not.toContain(INHERITED_NAME);
  }, CASE_TIMEOUT_MS);
});

describe("PPOLL-SANDBOX-c ContainerSandboxProvider.exec: an out-of-type envPassthrough: null means none (clean prototype, unchanged)", () => {
  it("control: exec with envPassthrough: null runs the command, as with no envPassthrough", async () => {
    // The verify of e6d2f0ce3 (HIGH-1): this exec threw `TypeError: list is not iterable` and never called the runtime.
    const outcomes: unknown[] = [];
    for (const extra of [{}, { envPassthrough: null }, { env: null }]) {
      writeFileSync(fixture.runtimeLog, "");
      const provider = createContainerSandboxProvider({ baseDir: fixture.containerBase, binaryPath: fixture.runtime });
      const workspace = await provider.createWorkspace();
      try {
        const result = await provider.exec(workspace, { command: "true", ...extra } as never);
        const calls = readFileSync(fixture.runtimeLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[] });
        const run = calls.find((call) => call.args[0] === "run");
        outcomes.push({ exitCode: result.exitCode, ran: run !== undefined, envFlags: run === undefined ? null : envFlags(run.args) });
      } finally {
        await provider.destroyWorkspace(workspace).catch(() => undefined);
      }
    }
    const none = { exitCode: 0, ran: true, envFlags: [] };
    expect(outcomes, CONTROL).toEqual([none, none, none]);
  }, CASE_TIMEOUT_MS);
});

describe("PPOLL-SANDBOX-c projectEnvArgs, the run-args builder every container path uses", () => {
  it("control: own entries and the names the host sets (clean prototype)", () => {
    expect(projectEnvArgs({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY, "PPOLL_UNSET_NAME"] }), CONTROL)
      .toEqual({ args: ["--env", "PPOLL_OWN=own", "--env", HOST_ONLY], cliEnvKeys: [HOST_ONLY] });
    expect(projectEnvArgs({}), CONTROL).toEqual({ args: [], cliEnvKeys: [] });
  });

  it("control (clean prototype, unchanged): an out-of-type envPassthrough: null or env: null projects nothing", () => {
    // The verify of e6d2f0ce3 (HIGH-1): `envPassthrough: null` threw `TypeError: list is not iterable`; c7ad4a32a gave none.
    expect(projectEnvArgs({ envPassthrough: null } as never), CONTROL).toEqual({ args: [], cliEnvKeys: [] });
    expect(projectEnvArgs({ env: null } as never), CONTROL).toEqual({ args: [], cliEnvKeys: [] });
    expect(projectEnvArgs({ env: { PPOLL_OWN: "own" }, envPassthrough: null } as never), CONTROL).toEqual({ args: ["--env", "PPOLL_OWN=own"], cliEnvKeys: [] });
  });

  for (const mode of MODES) {
    it(`an inherited env map or envPassthrough list projects nothing (${mode})`, async () => {
      // At c7ad4a32a: ["--env", "PPOLL_INHERITED_SECRET=x"] and ["--env", "HOME"] with cliEnvKeys ["HOME"].
      expect(await polluted(mode, "env", INHERITED_ENV, () => projectEnvArgs({}))).toEqual({ args: [], cliEnvKeys: [] });
      expect(await polluted(mode, "envPassthrough", INHERITED_PASSTHROUGH, () => projectEnvArgs({}))).toEqual({ args: [], cliEnvKeys: [] });
    });
  }

  it("a hole in an own envPassthrough is skipped, never answered by Object.prototype[index] (value)", async () => {
    // eslint-disable-next-line no-sparse-arrays
    const holed = [, HOST_ONLY] as string[];
    const clean = projectEnvArgs({ envPassthrough: holed });
    expect(clean, CONTROL).toEqual({ args: ["--env", HOST_ONLY], cliEnvKeys: [HOST_ONLY] });
    // At c7ad4a32a `for...of` read the hole as Object.prototype[0], "HOME".
    expect(await polluted("value", "0", "HOME", () => projectEnvArgs({ envPassthrough: holed }))).toEqual(clean);
  });

  it("an own env map's inherited entry is not one of its entries (unchanged)", async () => {
    const clean = projectEnvArgs({ env: { PPOLL_OWN: "own" } });
    expect(await polluted("value", INHERITED_NAME, "x", () => projectEnvArgs({ env: { PPOLL_OWN: "own" } }))).toEqual(clean);
  });

  it("a Proxy is refused while Object.prototype holds a Proxy trap name (get), which its handler would use", async () => {
    const forwarding = function get(target: object, key: PropertyKey): unknown {
      return key === "env" ? INHERITED_ENV : Reflect.get(target, key);
    };
    const thrown = await polluted("value", "get", forwarding, () => {
      try {
        return { projected: projectEnvArgs(new Proxy({}, {}) as never) };
      } catch (error) {
        return { code: (error as { code?: unknown }).code, message: (error as Error).message };
      }
    });
    // At c7ad4a32a the handler took Object.prototype.get as its trap and the inherited map was projected.
    expect(thrown).toMatchObject({ code: "invalid_command", message: expect.stringContaining('projectEnvArgs\'s input is a Proxy, and Object.prototype holds "get"') });
    expect(projectEnvArgs(new Proxy({ env: { PPOLL_OWN: "own" } }, {}) as never), CONTROL).toEqual({ args: ["--env", "PPOLL_OWN=own"], cliEnvKeys: [] });
  });
});

describe("PPOLL-SANDBOX-c ContainerSandboxProvider.beginIsolatedVerificationAttempt: the exec input's signal as declared", () => {
  /**
   * The attempt's command path with its staging and its container replaced by recorders, so the signal the attempt
   * hands its exec is seen on any host (staging the copy needs Linux; no container runs).
   */
  async function attemptSignals(inputs: readonly object[], options: { signal?: AbortSignal } = {}): Promise<unknown[]> {
    const provider = createContainerSandboxProvider({ baseDir: fixture.containerBase, binaryPath: fixture.runtime });
    const staged: SandboxWorkspace = { id: "ws-ppoll-c", rootDir: fixture.clone, providerId: "ppoll-provider", createdAt: "2026-10-24T00:00:00.000Z" };
    const seen: unknown[] = [];
    Object.assign(provider as object, {
      cloneWorkspaceForVerification: async () => staged,
      execIsolatedVerification: async (_workspace: unknown, _input: unknown, signal: unknown) => {
        seen.push(signal);
        return recordingResult("verified");
      },
      destroyWorkspace: async () => undefined
    });
    const attempt = await provider.beginIsolatedVerificationAttempt(staged, options);
    try {
      for (const input of inputs) await attempt.exec(input as never);
    } finally {
      await attempt.dispose();
    }
    return seen;
  }

  it("control: an own signal, and the attempt's own signal, reach the exec (clean prototype)", async () => {
    const own = new AbortController().signal;
    const attemptSignal = new AbortController().signal;
    expect(await attemptSignals([{ command: "true" }, { command: "true", signal: own }]), CONTROL).toEqual([undefined, own]);
    expect(await attemptSignals([{ command: "true" }], { signal: attemptSignal }), CONTROL).toEqual([attemptSignal]);
  });

  for (const mode of MODES) {
    it(`Object.prototype.signal (${mode}): the attempt's options without their own signal give the attempt none`, async () => {
      const inherited = new AbortController().signal;
      // At c7ad4a32a the attempt read `options.signal` plainly and handed the inherited signal to every exec.
      expect(await polluted(mode, "signal", inherited, () => attemptSignals([{ command: "true" }], {}))).toEqual([undefined]);
      const attemptSignal = new AbortController().signal;
      expect(await polluted(mode, "signal", inherited, () => attemptSignals([{ command: "true" }], { signal: attemptSignal }))).toEqual([attemptSignal]);
    });
  }

  for (const mode of MODES) {
    it(`Object.prototype.signal (${mode}): an exec input without its own signal hands the exec none`, async () => {
      // A signal that never fires, so Node's own option reads that also find it change nothing.
      const inherited = new AbortController().signal;
      const seen = await polluted(mode, "signal", inherited, () => attemptSignals([{ command: "true" }]));
      // At c7ad4a32a the attempt combined the inherited signal with its own and handed it on.
      expect(seen).toEqual([undefined]);
      const own = new AbortController().signal;
      expect(await polluted(mode, "signal", inherited, () => attemptSignals([{ command: "true", signal: own }]))).toEqual([own]);
    });
  }
});
