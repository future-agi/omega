// Every path that writes the host's own process environment refuses the same names, and a bridge child started from an
// explicit launcher gets an explicit environment rather than the live process.env. The refusal names the class of the
// name and never a value.
import { describe, expect, it } from "vitest";
import { StudioEnvironment } from "../project/env.js";

const VALUE = "marker-value-0001";

// One example per class; the class is what a refusal names.
const CLASSES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["omega", ["OMEGA_BRIDGE_POSTGRES_PYTHON", "OMEGA_LAYOUT_H_CHILD_IDENTITY"]],
  ["loader", ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PYTHONPATH", "GLIBC_TUNABLES", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE"]],
  ["resolver", ["HOSTALIASES", "LOCALDOMAIN", "RES_OPTIONS", "RESOLV_HOST_CONF", "NIS_PATH", "GCONV_PATH", "GETCONF_DIR", "LOCPATH", "NLSPATH", "TZDIR", "TMPDIR", "MALLOC_ARENA_MAX"]],
  ["TLS trust", ["SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"]],
  ["proxy", ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "GRPC_PROXY", "Http_Proxy", "https_proxy", "no_Proxy"]],
  ["shell", ["PATH", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "GIT_SSH_COMMAND", "git_dir"]]
];
const NAMED = CLASSES.flatMap(([cls, names]) => names.map((name) => [cls, name] as const));
const MALFORMED = ["", "A=B", "A\u0000B"];

function refusalOf(action: () => unknown): Error {
  try { action(); } catch (error) { return error as Error; }
  expect("accepted", "the write was refused").toBe("refused");
  return new Error("unreachable");
}

async function workerEnv(): Promise<Record<string, unknown>> {
  const mod = (await import("./worker-env.js").catch(() => undefined)) as Record<string, unknown> | undefined;
  expect(mod, "worker/worker-env.ts exports the one place the worker's env messages are applied").toBeDefined();
  return mod!;
}

async function childEnv(): Promise<Record<string, unknown>> {
  const mod = (await import("../boundary/bridge-child-environment.js").catch(() => undefined)) as Record<string, unknown> | undefined;
  expect(mod, "boundary/bridge-child-environment.ts exports the explicit bridge child environment").toBeDefined();
  return mod!;
}

describe("HOST-ENV-WRITE-NAMES path A: StudioEnvironment.apply and stage name the class", () => {
  it.each(NAMED)("a project env naming a %s name (%s) is refused with its class, sets nothing and echoes no value", (cls, name) => {
    const target: NodeJS.ProcessEnv = {};
    const error = refusalOf(() => new StudioEnvironment(target).apply({ [name]: VALUE }, "The project env"));
    expect(error.message).toContain(name);
    expect(error.message).toContain(`(${cls})`);
    expect(error.message).not.toContain(VALUE);
    expect(Object.keys(target)).toEqual([]);
    expect(refusalOf(() => new StudioEnvironment({}).stage({ [name]: VALUE }, "LangGraph env")).message).toContain(`(${cls})`);
  });

  it.each(MALFORMED)("a malformed project env name %j is refused as malformed", (name) => {
    const error = refusalOf(() => new StudioEnvironment({}).apply({ [name]: VALUE }, "The project env"));
    expect(error.message).toContain("(malformed)");
    expect(error.message).not.toContain(VALUE);
  });

  it("guard: ordinary names, including ones that only look reserved, still apply", () => {
    const target: NodeJS.ProcessEnv = {};
    new StudioEnvironment(target).apply({ OPENAI_API_KEY: "k", MY_OMEGA_SETTING: "v", PATHWAY: "p", GITHUB_TOKEN: "t", TMPDIR_NOT: "x", PROXY_NAME: "n" }, "The project env");
    expect(Object.keys(target).sort()).toEqual(["GITHUB_TOKEN", "MY_OMEGA_SETTING", "OPENAI_API_KEY", "PATHWAY", "PROXY_NAME", "TMPDIR_NOT"]);
  });
});

describe("HOST-ENV-WRITE-NAMES path B: the host's session env revision refuses the same names", () => {
  async function validate(): Promise<(candidate: unknown) => void> {
    const spawn = await import("./spawn.js");
    const gate = Reflect.get(spawn, "validateStudioSessionEnvRevision") as ((candidate: unknown) => void) | undefined;
    expect(typeof gate, "the host's precommit gate").toBe("function");
    return gate!;
  }

  it.each(NAMED)("a revision setting a %s name (%s) is refused, naming the class and no value", async (cls, name) => {
    const gate = await validate();
    const error = refusalOf(() => gate({ inherited: {}, patch: { [name]: VALUE }, effective: { [name]: VALUE } }));
    expect(`${error.message} ${JSON.stringify(error)}`).toContain(cls);
    expect(`${error.message} ${JSON.stringify(error)}`).not.toContain(VALUE);
  });

  it.each(NAMED)("a revision removing a %s name (%s) is refused too: a delete is a write", async (cls, name) => {
    const gate = await validate();
    const error = refusalOf(() => gate({ inherited: {}, patch: { [name]: null }, effective: {} }));
    expect(`${error.message} ${JSON.stringify(error)}`).toContain(cls);
  });

  it.each(MALFORMED)("a revision naming the malformed name %j is refused", async (name) => {
    const gate = await validate();
    refusalOf(() => gate({ inherited: {}, patch: { [name]: VALUE }, effective: { [name]: VALUE } }));
  });

  it("guard: provider keys and removals of unrelated names are accepted; a node option from the host's launch environment still passes its profile check", async () => {
    const gate = await validate();
    expect(() => gate({ inherited: {}, patch: { OPENAI_API_KEY: VALUE, GONE: null }, effective: { OPENAI_API_KEY: VALUE } })).not.toThrow();
    // INTENDED-CHANGE: the safe value comes from the host's launch environment (inherited), not from the revision.
    expect(() => gate({ inherited: { NODE_OPTIONS: "--max-old-space-size=96" }, patch: { OPENAI_API_KEY: VALUE }, effective: { NODE_OPTIONS: "--max-old-space-size=96", OPENAI_API_KEY: VALUE } })).not.toThrow();
  });
});

describe("HOST-ENV-WRITE-NAMES path C: the worker's env message writes and deletes only accepted names", () => {
  it.each(NAMED)("setting a %s name (%s) is refused, naming the class; nothing is written", async (cls, name) => {
    const mod = await workerEnv();
    const target: NodeJS.ProcessEnv = {};
    const error = refusalOf(() => (mod["applyWorkerEnvValues"] as Function)({ [name]: VALUE, ORDINARY: "x" }, target));
    expect(error.message).toContain(cls);
    expect(error.message).not.toContain(VALUE);
    expect(Object.keys(target)).toEqual([]);
  });

  it.each(NAMED)("deleting a %s name (%s) is refused: a delete is a write", async (cls, name) => {
    const mod = await workerEnv();
    const target: NodeJS.ProcessEnv = { [name]: "launch-value" };
    const error = refusalOf(() => (mod["applyWorkerEnvValues"] as Function)({ [name]: null }, target));
    expect(error.message).toContain(cls);
    expect(target[name]).toBe("launch-value");
  });

  it("guard: ordinary names are set and removed as before", async () => {
    const mod = await workerEnv();
    const target: NodeJS.ProcessEnv = { GONE: "x" };
    (mod["applyWorkerEnvValues"] as Function)({ OPENAI_API_KEY: "k", GONE: null }, target);
    expect(target).toEqual({ OPENAI_API_KEY: "k" });
  });
});

describe("HOST-ENV-WRITE-NAMES PYTHON-CHILD-ENV-FILTERED: an explicit launcher child gets an explicit environment", () => {
  it("is the launch environment plus the accepted names; a name written to the live env afterwards never reaches it", async () => {
    const mod = await childEnv();
    const build = mod["bridgeChildEnvironment"] as Function;
    const env = build({ launch: { PATH: "/usr/bin", HOME: "/home/x" }, applied: { PROJECT_SETTING: "p" }, session: { OPENAI_API_KEY: "k" } }) as Record<string, string>;
    expect({ ...env }).toEqual({ PATH: "/usr/bin", HOME: "/home/x", PROJECT_SETTING: "p", OPENAI_API_KEY: "k" });
  });

  it("drops a refused name from the applied and session writes, and keeps the same name from the launch environment", async () => {
    const mod = await childEnv();
    const build = mod["bridgeChildEnvironment"] as Function;
    const env = build({ launch: { PATH: "/usr/bin" }, applied: { HTTPS_PROXY: "http://a", HOSTALIASES: "h" }, session: { Ssl_Cert_File: "f", PATH: "/evil", OK_NAME: "1" } }) as Record<string, string>;
    expect({ ...env }).toEqual({ PATH: "/usr/bin", OK_NAME: "1" });
  });

  it("a session removal drops an accepted name and nothing else", async () => {
    const mod = await childEnv();
    const build = mod["bridgeChildEnvironment"] as Function;
    const env = build({ launch: { A: "1", B: "2" }, applied: {}, session: { A: null } }) as Record<string, string>;
    expect({ ...env }).toEqual({ B: "2" });
  });

  it("has no prototype, so an inherited name cannot ride along", async () => {
    const mod = await childEnv();
    const env = (mod["bridgeChildEnvironment"] as Function)({ launch: {}, applied: {}, session: {} }) as object;
    expect(Object.getPrototypeOf(env)).toBeNull();
  });
});
