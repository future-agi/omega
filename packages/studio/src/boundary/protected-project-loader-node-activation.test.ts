// Process-port mocks only: not an actual Node SDK, provider, served, or deployed runtime proof.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_MAX_VARIABLES, BRIDGE_PASSED_VARIABLES, BridgeClient, BridgeThreadStore, bridgeEnvironment,
  type BridgeDescribedEntry, type BridgeSource, type BridgeStart, type startBridge
} from "@omega/studio-adapter-bridge";
import { discoverStudioProject } from "../project/manifest.js";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";
import * as foreignSources from "../project/foreign-sources.js";
import { StudioSecretValues } from "../http/redaction.js";


const ports = vi.hoisted(() => ({
  start: vi.fn(), importModule: vi.fn(async () => { throw new Error("No Node project code belongs in the worker"); }),
  after: vi.fn((_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending),
  envFileRead: vi.fn()
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
    const name = String(args[0]).split(/[/\\]/).pop() ?? "";
    if (name === ".env" || name.startsWith(".env.")) {
      ports.envFileRead();
      throw new Error("Automatic Node activation must not read env files");
    }
    return actual.readFileSync(...args);
  } };
});
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/studio-adapter-bridge")>(), startBridge: ports.start
}));
vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined, afterAwait: ports.after, view: () => ({ generationId: 1 }), ticketRequest: () => "node-activation-test" }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(), importFile: ports.importModule })
}));

type StartOptions = Parameters<typeof startBridge>[0];
const roots: string[] = [];
let requirements: string[][];
let optionalRequirements: (string[] | undefined)[];
let stopped: ReturnType<typeof vi.fn>[];
let forwarded: Record<string, string>[];
let order: string[];
let emptyCatalog: boolean;
let describedIds: string[];
/** The stand-in for a bridge process: it describes `describedIds`. */
function beforeStart(): void {
  ports.start.mockReset().mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
    const index = stopped.length;
    order.push(`start-${index}`);
    const stop = vi.fn(() => { order.push(`stop-${index}`); });
    stopped.push(stop);
    const connection = { port: 1, token: "unit-bridge-control" };
    forwarded.push(bridgeEnvironment(options.source, options.environment, connection, options.dataRoot));
    const optionalEnv = optionalRequirements[Math.min(index, optionalRequirements.length - 1)];
    const entries: BridgeDescribedEntry[] = emptyCatalog ? [] : describedIds.map((id) => ({
      id, label: id, framework: null, state: "replay", streams: [], interrupts: false,
      requiredEnv: requirements[Math.min(index, requirements.length - 1)]!,
      ...(optionalEnv === undefined ? {} : { optionalEnv })
    }));
    return {
      ok: true,
      process: { connection, stop, exited: Promise.resolve({ code: 0, signal: null }), exit: () => undefined, lastLine: () => "", hidden: () => [] },
      description: { protocol: "omega-bridge/1", agent: { language: "javascript", version: null }, entries },
      values: entries.map((entry) => ({ omegaBridgeEntry: true, entry, client: new BridgeClient(connection), threads: new BridgeThreadStore(options.dataRoot, entry.id), hidden: [], lastLine: () => "" }))
    };
  });
}
beforeEach(() => {
  requirements = [[]]; optionalRequirements = [undefined]; stopped = []; forwarded = []; order = [];
  emptyCatalog = false; describedIds = ["agent"];
  ports.importModule.mockClear(); ports.envFileRead.mockClear();
  ports.after.mockReset().mockImplementation((_ticket, _states, pending) => pending);
  beforeStart();
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  expect(ports.importModule).not.toHaveBeenCalled();
  expect(ports.envFileRead).not.toHaveBeenCalled();
});
function projectSource(explicit = false) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-protected-node-")));
  roots.push(root);
  writeFileSync(path.join(root, "agent.mjs"), "throw Error('never run by this unit test');\n");
  if (explicit) writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: ["node", "explicit.mjs"], env: ["SYNTHETIC_EXPLICIT"] } }));
  const source = discoverStudioProject(root);
  expect(source.bridges, "ordinary discovery must select its trusted bridge").toHaveLength(1);
  if (!explicit) {
    expect(source.bridges![0]).toMatchObject({ id: "node-discovery", module: "omega:node-discovery", cwd: root, env: [] });
    // Guard a namespace lookup so missing new behavior is an assertion, not a missing-export collection error.
    const isAutomatic = (foreignSources as unknown as { isNodeDiscoveryBridge?: (source: BridgeSource) => boolean }).isNodeDiscoveryBridge;
    expect(isAutomatic).toBeTypeOf("function");
    expect(isAutomatic!(source.bridges![0]!)).toBe(true);
  }
  return source;
}
/** The loader takes its launch environment when its module loads, so each load imports a fresh copy after the test has set its variables. */
function loader(): (capability: never) => ReturnType<typeof createProtectedProjectLoaderForTest> {
  const env = { ...process.env };
  return (capability) => createProtectedProjectLoaderForTest(capability, env);
}
async function load(beforeImport: (values: readonly string[]) => Promise<void> = async () => undefined, explicit = false) {
  return (await loader()({} as never).load({} as never, projectSource(explicit), { beforeImport })).project;
}
function names(options: StartOptions) { return Object.keys(options.environment).sort(); }
function baseline() { return BRIDGE_PASSED_VARIABLES.filter((name) => Object.hasOwn(process.env, name) && typeof process.env[name] === "string").sort(); }
const rejectedNames = [
  "FI_TEST", "fi_test", "OMEGA_TEST", "omega_test", "PYTHONPATH", "pythonhome",
  "NODE_OPTIONS", "node_options", "NODE_TEST", "node_test", "bad-name", "1BAD"
];

describe("protected Node automatic environment activation", () => {
  it("starts once with only the OS and bridge-control baseline when no variables are requested", async () => {
    vi.stubEnv("SYNTHETIC_UNRELATED", "unrelated paper cranes");
    vi.stubEnv("NODE_OPTIONS", "synthetic-unrequested-node-option");
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(beforeImport);
    expect(ports.start).toHaveBeenCalledTimes(1);
    const first: StartOptions = ports.start.mock.calls[0]![0];
    expect(first.source.env).toEqual([]);
    expect(first.source.argv).toHaveLength(2);
    expect(first.source.argv[0]).toBe("node");
    expect(first.source.argv[1]).toMatch(/[/\\]node_runtime[/\\]runtime\.mjs$/);
    expect(names(first)).toEqual(baseline());
    expect(first.environment).not.toBe(process.env);
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_UNRELATED");
    expect(forwarded[0]).not.toHaveProperty("NODE_OPTIONS");
    expect(beforeImport).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledWith([]);
    expect(stopped[0]).not.toHaveBeenCalled();
    expect(project.secretValues).toEqual([]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it("preserves required-only metadata and restarts the same trusted child with exactly selected names", async () => {
    requirements = [["SYNTHETIC_REQUIRED", "SYNTHETIC_REQUIRED"], ["SYNTHETIC_REQUIRED"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "required paper cranes");
    vi.stubEnv("SYNTHETIC_UNRELATED", "unrelated paper cranes");
    const project = await load();
    expect(ports.start).toHaveBeenCalledTimes(2);
    const first: StartOptions = ports.start.mock.calls[0]![0];
    const second: StartOptions = ports.start.mock.calls[1]![0];
    expect(first.source.env).toEqual([]);
    expect(names(first)).toEqual(baseline());
    expect(second.source).toEqual({ ...first.source, env: ["SYNTHETIC_REQUIRED"] });
    expect(names(second)).toEqual([...baseline(), "SYNTHETIC_REQUIRED"].sort());
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_REQUIRED");
    expect(forwarded[1]).toHaveProperty("SYNTHETIC_REQUIRED", "required paper cranes");
    expect(forwarded[1]).not.toHaveProperty("SYNTHETIC_UNRELATED");
    expect(stopped[0]).toHaveBeenCalledTimes(1);
    expect(stopped[1]).not.toHaveBeenCalled();
    expect(order).toEqual(["start-0", "stop-0", "start-1"]);
    expect(project.secretValues).toEqual(["required paper cranes"]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it.each([{ optional: [] }, { optional: ["SYNTHETIC_MISSING"] }])("keeps optional-only $optional on one probe when unconfigured", async ({ optional }) => {
    optionalRequirements = [optional];
    vi.stubEnv("SYNTHETIC_MISSING", undefined);
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(beforeImport);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledWith([]);
    expect(names(ports.start.mock.calls[0]![0])).toEqual(baseline());
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_MISSING");
    expect(stopped[0]).not.toHaveBeenCalled();
    expect(project.secretValues).toEqual([]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it.each(["required", "optional"])("registers selected %s values and awaits masking acknowledgement before restarting", async (field) => {
    const value = "violet paper cranes at noon";
    if (field === "required") requirements = [["SYNTHETIC_SELECTED"]];
    else optionalRequirements = [["SYNTHETIC_SELECTED", "SYNTHETIC_MISSING"]];
    vi.stubEnv("SYNTHETIC_SELECTED", value);
    vi.stubEnv("SYNTHETIC_MISSING", undefined);
    vi.stubEnv("SYNTHETIC_UNRELATED", "unrelated paper cranes");
    const secrets = new StudioSecretValues();
    const echo = JSON.stringify({ message: value, update: { text: value }, final: value });
    expect(secrets.redact(echo)).toBe(echo);
    let acknowledge!: () => void;
    let reached!: () => void;
    const acknowledgement = new Promise<void>((resolve) => { acknowledge = resolve; });
    const announced = new Promise<void>((resolve) => { reached = resolve; });
    const beforeImport = vi.fn(async (values: readonly string[]) => {
      expect(Object.isFrozen(values)).toBe(true);
      if (values.length === 0) return;
      expect(values).toEqual([value]);
      expect(stopped[0]).toHaveBeenCalledTimes(1);
      expect(ports.start).toHaveBeenCalledTimes(1);
      order.push("announce");
      secrets.add(values);
      reached();
      await acknowledgement;
      order.push("acknowledge");
    });
    const pending = load(beforeImport);
    try {
      expect(await Promise.race([announced.then(() => "announced"), pending.then(() => "loaded")])).toBe("announced");
      expect(ports.start).toHaveBeenCalledTimes(1);
      expect(secrets.redact(echo)).not.toContain(value);
    } finally { acknowledge(); }
    const project = await pending;
    expect(beforeImport).toHaveBeenCalledTimes(2);
    expect(beforeImport).toHaveBeenNthCalledWith(1, []);
    expect(order).toEqual(["start-0", "stop-0", "announce", "acknowledge", "start-1"]);
    const first: StartOptions = ports.start.mock.calls[0]![0];
    const second: StartOptions = ports.start.mock.calls[1]![0];
    expect(names(first)).toEqual(baseline());
    expect(first.source.env).toEqual([]);
    expect(second.source).toEqual({ ...first.source, env: ["SYNTHETIC_SELECTED"] });
    expect(names(second)).toEqual([...baseline(), "SYNTHETIC_SELECTED"].sort());
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_SELECTED");
    expect(forwarded[1]).toHaveProperty("SYNTHETIC_SELECTED", value);
    expect(forwarded[1]).not.toHaveProperty("SYNTHETIC_MISSING");
    expect(forwarded[1]).not.toHaveProperty("SYNTHETIC_UNRELATED");
    expect(project.secretValues).toEqual([value]);
    expect(process.env["SYNTHETIC_SELECTED"]).toBe(value);
    expect(secrets.values()).toEqual([value]);
    const childEcho = JSON.stringify({ message: forwarded[1]!["SYNTHETIC_SELECTED"], update: value, final: value });
    expect(new StudioSecretValues(project.secretValues).redact(childEcho)).toBe(secrets.redact(childEcho));
    expect(secrets.redact(childEcho)).not.toContain(value);
    expect(secrets.redact(childEcho)).toContain("message");
    expect(project.entries[0]?.body).toBeDefined();
    expect(stopped[1]).not.toHaveBeenCalled();
  });

  it("retains an empty optional value and performs exactly one restart", async () => {
    optionalRequirements = [["SYNTHETIC_OPTIONAL"]];
    vi.stubEnv("SYNTHETIC_OPTIONAL", "");
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(beforeImport);
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual(["SYNTHETIC_OPTIONAL"]);
    expect(forwarded[1]).toHaveProperty("SYNTHETIC_OPTIONAL", "");
    expect(beforeImport).toHaveBeenNthCalledWith(2, [""]);
    expect(project.secretValues).toEqual([""]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it("deduplicates required and optional names across entries and accepts reordered descriptions", async () => {
    describedIds = ["agent", "other"];
    requirements = [["SYNTHETIC_REQUIRED", "SYNTHETIC_REQUIRED"], ["SYNTHETIC_REQUIRED"]];
    optionalRequirements = [["SYNTHETIC_REQUIRED", "SYNTHETIC_OPTIONAL", "SYNTHETIC_OPTIONAL"], ["SYNTHETIC_OPTIONAL", "SYNTHETIC_REQUIRED"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "required cranes");
    vi.stubEnv("SYNTHETIC_OPTIONAL", "optional cranes");
    const project = await load();
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual(["SYNTHETIC_OPTIONAL", "SYNTHETIC_REQUIRED"]);
    expect(project.secretValues).toEqual(["optional cranes", "required cranes"]);
    expect(project.entries).toHaveLength(2);
    expect(project.entries.every((entry) => entry.body !== undefined)).toBe(true);
    expect(stopped[1]).not.toHaveBeenCalled();
  });

  it("accepts valid lowercase and underscore-prefixed requested names", async () => {
    requirements = [["synthetic_required42"]];
    optionalRequirements = [["_SYNTHETIC_OPTIONAL"]];
    vi.stubEnv("synthetic_required42", "lowercase cranes");
    vi.stubEnv("_SYNTHETIC_OPTIONAL", "underscore cranes");
    const project = await load();
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual(["_SYNTHETIC_OPTIONAL", "synthetic_required42"]);
    expect(forwarded[1]).toHaveProperty("synthetic_required42", "lowercase cranes");
    expect(forwarded[1]).toHaveProperty("_SYNTHETIC_OPTIONAL", "underscore cranes");
    expect(project.entries[0]?.body).toBeDefined();
  });

  it.each([{ value: undefined, label: "absent" }, { value: "", label: "empty" }])("refuses a $label required value even if also optional", async ({ value }) => {
    requirements = [["SYNTHETIC_MISSING", "SYNTHETIC_PRESENT"]];
    optionalRequirements = [["SYNTHETIC_MISSING"]];
    vi.stubEnv("SYNTHETIC_MISSING", value);
    vi.stubEnv("SYNTHETIC_PRESENT", "configured cranes");
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(beforeImport);
    expect(project.entries[0]?.loadError?.message).toContain("Missing required variables: SYNTHETIC_MISSING");
    expect(project.entries[0]?.body).toBeUndefined();
    expect(project.secretValues).toEqual([]);
    expect(JSON.stringify(project)).not.toContain("configured cranes");
    expect(beforeImport).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledWith([]);
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_PRESENT");
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it.each(rejectedNames)("refuses configured required name %s before forwarding or registering values", async (name) => {
    requirements = [[name]];
    vi.stubEnv(name, "refused paper cranes");
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(beforeImport);
    expect(project.entries[0]?.loadError?.message).toContain(name);
    expect(project.entries[0]?.body).toBeUndefined();
    expect(project.secretValues).toEqual([]);
    expect(JSON.stringify(project)).not.toContain("refused paper cranes");
    expect(beforeImport).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledWith([]);
    expect(forwarded[0]).not.toHaveProperty(name);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it.each(rejectedNames)("refuses even unconfigured optional name %s before forwarding required values", async (name) => {
    requirements = [["SYNTHETIC_REQUIRED"]];
    optionalRequirements = [[name]];
    vi.stubEnv(name, undefined);
    vi.stubEnv("SYNTHETIC_REQUIRED", "required cranes");
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(beforeImport);
    expect(project.entries[0]?.loadError?.message).toContain(name);
    expect(project.entries[0]?.body).toBeUndefined();
    expect(project.secretValues).toEqual([]);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledWith([]);
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_REQUIRED");
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it("bounds the combined required and optional name list before selecting values", async () => {
    const requested = Array.from({ length: BRIDGE_MAX_VARIABLES + 1 }, (_, index) => `SYNTHETIC_REQUEST_${index}`);
    requirements = [requested.slice(0, 1)];
    optionalRequirements = [requested.slice(1)];
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain("too many variable names");
    expect(project.entries[0]?.body).toBeUndefined();
    expect(project.secretValues).toEqual([]);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it.each(["added", "removed"])("refuses %s optional metadata after restart even if the selected union is unchanged", async (change) => {
    requirements = [["SYNTHETIC_REQUIRED"]];
    optionalRequirements = change === "added" ? [[], ["SYNTHETIC_MISSING"]] : [["SYNTHETIC_REQUIRED"], []];
    vi.stubEnv("SYNTHETIC_REQUIRED", "required cranes");
    vi.stubEnv("SYNTHETIC_MISSING", undefined);
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain("optionalEnv changed after restart");
    expect(project.entries[0]?.body).toBeUndefined();
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
    expect(stopped[1]).toHaveBeenCalledTimes(1);
    expect(project.secretValues).toEqual(["required cranes"]);
  });

  it.each(["added", "removed", "replaced"])("refuses %s required metadata after one restart and never starts a third child", async (change) => {
    requirements = [["SYNTHETIC_REQUIRED"], change === "added" ? ["SYNTHETIC_REQUIRED", "SYNTHETIC_SECOND"] : change === "removed" ? [] : ["SYNTHETIC_SECOND"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "first paper cranes");
    vi.stubEnv("SYNTHETIC_SECOND", "second paper cranes");
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain("requiredEnv changed after restart");
    expect(project.entries[0]?.body).toBeUndefined();
    expect(project.secretValues).toEqual(["first paper cranes"]);
    expect(new StudioSecretValues(project.secretValues).redact(JSON.stringify(project))).not.toContain("first paper cranes");
    expect(JSON.stringify(project)).not.toContain("second paper cranes");
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
    expect(stopped[1]).toHaveBeenCalledTimes(1);
    expect(forwarded[1]).not.toHaveProperty("SYNTHETIC_SECOND");
  });

  it.each([
    { field: "required", name: "NODE_OPTIONS" }, { field: "required", name: "node_test" },
    { field: "optional", name: "NODE_OPTIONS" }, { field: "optional", name: "node_test" },
    { field: "optional", name: "FI_TEST" }, { field: "optional", name: "OMEGA_TEST" },
    { field: "optional", name: "PYTHONPATH" }, { field: "optional", name: "bad-name" }
  ])("validates $field name $name again after restart", async ({ field, name }) => {
    requirements = field === "required" ? [["SYNTHETIC_REQUIRED"], ["SYNTHETIC_REQUIRED", name]] : [["SYNTHETIC_REQUIRED"]];
    optionalRequirements = field === "optional" ? [[], [name]] : [undefined];
    vi.stubEnv("SYNTHETIC_REQUIRED", "required cranes");
    vi.stubEnv(name, undefined);
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain(name);
    expect(project.entries[0]?.loadError?.message).not.toContain("changed after restart");
    expect(project.entries[0]?.body).toBeUndefined();
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(forwarded[1]).not.toHaveProperty(name);
    expect(project.secretValues).toEqual(["required cranes"]);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
    expect(stopped[1]).toHaveBeenCalledTimes(1);
  });

  it.each([
    { field: "required", mode: "rejection" }, { field: "required", mode: "revocation" },
    { field: "optional", mode: "rejection" }, { field: "optional", mode: "revocation" }
  ])("does not restart after the $field-value masking handshake encounters $mode", async ({ field, mode }) => {
    if (field === "required") requirements = [["SYNTHETIC_SELECTED"]];
    else optionalRequirements = [["SYNTHETIC_SELECTED"]];
    vi.stubEnv("SYNTHETIC_SELECTED", "selected paper cranes");
    const refusal = new Error(`test masking handshake ${mode}`);
    let selectedAnnounced = false;
    const beforeImport = vi.fn(async (values: readonly string[]) => {
      if (values.length === 0) return;
      selectedAnnounced = true;
      expect(stopped[0]).toHaveBeenCalledTimes(1);
      if (mode === "rejection") throw refusal;
    });
    if (mode === "revocation") ports.after.mockImplementation(async (_ticket, _states, pending) => {
      const value = await pending;
      if (selectedAnnounced) throw refusal;
      return value;
    });
    await expect(load(beforeImport)).rejects.toBe(refusal);
    expect(beforeImport).toHaveBeenCalledTimes(2);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it("keeps a successful empty child catalog non-runnable", async () => {
    emptyCatalog = true;
    expect((await load()).entries).toEqual([]);
    expect(ports.start).toHaveBeenCalledTimes(1);
  });

  it("preserves duplicate-entry refusal and child cleanup", async () => {
    const source = projectSource();
    const project = (await loader()({} as never).load({} as never, {
      ...source, declarations: [{ type: "invalid", id: "agent", module: "./missing.ts", message: "invalid declaration" }]
    }, { beforeImport: async () => undefined })).project;
    expect(project.entries[1]?.loadError?.code).toBe("invalid_entry");
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it.each(["probe", "restart"])("stops the newly described child when lifecycle revokes the %s startup await", async (phase) => {
    if (phase === "restart") {
      requirements = [["SYNTHETIC_REQUIRED"]];
      vi.stubEnv("SYNTHETIC_REQUIRED", "required cranes");
    }
    const refusal = new Error("test lifecycle revoked");
    const starts = phase === "probe" ? 1 : 2;
    ports.after.mockImplementation(async (_ticket, _states, pending) => {
      const value = await pending;
      if (value && typeof value === "object" && "ok" in value && stopped.length === starts) throw refusal;
      return value;
    });
    await expect(load()).rejects.toBe(refusal);
    expect(ports.start).toHaveBeenCalledTimes(starts);
    for (const stop of stopped) expect(stop).toHaveBeenCalledTimes(1);
  });

  it("leaves explicit Node commands and env declarations outside the automatic handshake", async () => {
    requirements = [["NODE_OPTIONS"]];
    optionalRequirements = [["FI_TEST"]];
    vi.stubEnv("SYNTHETIC_EXPLICIT", "explicit paper cranes");
    const project = await load(async () => undefined, true);
    expect(ports.start).toHaveBeenCalledTimes(1);
    const options: StartOptions = ports.start.mock.calls[0]![0];
    expect(options.source).toMatchObject({ module: "./omega.studio.json#bridge", argv: ["node", "explicit.mjs"], env: ["SYNTHETIC_EXPLICIT"] });
    // The explicit launcher gets a copy of the host launch environment (it needs PATH), not the live process.env object.
    expect(options.environment).not.toBe(process.env);
    expect(options.environment).toHaveProperty("SYNTHETIC_EXPLICIT", "explicit paper cranes");
    expect(forwarded[0]).toHaveProperty("SYNTHETIC_EXPLICIT", "explicit paper cranes");
    expect(stopped[0]).not.toHaveBeenCalled();
    expect(project.entries[0]?.body).toBeDefined();
  });
});

describe("a project with Python and JavaScript agents", () => {
  type Described = { readonly id: string; readonly loadError?: { readonly code: string; readonly message: string; readonly hint: string | null } };
  async function open(python: readonly Described[], node: readonly Described[], options: { readonly dev?: boolean; readonly named?: boolean } = {}) {
    const base = ports.start.getMockImplementation()! as (options: StartOptions) => Promise<BridgeStart>;
    ports.start.mockImplementation(async (start: StartOptions) => {
      const each = foreignSources.isNodeDiscoveryBridge(start.source) ? node : python;
      describedIds = each.map(({ id }) => id);
      const result = await base(start);
      if (result.ok) for (const [index, { loadError }] of each.entries()) if (loadError !== undefined) Object.assign(result.values[index]!.entry, { loadError });
      return result;
    });
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-protected-two-")));
    roots.push(root);
    writeFileSync(path.join(root, "agent.mjs"), "import { ToolLoopAgent } from 'ai';\nexport const clerk = new ToolLoopAgent({});\n");
    writeFileSync(path.join(root, "desk.py"), "raise RuntimeError('never run by this unit test')\n");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { ai: "7" }, ...(options.named === false ? {} : { omega: { agents: [{ framework: "vercel-ai", module: "./agent.mjs", export: "agent" }] } }) }));
    const said: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((text) => { said.push(String(text)); return true; });
    try {
      const { project } = await loader()({} as never).load({} as never, discoverStudioProject(root), { beforeImport: async () => undefined, ...options });
      return { said: said.join(""), entries: project.entries.map(({ id, source, body, loadError }) => ({ id, module: source.module, open: body !== undefined, loadError })) };
    } finally { stderr.mockRestore(); }
  }
  const broken = { code: "discovery_failed", message: "Error: Cannot find the package 'next' (app/route.ts)", hint: "Install next in the project." };

  it("opens the agents of both, Python first", async () => {
    const { entries } = await open([{ id: "desk.clerk" }], [{ id: "agent.agent" }, { id: "agent.other" }]);
    expect(entries).toEqual([
      { id: "desk.clerk", module: "omega:python-discovery", open: true, loadError: undefined },
      { id: "agent.agent", module: "omega:node-discovery", open: true, loadError: undefined },
      { id: "agent.other", module: "omega:node-discovery", open: true, loadError: undefined }
    ]);
    expect(ports.start).toHaveBeenCalledTimes(2);
    for (const stop of stopped) expect(stop).not.toHaveBeenCalled();
  });

  it("keeps the Python agent of an id that both have, says so of the other one, and opens the rest", async () => {
    const both: [readonly Described[], readonly Described[]] = [[{ id: "agent.agent" }], [{ id: "agent.agent" }, { id: "agent.other" }]];
    const { entries } = await open(...both, { dev: true });
    expect(entries.map(({ id, module, open: opens }) => [id, module, opens])).toEqual([
      ["agent.agent", "omega:python-discovery", true], ["agent.agent-node", "omega:node-discovery", false], ["agent.other", "omega:node-discovery", true]
    ]);
    expect(entries[1]!.loadError).toEqual({
      code: "invalid_entry", message: "agent.agent is in this project twice, in Python and in JavaScript. The Python one keeps the id.",
      hint: "Rename the file or the export of one of them and save."
    });
  });

  it("starts nothing that package.json does not name, and says which file looks like an agent and what to write; once", async () => {
    const line = 'omega: ./agent.mjs looks like a JavaScript agent. Beside Python agents Omega starts no JavaScript by itself. To open it (the file is run then), write into package.json: ' +
      '"omega": { "agents": [{"framework":"vercel-ai","module":"./agent.mjs","export":"clerk"}] }\n';
    for (const options of [{ dev: true }, {}]) {
      const { entries, said } = await open([{ id: "desk.clerk" }], [{ id: "agent.agent" }], { ...options, named: false });
      expect(entries).toEqual([{ id: "desk.clerk", module: "omega:python-discovery", open: true, loadError: undefined }]);
      expect(ports.start).toHaveBeenCalledTimes(1);
      expect(said).toBe(line);
      ports.start.mockReset(); beforeStart();
    }
  });

  it("lists a named agent that does not load beside the ones that do, on a server too", async () => {
    for (const dev of [true, false]) {
      const { entries } = await open([{ id: "desk.clerk" }], [{ id: "discovery-error", loadError: broken }], { dev });
      expect(entries).toEqual([{ id: "desk.clerk", module: "omega:python-discovery", open: true, loadError: undefined },
        { id: "discovery-error", module: "omega:node-discovery", open: false, loadError: { code: "module_failed", message: broken.message, hint: broken.hint } }]);
      ports.start.mockReset(); beforeStart();
    }
  });

  it("starts both at the same time: the JavaScript part does not wait for the Python one, and its ids still give way", async () => {
    const base = ports.start.getMockImplementation()! as (options: StartOptions) => Promise<BridgeStart>;
    const python = Promise.withResolvers<void>();
    ports.start.mockImplementation(async (start: StartOptions) => {
      if (foreignSources.isNodeDiscoveryBridge(start.source)) { setTimeout(python.resolve, 20); return base(start); }
      const result = base(start);
      await python.promise; // It ends only after the JavaScript part has started.
      return result;
    });
    const { entries } = await open([{ id: "agent.agent" }], [{ id: "agent.agent" }, { id: "agent.other" }], { dev: true });
    expect(entries.map(({ id, module }) => [id, module])).toEqual([
      ["agent.agent", "omega:python-discovery"], ["agent.agent-node", "omega:node-discovery"], ["agent.other", "omega:node-discovery"]
    ]);
  });

  it("gives the JavaScript part 15 seconds from the start, all its starts together, and says so when they are over", async () => {
    const limits: (readonly [boolean, number | undefined])[] = [];
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const late = { code: "module_failed", message: "omega:node-discovery: its process did not answer /omega-bridge/v1/health within 15 s.", hint: "It must listen." } as const;
      const base = ports.start.getMockImplementation()! as (options: StartOptions) => Promise<BridgeStart>;
      const slow = async (start: StartOptions): Promise<BridgeStart> => {
        const node = foreignSources.isNodeDiscoveryBridge(start.source);
        limits.push([node, start.timeoutMs]);
        if (!node) return base(start);
        now += start.timeoutMs!;
        return { ok: false, loadError: late };
      };
      ports.start.mockImplementation(slow);
      const listed = await open([{ id: "desk.clerk" }], [], { dev: true });
      expect(limits).toEqual([[false, undefined], [true, 15_000]]);
      const loadError = { code: "module_failed", message: "The JavaScript agents did not finish loading in 15 seconds." };
      const hint = "One of their files waits for something while it loads. Let it do that in a function instead.";
      expect(listed.entries).toMatchObject([{ id: "desk.clerk", open: true }, { id: "node-discovery", open: false, loadError: { ...loadError, hint } }]);
    } finally { clock.mockRestore(); }
  });
});
