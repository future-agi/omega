// Unit process-port mocks only: not actual SDK, provider, C1-C3, or lifecycle runtime proof.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRIDGE_PASSED_VARIABLES, BridgeClient, BridgeThreadStore, bridgeEnvironment,
  type BridgeDescribedEntry, type BridgeStart, type startBridge
} from "@omega/studio-adapter-bridge";
import { discoverStudioProject } from "../project/manifest.js";
import { StudioSecretValues } from "../http/redaction.js";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";


const ports = vi.hoisted(() => ({
  start: vi.fn(), importModule: vi.fn(async () => { throw new Error("No Python code belongs in the worker"); }),
  after: vi.fn((_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending)
}));
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/studio-adapter-bridge")>(), startBridge: ports.start
}));
vi.mock("./private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined, afterAwait: ports.after, view: () => ({ generationId: 1 }), ticketRequest: () => "python-activation-test" }),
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
beforeEach(() => {
  requirements = [[]]; stopped = []; forwarded = []; order = []; emptyCatalog = false; describedIds = ["agent"];
  optionalRequirements = [undefined];
  ports.importModule.mockClear();
  ports.after.mockReset().mockImplementation((_ticket, _states, pending) => pending);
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
      description: { protocol: "omega-bridge/1", agent: { language: "python", version: null }, entries },
      values: entries.map((entry) => ({ omegaBridgeEntry: true, entry, client: new BridgeClient(connection), threads: new BridgeThreadStore(options.dataRoot, entry.id), hidden: [], lastLine: () => "" }))
    };
  });
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** The loader takes its launch environment when its module loads, so each load imports a fresh copy after the test has set its variables. */
function freshLoader(): (capability: never) => ReturnType<typeof createProtectedProjectLoaderForTest> {
  const env = { ...process.env };
  return (capability) => createProtectedProjectLoaderForTest(capability, env);
}
async function load(explicit = false, beforeImport: (values: readonly string[]) => Promise<void> = async () => undefined) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-protected-python-")));
  roots.push(root);
  writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\nraise RuntimeError('never run by this unit test')\n");
  if (explicit) writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: { command: ["python3", "explicit.py"], env: ["SYNTHETIC_EXPLICIT"] } }));
  const source = discoverStudioProject(root);
  expect(source.bridges, "ordinary discovery must select its trusted bridge").toHaveLength(1);
  return (await freshLoader()({} as never).load({} as never, source, { beforeImport })).project;
}
function names(options: StartOptions) { return Object.keys(options.environment).sort(); }
function baseline() { return BRIDGE_PASSED_VARIABLES.filter((name) => Object.hasOwn(process.env, name) && typeof process.env[name] === "string").sort(); }

async function loadInline(beforeImport: (values: readonly string[], exactValues?: readonly string[]) => Promise<void>, projectEnv?: Record<string, string>, inlineEnv = { STUDIO_TEST_INLINE: "declared-inline-value" } as Record<string, string>, secrets?: StudioSecretValues) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-protected-inline-")));
  roots.push(root);
  writeFileSync(path.join(root, "graph.py"), "raise RuntimeError('unit test must not import')\n");
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:graph" }, env: inlineEnv }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], env: projectEnv, foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
  return (await freshLoader()({} as never).load({} as never, discoverStudioProject(root), { beforeImport, ...(secrets === undefined ? {} : { secrets }) })).project;
}

describe("imported Python inline env staging", () => {
  it.each([93, 100])("ROW28-R01 accepts %i inline names with eight unset advertised optional names", async (count) => {
    const inline = Object.fromEntries(Array.from({ length: count }, (_, i) => [`STUDIO_INLINE_${i}`, `inline-${i}`]));
    const optional = Array.from({ length: 8 }, (_, i) => `STUDIO_OPTIONAL_${i}`);
    for (const name of [...Object.keys(inline), ...optional]) vi.stubEnv(name, undefined);
    optionalRequirements = [optional];
    const project = await loadInline(async () => undefined, undefined, inline);
    expect(project.entries[0]?.loadError).toBeUndefined();
    expect(project.entries[0]?.body).toBeDefined();
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(forwarded[0]).toMatchObject(inline);
  });

  it.each([99, 100])("ROW28-R02 bounds the actual union when %i inline names gain an optional value", async (count) => {
    const inline = Object.fromEntries(Array.from({ length: count }, (_, i) => [`STUDIO_INLINE_${i}`, `inline-${i}`]));
    for (const name of Object.keys(inline)) vi.stubEnv(name, undefined);
    vi.stubEnv("STUDIO_OPTIONAL", "optional-value");
    optionalRequirements = [["STUDIO_OPTIONAL"]];
    const project = await loadInline(async () => undefined, undefined, inline);
    if (count === 99) {
      expect(project.entries[0]?.loadError).toBeUndefined();
      expect(ports.start).toHaveBeenCalledTimes(2);
      expect(ports.start.mock.calls[1]![0].source.env).toHaveLength(100);
      expect(forwarded[1]).toMatchObject({ ...inline, STUDIO_OPTIONAL: "optional-value" });
    } else {
      expect(project.entries[0]?.loadError).toMatchObject({ code: "env_unreadable", message: expect.stringContaining("too many") });
      expect(ports.start).toHaveBeenCalledTimes(1);
      expect(stopped[0]).toHaveBeenCalledTimes(1);
    }
  });

  it.each([undefined, "shell-constructor"])("ROW28-R03 stages own constructor for the child and masks only strings (shell=%s)", async (shell) => {
    const original = Object.getOwnPropertyDescriptor(process.env, "constructor");
    try {
      delete process.env["constructor"];
      if (shell !== undefined) process.env["constructor"] = shell;
      const beforeImport = vi.fn(async (values: readonly string[]) => {
        expect(values.every((value) => typeof value === "string")).toBe(true);
        expect(values).toContain("inline-constructor");
        if (shell !== undefined) expect(values).toContain(shell);
        expect(new StudioSecretValues(values).redact(JSON.stringify(values))).not.toContain("inline-constructor");
      });
      const project = await loadInline(beforeImport, undefined, { constructor: "inline-constructor" });
      expect(project.entries[0]?.loadError).toBeUndefined();
      // Staged for the child, never written to this process's environment: only a shell value is there.
      expect(Object.hasOwn(process.env, "constructor")).toBe(shell !== undefined);
      expect(forwarded[0]?.["constructor"]).toBe(shell ?? "inline-constructor");
      expect(beforeImport).toHaveBeenCalledTimes(1);
    } finally {
      if (original === undefined) delete process.env["constructor"];
      else Object.defineProperty(process.env, "constructor", original);
    }
    expect(Object.getOwnPropertyDescriptor(process.env, "constructor")).toEqual(original);
  });

  it("ROW28-U01 waits for masking acknowledgement before the first child and retains names on restart", async () => {
    vi.stubEnv("STUDIO_TEST_INLINE", undefined);
    vi.stubEnv("SYNTHETIC_OPTIONAL", "optional-inline-companion");
    vi.stubEnv("SYNTHETIC_UNRELATED", "unlisted-value");
    optionalRequirements = [["SYNTHETIC_OPTIONAL"]];
    let acknowledge!: () => void;
    let announced!: () => void;
    const ack = new Promise<void>((resolve) => { acknowledge = resolve; });
    const announcement = new Promise<void>((resolve) => { announced = resolve; });
    const pending = loadInline(async (values) => {
      if (ports.start.mock.calls.length > 0) return;
      expect(values).toContain("declared-inline-value");
      announced(); await ack;
    });
    try {
      expect(await Promise.race([announcement.then(() => "announced"), pending.then(() => "loaded")])).toBe("announced");
      expect(ports.start).not.toHaveBeenCalled();
    } finally { acknowledge(); }
    const project = await pending;
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(forwarded.map((env) => env["STUDIO_TEST_INLINE"])).toEqual(["declared-inline-value", "declared-inline-value"]);
    expect(forwarded.every((env) => !Object.hasOwn(env, "SYNTHETIC_UNRELATED"))).toBe(true);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual(["STUDIO_TEST_INLINE", "SYNTHETIC_OPTIONAL"]);
    expect(project.secretValues).toContain("declared-inline-value");
    expect(ports.importModule).not.toHaveBeenCalled();
  });

  it("ROW28-U02 preserves shell precedence and masks both values before first child", async () => {
    vi.stubEnv("STUDIO_TEST_INLINE", "shell-inline-value");
    const beforeImport = vi.fn(async (values: readonly string[]) => {
      expect(ports.start).not.toHaveBeenCalled();
      expect(values).toEqual(expect.arrayContaining(["declared-inline-value", "shell-inline-value"]));
    });
    await loadInline(beforeImport);
    expect(forwarded[0]?.["STUDIO_TEST_INLINE"]).toBe("shell-inline-value");
  });

  it("ROW28-U03 conflicting project and inline maps fail before any child", async () => {
    vi.stubEnv("STUDIO_TEST_INLINE", undefined);
    await expect(loadInline(async () => undefined, { STUDIO_TEST_INLINE: "conflicting-project-value" })).rejects.toThrow(/different value/);
    expect(ports.start).not.toHaveBeenCalled();
  });

  it.each(["NODE_OPTIONS", "GCONV_PATH", "gconv_path"])("ROW28-S02 inline %s is refused before staging or starting any bridge child", async (name) => {
    vi.stubEnv(name, undefined);
    await expect(loadInline(async () => undefined, undefined, { [name]: "--require ./preload.cjs" }))
      .rejects.toThrow(new RegExp(`LangGraph inline env refuses ${name}`));
    expect(process.env[name]).toBeUndefined();
    expect(ports.start).not.toHaveBeenCalled();
  });

  it.each([false, true])("ROW28-S03 masks split child output on the probe and restart, including failed starts (failed=%s)", async (failed) => {
    vi.stubEnv("STUDIO_TEST_INLINE", "effective-inline-value");
    vi.stubEnv("SYNTHETIC_OPTIONAL", "optional-inline-companion");
    optionalRequirements = [["SYNTHETIC_OPTIONAL"]];
    let stderr = "";
    const capture = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
    const original = ports.start.getMockImplementation()!;
    ports.start.mockImplementation(async (options: StartOptions & { readonly outputClosed?: () => void }): Promise<BridgeStart> => {
      // Legacy one-argument sinks default to stdout; exercise chunk boundaries and a held final prefix.
      options.output?.("child declared-inli");
      options.output?.("ne-value effective-inli");
      options.output?.("ne-value done d");
      const started = await original(options) as BridgeStart;
      options.outputClosed?.();
      return failed ? { ok: false, loadError: { code: "module_failed", message: "fixture exited", hint: null } } : started;
    });
    try {
      await loadInline(async () => undefined);
      expect(ports.start).toHaveBeenCalledTimes(failed ? 1 : 2);
      expect(stderr).not.toContain("declared-inline-value");
      expect(stderr).not.toContain("effective-inline-value");
      expect(stderr).toBe("child [redacted] [redacted] done d".repeat(failed ? 1 : 2));
    } finally { capture.mockRestore(); }
  });

  it("says the bridge's line on LangGraph releases once, although the project is started twice", async () => {
    optionalRequirements = [["SYNTHETIC_OPTIONAL"]];
    vi.stubEnv("SYNTHETIC_OPTIONAL", "optional-inline-companion");
    const said = "LangGraph: this project has langgraph 9.8.7, which this Omega release was not tested with.\n";
    let stderr = "";
    const capture = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
    const original = ports.start.getMockImplementation()!;
    ports.start.mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
      options.output?.(`a line of the project\n${said}`, "stderr");
      const started = await original(options) as BridgeStart;
      options.outputClosed?.();
      return started;
    });
    try {
      await loadInline(async () => undefined);
      expect(ports.start).toHaveBeenCalledTimes(2);
      expect(stderr).toBe(`a line of the project\n${said}a line of the project\n`);
    } finally { capture.mockRestore(); }
  });

  it("ROW28-R06 keeps stdout masking state separate from interleaved stderr and flushes each pipe", async () => {
    vi.stubEnv("STUDIO_TEST_INLINE", undefined);
    let stderr = "";
    const capture = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
    const original = ports.start.getMockImplementation()!;
    ports.start.mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
      options.output?.("stdout declared-inli", "stdout");
      options.output?.("stderr diagnostic d", "stderr");
      options.output?.("ne-value done de", "stdout");
      const started = await original(options) as BridgeStart;
      options.outputClosed?.();
      return started;
    });
    try {
      await loadInline(async () => undefined);
      expect(stderr).not.toContain("declared-inli");
      expect(stderr).not.toContain("ne-value");
      expect(stderr).toContain("[redacted] done ");
      expect(stderr).toContain("stderr diagnostic ");
      expect(stderr.endsWith("ded"), "both held pipe tails are flushed independently").toBe(true);
    } finally { capture.mockRestore(); }
  });

  it("ROW28-R08 replacement child logs use the live masking source, including historical exact values", async () => {
    vi.stubEnv("STUDIO_TEST_INLINE", undefined);
    vi.stubEnv("SYNTHETIC_OPTIONAL", "optional-inline-companion");
    optionalRequirements = [["SYNTHETIC_OPTIONAL"]];
    const secrets = new StudioSecretValues([], ["old7"]); // Rotated out, below the ordinary eight-character floor.
    let stderr = "";
    const capture = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
    const original = ports.start.getMockImplementation()!;
    ports.start.mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
      const result = await original(options) as BridgeStart;
      if (ports.start.mock.calls.length === 2) {
        options.output?.("replacement old", "stdout");
        secrets.add([], ["late7"]); // Also observe additions made after this child's sink was constructed.
        options.output?.("7 new7 late7", "stdout");
      }
      options.outputClosed?.();
      return result;
    });
    try {
      await loadInline(async (values, exactValues) => { secrets.add(values, exactValues); }, undefined, { STUDIO_TEST_INLINE: "new7" }, secrets);
      expect(ports.start).toHaveBeenCalledTimes(2);
      expect(stderr).toBe("replacement [redacted] [redacted] [redacted]");
      for (const secret of ["old7", "new7", "late7"]) expect(stderr).not.toContain(secret);
    } finally { capture.mockRestore(); }
  });

  it("ROW28-S04 announces declared and effective seven-character inline values for exact masking", async () => {
    vi.stubEnv("STUDIO_TEST_INLINE", "e7Q2m9Z");
    const announce = vi.fn(async (_values: readonly string[], _exactValues?: readonly string[]) => undefined);
    const project = await loadInline(announce, undefined, { STUDIO_TEST_INLINE: "v7Q2m9Z" });
    expect(announce).toHaveBeenCalledWith(expect.arrayContaining(["v7Q2m9Z", "e7Q2m9Z"]), expect.arrayContaining(["v7Q2m9Z", "e7Q2m9Z"]));
    expect(project.exactSecretValues).toEqual(expect.arrayContaining(["v7Q2m9Z", "e7Q2m9Z"]));
  });
});

describe("protected Python automatic optionalEnv activation", () => {
  const crewaiControls = ["CREWAI_DISABLE_VERSION_CHECK", "CREWAI_DISABLE_TELEMETRY", "CREWAI_DISABLE_TRACKING", "OTEL_SDK_DISABLED"];

  it.each(crewaiControls)("forwards configured CrewAI opt-out %s through the protected loader", async (name) => {
    optionalRequirements = [crewaiControls];
    for (const control of crewaiControls) vi.stubEnv(control, undefined);
    vi.stubEnv(name, "true");
    vi.stubEnv("FI_CREWAI_UNRELATED", "unrelated-fi-value");
    vi.stubEnv("OMEGA_CREWAI_UNRELATED", "unrelated-omega-value");
    vi.stubEnv("CREWAI_UNRELATED", "unrelated-value");
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(false, beforeImport);
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual([name]);
    expect(forwarded[0]).not.toHaveProperty(name);
    expect(forwarded[1]).toHaveProperty(name, "true");
    // `true` is no secret: hidden, it would go from every answer.
    expect(beforeImport).toHaveBeenNthCalledWith(2, []);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
    for (const excluded of ["FI_CREWAI_UNRELATED", "OMEGA_CREWAI_UNRELATED", "CREWAI_UNRELATED", ...crewaiControls.filter((control) => control !== name)]) {
      expect(forwarded[1]).not.toHaveProperty(excluded);
    }
    expect(Object.keys(forwarded[1]!).filter((key) => key.startsWith("OMEGA_")).sort()).toEqual([
      "OMEGA_BRIDGE_DATA", "OMEGA_BRIDGE_PORT", "OMEGA_BRIDGE_PROTOCOL", "OMEGA_BRIDGE_SERDE_RESTRICTED", "OMEGA_BRIDGE_TOKEN"
    ]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it("does not require or invent unconfigured CrewAI opt-outs", async () => {
    optionalRequirements = [crewaiControls];
    for (const control of crewaiControls) vi.stubEnv(control, undefined);
    const project = await load();
    expect(ports.start).toHaveBeenCalledTimes(1);
    for (const control of crewaiControls) expect(forwarded[0]).not.toHaveProperty(control);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it("preserves required-only activation when optionalEnv is absent", async () => {
    requirements = [["SYNTHETIC_REQUIRED"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "synthetic-required-value");
    const project = await load();
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual(["SYNTHETIC_REQUIRED"]);
    expect(project.entries[0]?.body).toBeDefined();
    expect(project.secretValues).toEqual(["synthetic-required-value"]);
  });

  it.each([{ optional: [] }, { optional: ["SYNTHETIC_MISSING"] }])("keeps optional-only $optional on one probe when no values are configured", async ({ optional }) => {
    optionalRequirements = [optional];
    vi.stubEnv("SYNTHETIC_MISSING", undefined);
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(false, beforeImport);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenNthCalledWith(1, []);
    expect(names(ports.start.mock.calls[0]![0])).toEqual(baseline());
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_MISSING");
    expect(stopped[0]).not.toHaveBeenCalled();
    expect(project.secretValues).toEqual([]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it("forwards configured optional values only after masking acknowledgement and omits unrelated values", async () => {
    const value = "amber paper lanterns at dusk";
    optionalRequirements = [["SYNTHETIC_OPTIONAL", "SYNTHETIC_MISSING"]];
    vi.stubEnv("SYNTHETIC_OPTIONAL", value);
    vi.stubEnv("SYNTHETIC_MISSING", undefined);
    vi.stubEnv("SYNTHETIC_UNRELATED", "unrelated paper lanterns");
    const secrets = new StudioSecretValues();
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
    const pending = load(false, beforeImport);
    try {
      expect(await Promise.race([announced.then(() => "announced"), pending.then(() => "loaded")])).toBe("announced");
      expect(ports.start).toHaveBeenCalledTimes(1);
      expect(secrets.redact(JSON.stringify({ message: value, update: value, final: value }))).not.toContain(value);
    } finally { acknowledge(); }
    const project = await pending;
    expect(beforeImport).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["start-0", "stop-0", "announce", "acknowledge", "start-1"]);
    const first: StartOptions = ports.start.mock.calls[0]![0];
    const second: StartOptions = ports.start.mock.calls[1]![0];
    expect(names(first)).toEqual(baseline());
    expect(first.source.env).toEqual([]);
    expect(second.source).toEqual({ ...first.source, env: ["SYNTHETIC_OPTIONAL"] });
    expect(names(second)).toEqual([...baseline(), "SYNTHETIC_OPTIONAL"].sort());
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_OPTIONAL");
    expect(forwarded[1]).toHaveProperty("SYNTHETIC_OPTIONAL", value);
    expect(forwarded[1]).not.toHaveProperty("SYNTHETIC_MISSING");
    expect(forwarded[1]).not.toHaveProperty("SYNTHETIC_UNRELATED");
    expect(project.secretValues).toEqual([value]);
    expect(new StudioSecretValues(project.secretValues).redact(JSON.stringify({ final: forwarded[1]!["SYNTHETIC_OPTIONAL"] }))).not.toContain(value);
    expect(project.entries[0]?.body).toBeDefined();
    expect(stopped[1]).not.toHaveBeenCalled();
  });

  it("treats an empty optional string as configured and restarts once", async () => {
    optionalRequirements = [["SYNTHETIC_OPTIONAL"]];
    vi.stubEnv("SYNTHETIC_OPTIONAL", "");
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(false, beforeImport);
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual(["SYNTHETIC_OPTIONAL"]);
    expect(forwarded[1]).toHaveProperty("SYNTHETIC_OPTIONAL", "");
    expect(beforeImport).toHaveBeenNthCalledWith(2, [""]);
    expect(project.secretValues).toEqual([""]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it("deduplicates overlapping required and optional names across entries and reordered descriptions", async () => {
    describedIds = ["agent", "other"];
    requirements = [["SYNTHETIC_REQUIRED", "SYNTHETIC_REQUIRED"], ["SYNTHETIC_REQUIRED"]];
    optionalRequirements = [["SYNTHETIC_REQUIRED", "SYNTHETIC_OPTIONAL", "SYNTHETIC_OPTIONAL"], ["SYNTHETIC_OPTIONAL", "SYNTHETIC_REQUIRED"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "required cranes");
    vi.stubEnv("SYNTHETIC_OPTIONAL", "optional cranes");
    const project = await load();
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual(["SYNTHETIC_OPTIONAL", "SYNTHETIC_REQUIRED"]);
    expect(project.secretValues).toEqual(["optional cranes", "required cranes"]);
    expect(project.entries.every((entry) => entry.body !== undefined)).toBe(true);
    expect(stopped[1]).not.toHaveBeenCalled();
  });

  it("keeps an empty required value missing even when it is also optional", async () => {
    requirements = [["SYNTHETIC_REQUIRED"]];
    optionalRequirements = [["SYNTHETIC_REQUIRED"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "");
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain("Missing required variables: SYNTHETIC_REQUIRED");
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it.each(["FI_TEST", "fi_test", "OMEGA_TEST", "omega_test", "PYTHONPATH", "pythonhome", "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "OPENSSL_CONF", "GCONV_PATH", "gconv_path", "bad-name", "1BAD"])("refuses unconfigured optional name %s before forwarding any credentials", async (name) => {
    requirements = [["SYNTHETIC_REQUIRED"]];
    optionalRequirements = [[name]];
    vi.stubEnv(name, undefined);
    vi.stubEnv("SYNTHETIC_REQUIRED", "required cranes");
    const beforeImport = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(false, beforeImport);
    expect(project.entries[0]?.loadError?.message).toContain(name);
    expect(project.entries[0]?.body).toBeUndefined();
    expect(project.secretValues).toEqual([]);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenCalledTimes(1);
    expect(beforeImport).toHaveBeenNthCalledWith(1, []);
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_REQUIRED");
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it.each(["added", "removed"])("refuses %s optional names after restart even when the selected union is unchanged", async (change) => {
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

  it.each(["FI_TEST", "OMEGA_TEST", "PYTHONPATH", "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "bad-name"])("validates optional name %s again after restart", async (name) => {
    requirements = [["SYNTHETIC_REQUIRED"]];
    optionalRequirements = [[], [name]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "required cranes");
    vi.stubEnv(name, "refused optional cranes");
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain(name);
    expect(project.entries[0]?.body).toBeUndefined();
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(forwarded[1]).not.toHaveProperty(name);
    expect(project.secretValues).toEqual(["required cranes"]);
    expect(stopped[1]).toHaveBeenCalledTimes(1);
  });

  it.each(["rejection", "revocation"])("does not restart after optional-value handshake %s", async (mode) => {
    optionalRequirements = [["SYNTHETIC_OPTIONAL"]];
    vi.stubEnv("SYNTHETIC_OPTIONAL", "optional cranes");
    const refusal = new Error(`test optional handshake ${mode}`);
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
    await expect(load(false, beforeImport)).rejects.toBe(refusal);
    expect(beforeImport).toHaveBeenCalledTimes(2);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });
});

describe("protected Python automatic requiredEnv activation", () => {
  it("starts once with only sanitized OS names when requiredEnv is empty", async () => {
    vi.stubEnv("SYNTHETIC_UNRELATED", "synthetic-unrelated-value");
    const project = await load();
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(names(ports.start.mock.calls[0]![0])).toEqual(baseline());
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_UNRELATED");
    expect(stopped[0]).not.toHaveBeenCalled();
    expect(project.entries[0]?.body).toBeDefined();
    expect(ports.importModule).not.toHaveBeenCalled();
  });

  it("restarts the same trusted child once with exactly the selected required names", async () => {
    requirements = [["SYNTHETIC_REQUIRED", "SYNTHETIC_REQUIRED"], ["SYNTHETIC_REQUIRED"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "synthetic-required-value");
    vi.stubEnv("SYNTHETIC_UNRELATED", "synthetic-unrelated-value");
    const project = await load();
    expect(ports.start).toHaveBeenCalledTimes(2);
    const first: StartOptions = ports.start.mock.calls[0]![0];
    const second: StartOptions = ports.start.mock.calls[1]![0];
    expect(first.source.env).toEqual([]);
    expect(names(first)).toEqual(baseline());
    expect(second.source).toEqual({ ...first.source, env: ["SYNTHETIC_REQUIRED"] });
    expect(names(second)).toEqual([...baseline(), "SYNTHETIC_REQUIRED"].sort());
    expect(forwarded[0]).not.toHaveProperty("SYNTHETIC_REQUIRED");
    expect(forwarded[1]).toHaveProperty("SYNTHETIC_REQUIRED", "synthetic-required-value");
    expect(forwarded[1]).not.toHaveProperty("SYNTHETIC_UNRELATED");
    expect(stopped[0]).toHaveBeenCalledTimes(1);
    expect(stopped[1]).not.toHaveBeenCalled();
    expect(order).toEqual(["start-0", "stop-0", "start-1"]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it("acknowledges selected-only masking before restart and retains non-credential-shaped echoes", async () => {
    const value = "violet paper cranes at noon";
    requirements = [["SYNTHETIC_REQUIRED"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", value);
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
    const pending = load(false, beforeImport);
    try {
      expect(await Promise.race([announced.then(() => "announced"), pending.then(() => "loaded")])).toBe("announced");
      expect(ports.start).toHaveBeenCalledTimes(1);
      expect(secrets.redact(echo)).not.toContain(value);
    } finally { acknowledge(); }
    const project = await pending;
    expect(beforeImport).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["start-0", "stop-0", "announce", "acknowledge", "start-1"]);
    expect(project.secretValues).toEqual([value]);
    expect(process.env["SYNTHETIC_REQUIRED"]).toBe(value);
    expect(secrets.values()).toEqual([value]);
    // Synthetic child echo through the existing utility, not SDK/HTTP end-to-end proof.
    const childEcho = JSON.stringify({ message: forwarded[1]!["SYNTHETIC_REQUIRED"], update: value, final: value });
    expect(new StudioSecretValues(project.secretValues).redact(childEcho)).toBe(secrets.redact(childEcho));
    expect(secrets.redact(childEcho)).not.toContain(value);
    expect(secrets.redact(childEcho)).toContain("message");
  });

  it.each(["rejection", "revocation"])("does not restart after selected-value handshake %s", async (mode) => {
    requirements = [["SYNTHETIC_REQUIRED"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "violet paper cranes at noon");
    const refusal = new Error(`test handshake ${mode}`);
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
    await expect(load(false, beforeImport)).rejects.toBe(refusal);
    expect(beforeImport).toHaveBeenCalledTimes(2);
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it("stops the probe and names missing required variables without exposing configured values", async () => {
    requirements = [["SYNTHETIC_MISSING", "SYNTHETIC_PRESENT"]];
    vi.stubEnv("SYNTHETIC_MISSING", undefined);
    vi.stubEnv("SYNTHETIC_PRESENT", "synthetic-present-value");
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain("SYNTHETIC_MISSING");
    expect(JSON.stringify(project)).not.toContain("synthetic-present-value");
    expect(project.entries[0]?.body).toBeUndefined();
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it.each(["FI_TEST", "OMEGA_TEST", "PYTHONPATH", "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "bad-name"])("refuses required variable %s and stops the probe before restart", async (name) => {
    requirements = [[name]];
    vi.stubEnv(name, "synthetic-refused-value");
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain(name);
    expect(JSON.stringify(project)).not.toContain("synthetic-refused-value");
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
    expect(project.entries[0]?.body).toBeUndefined();
  });

  it("refuses changed requirements after one restart and never starts a third child", async () => {
    requirements = [["SYNTHETIC_REQUIRED"], ["SYNTHETIC_SECOND"]];
    vi.stubEnv("SYNTHETIC_REQUIRED", "synthetic-first-value");
    vi.stubEnv("SYNTHETIC_SECOND", "synthetic-second-value");
    const project = await load();
    expect(project.entries[0]?.loadError?.message).toContain("SYNTHETIC_SECOND");
    // The private registry must retain the first value even after refusal; served output is masked.
    expect(project.secretValues).toEqual(["synthetic-first-value"]);
    expect(new StudioSecretValues(project.secretValues).redact(JSON.stringify(project))).not.toContain("synthetic-first-value");
    expect(JSON.stringify(project)).not.toContain("synthetic-second-value");
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
    expect(stopped[1]).toHaveBeenCalledTimes(1);
    expect(project.entries[0]?.body).toBeUndefined();
  });

  it("keeps an empty successful discovery catalog non-runnable", async () => {
    emptyCatalog = true;
    expect((await load()).entries).toEqual([]);
    expect(ports.start).toHaveBeenCalledTimes(1);
  });

  it("preserves duplicate-entry refusal after automatic discovery", async () => {
    // startBridge's protocol parser ordinarily rejects duplicate catalog IDs before this hook.
    // Cross-source collision still belongs to the existing protected loader guard.
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-python-clash-")));
    roots.push(root);
    writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
    const source = discoverStudioProject(root);
    expect(source.bridges).toHaveLength(1);
    const project = (await freshLoader()({} as never).load({} as never, {
      ...source, declarations: [{ type: "invalid", id: "agent", module: "./missing.ts", message: "invalid declaration" }]
    }, { beforeImport: async () => undefined })).project;
    expect(project.entries[1]?.loadError?.code).toBe("invalid_entry");
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it("stops a discovered child when the lifecycle rejects the startup await", async () => {
    const refusal = new Error("test lifecycle revoked");
    ports.after.mockImplementation(async (_ticket, _states, pending) => {
      const value = await pending;
      if (value && typeof value === "object" && "ok" in value) throw refusal;
      return value;
    });
    await expect(load()).rejects.toBe(refusal);
    expect(stopped[0]).toHaveBeenCalledTimes(1);
  });

  it("keeps explicit bridge command and env behavior unchanged", async () => {
    requirements = [["FI_TEST"]];
    vi.stubEnv("SYNTHETIC_EXPLICIT", "synthetic-explicit-value");
    const project = await load(true);
    expect(ports.start).toHaveBeenCalledTimes(1);
    const options: StartOptions = ports.start.mock.calls[0]![0];
    expect(options.source).toMatchObject({ argv: ["python3", "explicit.py"], env: ["SYNTHETIC_EXPLICIT"] });
    // An explicit launcher gets a copy of the host launch environment (it needs PATH), not the live process.env object.
    expect(options.environment).not.toBe(process.env);
    expect(options.environment).toHaveProperty("SYNTHETIC_EXPLICIT", "synthetic-explicit-value");
    expect(forwarded[0]).toHaveProperty("SYNTHETIC_EXPLICIT", "synthetic-explicit-value");
    expect(stopped[0]).not.toHaveBeenCalled();
    expect(project.entries[0]?.body).toBeDefined();
  });
});
