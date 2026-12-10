/**
 * PPOLL-SANDBOX-c: the local provider's service start reads its input's `env` and `envPassthrough` by the same rule as
 * the container provider's (`restrictingEnvironmentRequest` in sandbox-request.ts), so one rule covers both.
 *
 * At 5c2818923 `LocalSandboxProvider.startService` handed its input on as the caller passed it, and `LocalServiceManager`
 * built the child's environment from `input.env` and `input.envPassthrough` with plain reads. So an `env` map or an
 * `envPassthrough` list that only Object.prototype held (a JSON merge that wrote `__proto__.envPassthrough`) reached the
 * host process: the map's entries, and the host's value of each name it listed. A project-attached workspace spread the
 * input first, which also dropped an `env` a class or base object held. These are the container file's cases
 * (ppoll-sandbox-c.test.ts) on the local provider. The inherited list names a test variable rather than `HOME`, because
 * the local provider always passes the host's `HOME`.
 *
 * Each case starts a real service, Node writing the watched variables of its environment to a file and exiting, so the
 * start ends `service_unreachable` (its port never opens) and the file is the proof. A Proxy that answers either field
 * only through its traps is refused with `invalid_service`, naming the field and never its value, before any process or
 * task scope starts. Plain objects, class instances, `Object.create` bags and transparent Proxies over a target that
 * holds the field are the controls. Object.prototype is polluted only around the `startService` call. The process never
 * calls hardenIntrinsics() (a library embedder). No model call and no network beyond a loopback port probe.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installPollution, type PollutionMode } from "../../../../scripts/lib/pollution-harness.mjs";
import { LocalSandboxProvider } from "../harness-os/sandbox/local-provider.js";
import type { SandboxWorkspace } from "../harness-os/sandbox/types.js";

const CONTROL = "control, clean prototype";
const CASE_TIMEOUT_MS = 60_000;
/** A host variable an own `envPassthrough` forwards (not secret-shaped). */
const HOST_ONLY = ["PPOLL", "SANDBOX", "C", "HOST"].join("_");
const HOST_ONLY_VALUE = ["host", "only", "value"].join("-");
/** A second host variable, which only `Object.prototype[0]` would name for a hole in an own list. */
const HOLE_NAME = ["PPOLL", "SANDBOX", "C", "HOLE"].join("_");
/** The inherited `env` map and its one entry (a stand-in, not a credential). */
const INHERITED_NAME = ["PPOLL", "INHERITED", "SECRET"].join("_");
const INHERITED_ENV = Object.freeze({ [INHERITED_NAME]: "x" });
/** A host variable the local provider does not pass by default, which only an inherited `envPassthrough` would forward. */
const INHERITED_PASSTHROUGH = Object.freeze([HOST_ONLY]);
const WATCHED = ["PPOLL_OWN", HOST_ONLY, HOLE_NAME, INHERITED_NAME];
const MODES: readonly PollutionMode[] = ["value", "accessor"];

let scratch: string;
let runs = 0;
beforeAll(async () => {
  scratch = await realpath(await mkdtemp(path.join(tmpdir(), "omega-ppoll-c-local-")));
  process.env[HOST_ONLY] = HOST_ONLY_VALUE;
  process.env[HOLE_NAME] = "hole-value";
});
afterAll(async () => {
  delete process.env[HOST_ONLY];
  delete process.env[HOLE_NAME];
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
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

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

interface LocalServiceOutcome {
  /** `NAME=VALUE` of each watched variable the service's environment held, or null when no service process ran. */
  readonly serviceEnv: string[] | null;
  /** How the start ended: the error's code and, for a refusal before any process, its message. */
  readonly ended: { readonly code: unknown; readonly message?: string | undefined };
}

/** The base of every input: Node writes the watched variables it was given to `out`, then exits. */
async function service(out: string, extra: object = {}): Promise<Record<string, unknown>> {
  const script = `const w=${JSON.stringify(WATCHED)};require("node:fs").writeFileSync(${JSON.stringify(out)},JSON.stringify(w.filter((n)=>Object.hasOwn(process.env,n)).map((n)=>n+"="+process.env[n])))`;
  return { id: "web", command: process.execPath, argv: ["-e", script], ports: [{ containerPort: await unusedPort() }], readinessTimeoutMs: 5_000, ...extra };
}

/**
 * Starts the service `build(out)` describes on `workspace`, with `around` wrapping only the `startService` call, and reads
 * what the service wrote.
 */
async function startOn(
  provider: LocalSandboxProvider,
  workspace: SandboxWorkspace,
  build: (out: string) => Promise<object>,
  around: (run: () => Promise<unknown>) => Promise<unknown> = (run) => run()
): Promise<LocalServiceOutcome> {
  runs += 1;
  const out = path.join(scratch, `env-${runs}.json`);
  const input = await build(out);
  const error = (await around(() => provider.startService(workspace, input as never).then(() => undefined, (failure: unknown) => failure))) as { code?: unknown; message?: string } | undefined;
  if (!existsSync(out)) return { serviceEnv: null, ended: { code: error?.code, message: error?.message } };
  return { serviceEnv: (JSON.parse(readFileSync(out, "utf8")) as string[]).sort(), ended: { code: error?.code } };
}

/** A fresh local workspace for each start. */
async function serviceStart(build: (out: string) => Promise<object>, around?: (run: () => Promise<unknown>) => Promise<unknown>): Promise<LocalServiceOutcome> {
  const provider = new LocalSandboxProvider({ baseDir: scratch });
  const workspace = await provider.createWorkspace();
  try {
    return await startOn(provider, workspace, build, around);
  } finally {
    await provider.destroyWorkspace(workspace).catch(() => undefined);
  }
}

const plain = (extra: object = {}) => (out: string) => service(out, extra);
const pollutedBy = (mode: PollutionMode, field: string, value: unknown) => (run: () => Promise<unknown>) => polluted(mode, field, value, run);
/** How a start whose environment is the caller's own (or none) ends: the service ran, wrote its file and exited. */
const STARTED = { code: "service_unreachable" };
const OWN = ["PPOLL_OWN=own", `${HOST_ONLY}=${HOST_ONLY_VALUE}`];

describe("PPOLL-SANDBOX-c the local service start: env and envPassthrough by the container provider's rule", () => {
  it("control: an own env and envPassthrough reach the local service (clean prototype)", async () => {
    expect(await serviceStart(plain({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY] })), CONTROL).toEqual({ serviceEnv: OWN, ended: STARTED });
    expect(await serviceStart(plain()), CONTROL).toEqual({ serviceEnv: [], ended: STARTED });
  }, CASE_TIMEOUT_MS);

  for (const mode of MODES) {
    it(`Object.prototype.env = { ${INHERITED_NAME}: "x" } (${mode}): the inherited map never reaches the local service`, async () => {
      const clean = await serviceStart(plain());
      expect(clean, CONTROL).toEqual({ serviceEnv: [], ended: STARTED });
      // At 5c2818923 the service's environment held PPOLL_INHERITED_SECRET=x.
      expect(await serviceStart(plain(), pollutedBy(mode, "env", INHERITED_ENV))).toEqual(clean);
    }, CASE_TIMEOUT_MS);

    it(`Object.prototype.envPassthrough = ["${HOST_ONLY}"] (${mode}): the host variable never reaches the local service`, async () => {
      const clean = await serviceStart(plain());
      // At 5c2818923 the service's environment held the host's value of the inherited name.
      expect(await serviceStart(plain(), pollutedBy(mode, "envPassthrough", INHERITED_PASSTHROUGH))).toEqual(clean);
    }, CASE_TIMEOUT_MS);

    it(`an own env and envPassthrough are unchanged while Object.prototype carries both (${mode})`, async () => {
      const own = plain({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY] });
      const clean = await serviceStart(own);
      expect(clean, CONTROL).toEqual({ serviceEnv: OWN, ended: STARTED });
      const both = (run: () => Promise<unknown>) => polluted(mode, "env", INHERITED_ENV, () => polluted(mode, "envPassthrough", [HOLE_NAME], run));
      expect(await serviceStart(own, both)).toEqual(clean);
    }, CASE_TIMEOUT_MS);
  }

  it("a hole in an own envPassthrough is skipped, never answered by Object.prototype[index] (value)", async () => {
    // eslint-disable-next-line no-sparse-arrays
    const holed = plain({ envPassthrough: [, HOST_ONLY] });
    const clean = await serviceStart(holed);
    expect(clean, CONTROL).toEqual({ serviceEnv: [`${HOST_ONLY}=${HOST_ONLY_VALUE}`], ended: STARTED });
    // At 5c2818923 `for...of` read the hole as Object.prototype[0], so the host's HOLE variable reached the service.
    expect(await serviceStart(holed, pollutedBy("value", "0", HOLE_NAME))).toEqual(clean);
  }, CASE_TIMEOUT_MS);

  it("a Proxy that answers env only through its get trap is refused, naming the field (it reached the service)", async () => {
    const outcome = await serviceStart(async (out) => new Proxy(await service(out), { get: (target, key, receiver) => (key === "env" ? INHERITED_ENV : Reflect.get(target, key, receiver)) }));
    expect(outcome.serviceEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('The service input is a Proxy, and it answers "env" only through its get trap');
    expect(outcome.ended.message).not.toContain(INHERITED_NAME); // the refusal names the field, never the value
  }, CASE_TIMEOUT_MS);

  it("a Proxy that answers envPassthrough only through its get trap is refused, naming the field", async () => {
    const outcome = await serviceStart(async (out) => new Proxy(await service(out), { get: (target, key, receiver) => (key === "envPassthrough" ? INHERITED_PASSTHROUGH : Reflect.get(target, key, receiver)) }));
    expect(outcome.serviceEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('answers "envPassthrough" only through its get trap');
    expect(outcome.ended.message).not.toContain(HOST_ONLY_VALUE);
  }, CASE_TIMEOUT_MS);

  it("a transparent Proxy over an input without env, while Object.prototype carries env (value), is refused: its get trap forwards the inherited map", async () => {
    const transparent = async (out: string) => new Proxy(await service(out), {});
    expect(await serviceStart(transparent), CONTROL).toEqual({ serviceEnv: [], ended: STARTED });
    const outcome = await serviceStart(transparent, pollutedBy("value", "env", INHERITED_ENV));
    expect(outcome.serviceEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('has no property descriptor for "env", while Object.prototype holds "env"');
  }, CASE_TIMEOUT_MS);

  it("controls (clean prototype, unchanged): a transparent Proxy, a class instance and an Object.create bag read as the own input", async () => {
    const fields = { env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY] };
    const own = await serviceStart(plain(fields));
    expect(own, CONTROL).toEqual({ serviceEnv: OWN, ended: STARTED });
    const classHeld = async (out: string): Promise<object> => {
      const base = await service(out);
      class ClassHeld {
        readonly id = base["id"];
        readonly command = base["command"];
        readonly argv = base["argv"];
        readonly ports = base["ports"];
        readonly readinessTimeoutMs = base["readinessTimeoutMs"];
        get env(): Record<string, string> { return { PPOLL_OWN: "own" }; }
        get envPassthrough(): string[] { return [HOST_ONLY]; }
      }
      return new ClassHeld();
    };
    const shapes = {
      proxy: await serviceStart(async (out) => new Proxy(await service(out, fields), {})),
      classHeld: await serviceStart(classHeld),
      base: await serviceStart(async (out) => Object.assign(Object.create(fields) as object, await service(out)))
    };
    expect(shapes).toEqual({ proxy: own, classHeld: own, base: own });
  }, CASE_TIMEOUT_MS);

  it("control (clean prototype, unchanged): an out-of-type envPassthrough: null or env: null means none", async () => {
    const none = { serviceEnv: [], ended: STARTED };
    expect(await serviceStart(plain({ envPassthrough: null })), CONTROL).toEqual(none);
    expect(await serviceStart(plain({ env: null })), CONTROL).toEqual(none);
    expect(await serviceStart(plain({ env: null, envPassthrough: null })), CONTROL).toEqual(none);
  }, CASE_TIMEOUT_MS);

  it("an input whose prototype is a Proxy is refused with a message that says so, not that the input is a Proxy (value)", async () => {
    const input = async (out: string): Promise<object> => Object.assign(Object.create(new Proxy({}, {})) as object, await service(out));
    expect(await serviceStart(input), CONTROL).toEqual({ serviceEnv: [], ended: STARTED });
    const outcome = await serviceStart(input, pollutedBy("value", "env", INHERITED_ENV));
    expect(outcome.serviceEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('The service input has a Proxy on its prototype chain, and it has no property descriptor for "env"');
    expect(outcome.ended.message).not.toContain("is a Proxy,");
    expect(outcome.ended.message).not.toContain(INHERITED_NAME);
  }, CASE_TIMEOUT_MS);
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("PPOLL-SANDBOX-c the local service start on a project-attached workspace", () => {
  /** An existing-project session, as local-project-workspace.test.ts attaches one; the service runs under its guardian. */
  async function attachedStart(build: (out: string) => Promise<object>, around?: (run: () => Promise<unknown>) => Promise<unknown>): Promise<LocalServiceOutcome> {
    const base = path.join(scratch, `attached-${++runs}`);
    const projectDir = path.join(base, "project");
    const controlDir = path.join(base, "daemon-state");
    await mkdir(projectDir, { recursive: true });
    await mkdir(controlDir, { mode: 0o700 });
    await writeFile(path.join(projectDir, "notes.md"), "user-owned notes\n");
    const identity = await stat(projectDir, { bigint: true });
    const provider = new LocalSandboxProvider({ baseDir: controlDir });
    const workspace = await provider.attachSessionWorkspace({ projectDir, controlDir, ownershipScope: "selected-project",
      expectedRootIdentity: { device: identity.dev.toString(), inode: identity.ino.toString() } });
    try {
      return await startOn(provider, workspace, build, around);
    } finally {
      await provider.detachSessionWorkspace(workspace).catch(() => undefined);
    }
  }

  it("control (unchanged): an own env and envPassthrough reach an attached service (clean prototype)", async () => {
    expect(await attachedStart(plain({ env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY] })), CONTROL).toEqual({ serviceEnv: OWN, ended: STARTED });
  }, CASE_TIMEOUT_MS);

  it("an env and envPassthrough a base object holds reach an attached service, as they reach an unattached one (clean prototype)", async () => {
    const fields = { env: { PPOLL_OWN: "own" }, envPassthrough: [HOST_ONLY] };
    // At 5c2818923 `{ ...input }` kept own fields only, so the attached service got neither.
    expect(await attachedStart(async (out) => Object.assign(Object.create(fields) as object, await service(out)))).toEqual({ serviceEnv: OWN, ended: STARTED });
  }, CASE_TIMEOUT_MS);

  it("Object.prototype.env and envPassthrough (value) never reach an attached service", async () => {
    const clean = await attachedStart(plain());
    expect(clean, CONTROL).toEqual({ serviceEnv: [], ended: STARTED });
    // At 5c2818923 the spread input held neither field, so the manager read both from Object.prototype.
    expect(await attachedStart(plain(), pollutedBy("value", "env", INHERITED_ENV))).toEqual(clean);
    expect(await attachedStart(plain(), pollutedBy("value", "envPassthrough", INHERITED_PASSTHROUGH))).toEqual(clean);
  }, CASE_TIMEOUT_MS);

  it("a Proxy that answers env only through its get trap is refused before the input is spread or a task scope starts", async () => {
    const outcome = await attachedStart(async (out) => new Proxy(await service(out), { get: (target, key, receiver) => (key === "env" ? INHERITED_ENV : Reflect.get(target, key, receiver)) }));
    // At 5c2818923 the spread copied no env from it (no property descriptor), and the service started.
    expect(outcome.serviceEnv).toBeNull();
    expect(outcome.ended.code).toBe("invalid_service");
    expect(outcome.ended.message).toContain('The service input is a Proxy, and it answers "env" only through its get trap');
  }, CASE_TIMEOUT_MS);
});
