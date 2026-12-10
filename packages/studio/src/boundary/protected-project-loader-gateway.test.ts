// Process-port units only. Real SDK requests belong to the separate cloud served proof.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BridgeClient, BridgeThreadStore, bridgeEnvironment,
  type BridgeDescribedEntry, type BridgeStart, type startBridge
} from "@omega/studio-adapter-bridge";
import { discoverStudioProject } from "../project/manifest.js";
import { StudioSecretValues } from "../http/redaction.js";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";


const ports = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@omega/studio-adapter-bridge", async (original) => ({
  ...await original<typeof import("@omega/studio-adapter-bridge")>(), startBridge: ports.start
}));
vi.mock("./private-runtime-bridge.js", async (original) => ({
  ...await original<typeof import("./private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined, afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }), ticketRequest: () => "gateway-unit" }),
  protectedImportsFor: () => ({ callProject: (_ticket: unknown, action: () => unknown) => action(),
    importFile: () => { throw new Error("Python must not import into the worker"); } })
}));
type StartOptions = Parameters<typeof startBridge>[0];
let entry: BridgeDescribedEntry;
let forwarded: Record<string, string>[];
let stops: ReturnType<typeof vi.fn>[];
const roots: string[] = [];
beforeEach(() => {
  entry = { id: "agent", label: "agent", framework: null, state: "replay", streams: [], interrupts: false, requiredEnv: [] };
  forwarded = []; stops = [];
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  ports.start.mockReset().mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
    const connection = { port: 41234, token: "gateway-unit-control" };
    const stop = vi.fn(); stops.push(stop);
    forwarded.push(bridgeEnvironment(options.source, options.environment, connection, options.dataRoot));
    return { ok: true,
      process: { connection, stop, exited: Promise.resolve({ code: 0, signal: null }), exit: () => undefined, lastLine: () => "", hidden: () => [] },
      description: { protocol: "omega-bridge/1", agent: { language: "python", version: null }, entries: [entry] },
      values: [{ omegaBridgeEntry: true, entry, client: new BridgeClient(connection),
        threads: new BridgeThreadStore(options.dataRoot, entry.id), hidden: [], lastLine: () => "" }] };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** The loader's boot environment is computed from the environment as the test has set it, when the loader is made. */
function freshLoader(): (capability: never) => ReturnType<typeof createProtectedProjectLoaderForTest> {
  const env = { ...process.env };
  return (capability) => createProtectedProjectLoaderForTest(capability, env);
}
async function load(beforeImport: (values: readonly string[]) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "gateway-loader-"))); roots.push(root);
  writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
  const source = discoverStudioProject(root);
  expect(source.bridges).toHaveLength(1);
  return (await freshLoader()({} as never).load({} as never, source, { beforeImport })).project;
}

describe("native gateway activation", () => {
  it.each([
    { required: ["ANTHROPIC_API_KEY"], optional: ["ANTHROPIC_BASE_URL"], key: "ANTHROPIC_API_KEY", url: "ANTHROPIC_BASE_URL", other: "OPENAI_BASE_URL" },
    { required: [], optional: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"], key: "OPENAI_API_KEY", url: "OPENAI_BASE_URL", other: "UNDECLARED_BASE_URL" }
  ])("acknowledges masking before forwarding $url and its selected credential", async ({ required, optional, key, url, other }) => {
    entry = { ...entry, requiredEnv: required, optionalEnv: optional };
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"]) vi.stubEnv(name, undefined);
    vi.stubEnv(key, "gateway dummy credential"); vi.stubEnv(url, "http://127.0.0.1:18765");
    for (const name of [other, "FI_API_KEY", "OMEGA_SERVE_TOKEN", "PYTHONPATH"]) vi.stubEnv(name, "must stay outside");
    const mask = new StudioSecretValues();
    let acknowledge!: () => void;
    let announced!: () => void;
    const ack = new Promise<void>(resolve => { acknowledge = resolve; });
    const reached = new Promise<void>(resolve => { announced = resolve; });
    const pending = load(async values => {
      if (values.length === 0) return;
      expect(Object.isFrozen(values)).toBe(true);
      expect([...values].sort()).toEqual(["gateway dummy credential", "http://127.0.0.1:18765"].sort());
      expect(stops[0]).toHaveBeenCalledTimes(1);
      mask.add(values); announced(); await ack;
    });
    try {
      expect(await Promise.race([reached.then(() => "announced"), pending.then(() => "loaded")])).toBe("announced");
      expect(ports.start).toHaveBeenCalledTimes(1);
      expect(mask.redact("http://127.0.0.1:18765 gateway dummy credential")).not.toContain("127.0.0.1");
    } finally { acknowledge(); }
    const project = await pending;
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(ports.start.mock.calls[1]![0].source.env).toEqual([key, url].sort());
    for (const name of [key, url]) expect(forwarded[0]).not.toHaveProperty(name);
    expect(forwarded[1]).toMatchObject({ [key]: "gateway dummy credential", [url]: "http://127.0.0.1:18765" });
    for (const name of [other, "FI_API_KEY", "OMEGA_SERVE_TOKEN", "PYTHONPATH"]) expect(forwarded[1]).not.toHaveProperty(name);
    expect(Object.keys(forwarded[1]!).filter(name => name.startsWith("OMEGA_")).sort()).toEqual([
      "OMEGA_BRIDGE_DATA", "OMEGA_BRIDGE_PORT", "OMEGA_BRIDGE_PROTOCOL", "OMEGA_BRIDGE_SERDE_RESTRICTED", "OMEGA_BRIDGE_TOKEN"
    ]);
    expect(project.entries[0]?.body).toBeDefined();
  });

  it.each(["FI_API_KEY", "OMEGA_SERVE_TOKEN", "PYTHONPATH", "pythonhome"])("refuses optional %s before any selected value is forwarded", async name => {
    entry = { ...entry, requiredEnv: ["ANTHROPIC_API_KEY"], optionalEnv: ["ANTHROPIC_BASE_URL", name] };
    vi.stubEnv("ANTHROPIC_API_KEY", "dummy credential"); vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:18765");
    vi.stubEnv(name, "refused dummy value");
    const announce = vi.fn(async (_values: readonly string[]) => undefined);
    const project = await load(announce);
    expect(project.entries[0]?.loadError?.message).toContain(name);
    expect(project.entries[0]?.body).toBeUndefined();
    expect(ports.start).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledExactlyOnceWith([]);
    expect(forwarded[0]).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(forwarded[0]).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(stops[0]).toHaveBeenCalledTimes(1);
  });

  it("forwards operator-declared --secret and --env names from OMEGA_BRIDGE_DEPLOY_DECLARED_ENV to deployed LangGraph processes while scrubbing platform vars", async () => {
    entry = {
      ...entry,
      framework: "langgraph",
      requiredEnv: [],
      optionalEnv: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]
    };
    const openrouterVal = ["test", "openrouter", "value"].join("-");
    const plainSecretVal = ["test", "plain", "value"].join("-");
    vi.stubEnv("OPENROUTER_API_KEY", openrouterVal);
    vi.stubEnv("QA_PLAIN_SECRET", plainSecretVal);
    vi.stubEnv("FOO_SETTING", "bar");
    vi.stubEnv("UNDECLARED_HOST_VAR", "must-stay-out");
    vi.stubEnv("OMEGA_SERVE_TOKEN", "serve-token-value");
    vi.stubEnv("FI_API_KEY", "fi-value");
    vi.stubEnv("PYTHONPATH", "/evil/py");
    vi.stubEnv(
      "OMEGA_BRIDGE_DEPLOY_DECLARED_ENV",
      "OPENROUTER_API_KEY,QA_PLAIN_SECRET,FOO_SETTING,OMEGA_SERVE_TOKEN,FI_API_KEY,PYTHONPATH"
    );

    const announced: string[] = [];
    const project = await load(async (values) => {
      announced.push(...values);
    });

    expect(project.entries[0]?.loadError).toBeUndefined();
    expect(project.entries[0]?.body).toBeDefined();
    expect(ports.start).toHaveBeenCalledTimes(2);
    expect(forwarded[1]).toMatchObject({
      OPENROUTER_API_KEY: openrouterVal,
      QA_PLAIN_SECRET: plainSecretVal,
      FOO_SETTING: "bar"
    });
    for (const forbidden of ["UNDECLARED_HOST_VAR", "OMEGA_SERVE_TOKEN", "FI_API_KEY", "PYTHONPATH", "OMEGA_BRIDGE_DEPLOY_DECLARED_ENV"]) {
      expect(forwarded[1], forbidden).not.toHaveProperty(forbidden);
    }
    expect(announced).toContain(openrouterVal);
    expect(announced).toContain(plainSecretVal);
    expect(announced).toContain("bar");
  });
});
