// R4C names round: more names the host's own environment refuses on every write path (A project env, B session revision, C worker
// message, the Python child), matched case-insensitively; NODE_OPTIONS is refused outright on B and C. A refusal names the class and
// no value. Guards: names a project may still write keep applying.
import { describe, expect, it } from "vitest";
import { StudioEnvironment } from "../project/env.js";

const VALUE = "marker-value-0002";

const CLASSES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["credential redirect", ["FI_BASE_URL", "FI_TRACE_URL", "FI_COLLECTOR_ENDPOINT", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "AZURE_OPENAI_API_BASE", "OLLAMA_API_HOST", "AGENTCC_BASE_URL", "AGENTCC_GATEWAY_HOST", "Fi_Base_Url", "openai_base_url"]],
  ["home", ["HOME", "Home"]],
  ["TLS library", ["OPENSSL_CONF", "OPENSSL_MODULES", "OPENSSL_ENGINES", "openssl_conf"]],
  ["proxy", ["FTP_PROXY", "WS_PROXY", "WSS_PROXY", "SOCKS_PROXY", "SOCKS5_PROXY", "Socks5_Proxy", "ftp_proxy"]]
];
const NAMED = CLASSES.flatMap(([cls, names]) => names.map((name) => [cls, name] as const));
const NODE_OPTIONS_SPELLINGS = ["NODE_OPTIONS", "node_options", "Node_Options"];

function refusalOf(action: () => unknown): Error {
  try { action(); } catch (error) { return error as Error; }
  expect("accepted", "the write was refused").toBe("refused");
  return new Error("unreachable");
}
const text = (error: unknown): string => `${(error as Error).message} ${JSON.stringify(error)}`;

async function workerEnv(): Promise<Record<string, unknown>> {
  const mod = (await import("./worker-env.js").catch(() => undefined)) as Record<string, unknown> | undefined;
  expect(mod, "worker/worker-env.ts").toBeDefined();
  return mod!;
}
async function gate(): Promise<(candidate: unknown) => void> {
  const spawn = await import("./spawn.js");
  const fn = Reflect.get(spawn, "validateStudioSessionEnvRevision") as ((candidate: unknown) => void) | undefined;
  expect(typeof fn, "the host's precommit gate").toBe("function");
  return fn!;
}
async function childEnv(): Promise<Function> {
  const mod = (await import("../boundary/bridge-child-environment.js")) as Record<string, unknown>;
  return mod["bridgeChildEnvironment"] as Function;
}

describe("NAMES-ROUND path A: a project env naming an added class is refused with the class", () => {
  it.each(NAMED)("%s: %s", (cls, name) => {
    const target: NodeJS.ProcessEnv = {};
    const error = refusalOf(() => new StudioEnvironment(target).apply({ [name]: VALUE }, "The project env"));
    expect(error.message).toContain(`(${cls})`);
    expect(error.message).not.toContain(VALUE);
    expect(Object.keys(target)).toEqual([]);
  });
  it.each(NODE_OPTIONS_SPELLINGS)("NODE_OPTIONS spelled %s stays refused on path A", (name) => {
    expect(refusalOf(() => new StudioEnvironment({}).apply({ [name]: "--max-old-space-size=96" }, "The project env")).message).toContain("(loader)");
  });
});

describe("NAMES-ROUND path B: the host's session env revision", () => {
  it.each(NAMED)("setting %s name %s is refused with the class and no value", async (cls, name) => {
    const validate = await gate();
    const error = refusalOf(() => validate({ inherited: {}, patch: { [name]: VALUE }, effective: { [name]: VALUE } }));
    expect(text(error)).toContain(cls);
    expect(text(error)).not.toContain(VALUE);
  });
  it.each(NAMED)("removing %s name %s is refused too", async (cls, name) => {
    const validate = await gate();
    expect(text(refusalOf(() => validate({ inherited: {}, patch: { [name]: null }, effective: {} })))).toContain(cls);
  });
});

describe("NODE-OPTIONS-REFUSED-B-C", () => {
  it.each(["--max-old-space-size=96", "--no-warnings"])("path B refuses setting NODE_OPTIONS=%s, naming the class", async (value) => {
    const validate = await gate();
    const error = refusalOf(() => validate({ inherited: {}, patch: { NODE_OPTIONS: value }, effective: { NODE_OPTIONS: value } }));
    expect(text(error)).toContain("loader");
    expect(text(error)).not.toContain(value);
  });
  it("path B refuses removing NODE_OPTIONS", async () => {
    const validate = await gate();
    expect(text(refusalOf(() => validate({ inherited: {}, patch: { NODE_OPTIONS: null }, effective: {} })))).toContain("loader");
  });
  it.each(NODE_OPTIONS_SPELLINGS)("path C refuses setting and removing %s", async (name) => {
    const mod = await workerEnv();
    const apply = mod["applyWorkerEnvValues"] as Function;
    const target: NodeJS.ProcessEnv = { [name]: "launch-value" };
    expect(refusalOf(() => apply({ [name]: "--max-old-space-size=96" }, target)).message).toContain("loader");
    expect(refusalOf(() => apply({ [name]: null }, target)).message).toContain("loader");
    expect(target[name]).toBe("launch-value");
  });
  it("path C refuses NODE_OPTIONS on win32 spellings too", async () => {
    const mod = await workerEnv();
    expect(typeof (mod["workerEnvWriteProblem"] as Function)("NODE_OPTIONS", "linux")).toBe("string");
    expect(typeof (mod["workerEnvWriteProblem"] as Function)("node_options", "win32")).toBe("string");
  });
});

describe("NAMES-ROUND path C: the worker's env message", () => {
  it.each(NAMED)("setting %s name %s is refused; nothing is written", async (cls, name) => {
    const apply = (await workerEnv())["applyWorkerEnvValues"] as Function;
    const target: NodeJS.ProcessEnv = {};
    const error = refusalOf(() => apply({ [name]: VALUE, ORDINARY: "x" }, target));
    expect(error.message).toContain(cls);
    expect(error.message).not.toContain(VALUE);
    expect(Object.keys(target)).toEqual([]);
  });
  it.each(NAMED)("deleting %s name %s is refused", async (cls, name) => {
    const apply = (await workerEnv())["applyWorkerEnvValues"] as Function;
    const target: NodeJS.ProcessEnv = { [name]: "launch-value" };
    expect(refusalOf(() => apply({ [name]: null }, target)).message).toContain(cls);
    expect(target[name]).toBe("launch-value");
  });
});

describe("NAMES-ROUND Python child env: an added class is absent from applied and session writes", () => {
  it("drops every added name from both writers and keeps the launch environment whole", async () => {
    const build = await childEnv();
    const applied = Object.fromEntries(NAMED.map(([, name]) => [name, VALUE]));
    const env = build({ launch: { PATH: "/usr/bin", HOME: "/launch-home" }, applied, session: { ...applied, OK_NAME: "1" } }) as Record<string, string>;
    expect({ ...env }).toEqual({ PATH: "/usr/bin", HOME: "/launch-home", OK_NAME: "1" });
  });
});

describe("NAMES-ROUND guards: names a project may still write keep applying on every path", () => {
  const ALLOWED = { FI_API_KEY: "k", FI_SECRET_KEY: "s", LANG: "C.UTF-8", LC_ALL: "C", TZ: "UTC", OPENAI_API_KEY: "o", MY_BASE: "b", HOMEPAGE: "h" };
  it("path A applies them", () => {
    const target: NodeJS.ProcessEnv = {};
    new StudioEnvironment(target).apply(ALLOWED, "The project env");
    expect(Object.keys(target).sort()).toEqual(Object.keys(ALLOWED).sort());
  });
  it("path B accepts them", async () => {
    const validate = await gate();
    expect(() => validate({ inherited: {}, patch: ALLOWED, effective: ALLOWED })).not.toThrow();
  });
  it("path C sets them", async () => {
    const apply = (await workerEnv())["applyWorkerEnvValues"] as Function;
    const target: NodeJS.ProcessEnv = {};
    apply(ALLOWED, target);
    expect(target).toEqual(ALLOWED);
  });
  it("the Python child receives them", async () => {
    const build = await childEnv();
    const env = build({ launch: { PATH: "/usr/bin" }, applied: { FI_API_KEY: "k", LANG: "C", LC_ALL: "C" }, session: { TZ: "UTC" } }) as Record<string, string>;
    expect({ ...env }).toEqual({ PATH: "/usr/bin", FI_API_KEY: "k", LANG: "C", LC_ALL: "C", TZ: "UTC" });
  });
});
