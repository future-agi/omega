// A project that reads a provider's key while it loads: it is started again with that key when the person has it, and says what is missing
// when not. Process-port units: a stand-in for the agent process says which names it needs to load; nothing is started.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BridgeClient,
  BridgeThreadStore,
  bridgeEnvironment,
  type BridgeDescribedEntry,
  type BridgeStart,
  type startBridge,
} from "@omega/studio-adapter-bridge";
import { discoverStudioProject } from "../project/manifest.js";
import { createProtectedProjectLoaderForTest } from "./protected-project-loader.js";
import { PROVIDER_KEY_SETTINGS } from "./provider-settings.js";

const ports = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@omega/studio-adapter-bridge", async (original) => ({
  ...(await original<typeof import("@omega/studio-adapter-bridge")>()),
  startBridge: ports.start,
}));
vi.mock("./private-runtime-bridge.js", async (original) => ({
  ...(await original<typeof import("./private-runtime-bridge.js")>()),
  lifecycleFor: () => ({
    assertLive: () => undefined,
    afterAwait: (_ticket: unknown, _states: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: 1 }),
    ticketRequest: () => "loading-keys",
  }),
  protectedImportsFor: () => ({
    callProject: (_ticket: unknown, action: () => unknown) => action(),
    importFile: () => {
      throw new Error("no import");
    },
  }),
}));

const GATEWAY = "https://gateway.example/v1";
const LIST = "OMEGA_BRIDGE_ENV_PASSTHROUGH";
const DEPLOYED = "OMEGA_BRIDGE_DEPLOY_DECLARED_ENV";
type StartOptions = Parameters<typeof startBridge>[0];
/** The names the project reads while it loads, in the order it reads them. */
let reads: string[];
let ready: Partial<BridgeDescribedEntry>;
/** The other files of the project. `quiet`: the error of one that lacks something names no variable. `breaks`: it fails when it has this name. */
interface OtherFile {
  readonly id: string;
  readonly reads?: string;
  readonly quiet?: boolean;
  readonly breaks?: string;
  readonly ready?: Partial<BridgeDescribedEntry>;
}
let others: OtherFile[];
let given: Record<string, string>[];
let events: string[];
const roots: string[] = [];

beforeEach(() => {
  reads = [];
  ready = { optionalEnv: ["OPENAI_API_KEY", "OPENAI_BASE_URL"] };
  others = [];
  given = [];
  events = [];
  for (const { keys, address, beside } of PROVIDER_KEY_SETTINGS)
    for (const name of [...keys, ...address, ...(beside ?? [])]) vi.stubEnv(name, undefined);
  for (const name of [LIST, DEPLOYED, "OMEGA_LAYOUT_H_CHILD_IDENTITY", "SEARCH_API_KEY"])
    vi.stubEnv(name, undefined);
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  ports.start
    .mockReset()
    .mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
      const connection = { port: 41234, token: "synthetic-control" };
      const environment = bridgeEnvironment(
        options.source,
        options.environment,
        connection,
        options.dataRoot,
      );
      given.push(environment);
      events.push("start");
      const missing = reads.find((name) => !environment[name]);
      const plain = {
        framework: null,
        state: "replay" as const,
        streams: [],
        interrupts: false,
        requiredEnv: [],
      };
      const entry: BridgeDescribedEntry =
        missing === undefined
          ? { id: "agent", label: "agent", ...plain, ...ready }
          : {
              id: "discovery-error",
              label: "Adapter discovery failed",
              ...plain,
              requiredEnv: [missing],
              loadError: {
                code: "discovery_failed",
                message: `CredentialError: set ${missing} (agent.py:7)`,
                hint: `agent.py line 7 needs ${missing}.`,
              },
            };
      const beside = others.map(
        ({ id, reads: name, quiet, breaks, ready: names }): BridgeDescribedEntry => {
          const lacks = name !== undefined && !environment[name],
            broken = breaks !== undefined && Boolean(environment[breaks]);
          if (!lacks && !broken)
            return { id: `${id}.agent`, label: `${id}.agent`, ...plain, ...names };
          const asks = lacks && quiet !== true;
          return {
            id,
            label: id,
            ...plain,
            requiredEnv: asks ? [name] : [],
            loadError: {
              code: "module_failed",
              message: `CredentialError: no (${id}.py:3)`,
              hint: asks
                ? `${id}.py line 3 needs ${name}.`
                : `Correct line 3 of ${id}.py and save the file.`,
            },
          };
        },
      );
      const entries = [entry, ...beside];
      return {
        ok: true,
        process: {
          connection,
          stop: () => void events.push("stop"),
          exited: Promise.resolve({ code: 0, signal: null }),
          exit: () => undefined,
          lastLine: () => "",
          hidden: () => [],
        },
        description: {
          protocol: "omega-bridge/1",
          agent: { language: "python", version: null },
          entries,
        },
        values: entries.map((each) => ({
          omegaBridgeEntry: true as const,
          entry: each,
          client: new BridgeClient(connection),
          threads: new BridgeThreadStore(options.dataRoot, each.id),
          hidden: [],
          lastLine: () => "",
        })),
      };
    });
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function loadAll(files: Record<string, string> = {}, served = false) {
  const boot = { ...process.env };
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "loading-keys-")));
  roots.push(root);
  for (const [name, text] of Object.entries({ "agent.py": "import synthetic_sdk\n", ...files }))
    writeFileSync(path.join(root, name), text);
  const loader = createProtectedProjectLoaderForTest({} as never, boot);
  const { project } = await loader.load({} as never, discoverStudioProject(root), {
    ...(served ? { served } : {}),
    beforeImport: async (values) => void events.push(`masked ${values.length}`),
  });
  return project.entries;
}
async function load(files: Record<string, string> = {}, served = false) {
  const entries = await loadAll(files, served);
  expect(entries).toHaveLength(1);
  return entries[0]!;
}
const own = (environment: Record<string, string> | undefined): string[] =>
  Object.keys(environment ?? {})
    .filter(
      (name) =>
        /_(?:API_KEY|BASE_URL|TOKEN)$|DISABLE_TRACING/u.test(name) && !name.startsWith("OMEGA_"),
    )
    .sort();

describe("a project that reads a key while it loads", () => {
  it("is started again with that key and what is set beside it, masked first, and with no other key", async () => {
    reads = ["OPENAI_API_KEY"];
    vi.stubEnv("OPENAI_API_KEY", "synthetic key 0001");
    vi.stubEnv("OPENAI_BASE_URL", GATEWAY);
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic key 0002");
    const entry = await load();
    expect(entry).toMatchObject({ id: "agent" });
    expect(entry.loadError).toBeUndefined();
    expect(given.map(own)).toEqual([[], ["OPENAI_API_KEY", "OPENAI_BASE_URL"]]);
    // One value: the key. The address holds no password, so it is no secret.
    expect(events).toEqual(["masked 0", "start", "stop", "masked 1", "start"]);
  });

  it("gets one key after the other, and at the end what its agents name", async () => {
    reads = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
    ready = { optionalEnv: ["OPENAI_API_KEY", "LANGSMITH_API_KEY"] };
    for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "LANGSMITH_API_KEY"])
      vi.stubEnv(name, `synthetic ${name}`);
    expect((await load()).loadError).toBeUndefined();
    expect(given.map(own)).toEqual([
      [],
      ["OPENAI_API_KEY"],
      ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
      ["ANTHROPIC_API_KEY", "LANGSMITH_API_KEY", "OPENAI_API_KEY"],
    ]);
  });

  it("gets a name of its own that omega deploy was given for it", async () => {
    reads = ["SEARCH_API_KEY"];
    vi.stubEnv("SEARCH_API_KEY", "synthetic search key");
    vi.stubEnv(DEPLOYED, "SEARCH_API_KEY");
    expect((await load()).loadError).toBeUndefined();
    expect(given.at(-1)).toMatchObject({ SEARCH_API_KEY: "synthetic search key" });
  });
});

it("a project that loads at the first start is started as before", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "synthetic key 0002");
  expect((await load()).loadError).toBeUndefined();
  expect(given.map(own)).toEqual([[]]);
  expect(events).toEqual(["masked 0", "start"]);
});

describe("a key that is not there", () => {
  const hint = async (files?: Record<string, string>): Promise<string | null | undefined> => {
    const { loadError, id } = await load(files);
    expect(id).toBe("discovery-error");
    expect(loadError?.message).toBe(`CredentialError: set ${reads[0]} (agent.py:7)`);
    expect(given.map(own)).toEqual([[]]);
    return loadError?.hint;
  };

  it("is named with the step that gives it", async () => {
    reads = ["OPENAI_API_KEY"];
    expect(await hint()).toBe(
      "agent.py line 7 needs OPENAI_API_KEY: set it in the shell where you start omega, and start omega again.",
    );
  });

  it("is asked for by omega deploy in a deployment", async () => {
    reads = ["OPENAI_API_KEY"];
    vi.stubEnv("OMEGA_DEPLOY_NAME", "demo");
    expect(await hint()).toBe(
      "agent.py line 7 needs OPENAI_API_KEY: give it to the deployment with omega deploy --secret OPENAI_API_KEY.",
    );
  });

  it("is not taken from the server when its operator does not list it", async () => {
    reads = ["OPENAI_API_KEY"];
    vi.stubEnv("OPENAI_API_KEY", "synthetic server key");
    vi.stubEnv(LIST, "OTHER");
    expect(await hint()).toBe(
      "agent.py line 7 needs OPENAI_API_KEY: this server does not give it to the project; its operator can list it in OMEGA_BRIDGE_ENV_PASSTHROUGH.",
    );
  });

  it("that is no model provider's is named with the way that brings it to the project", async () => {
    reads = ["SEARCH_API_KEY"];
    expect(await hint()).toBe(
      "agent.py line 7 needs SEARCH_API_KEY: load it in the project, for example from a .env file.",
    );
    given = [];
    expect(
      await hint({ "langgraph.json": JSON.stringify({ graphs: { agent: "./agent.py:graph" } }) }),
    ).toBe(
      'agent.py line 7 needs SEARCH_API_KEY: set it in the shell where you start omega, add "SEARCH_API_KEY": "" to "env" in langgraph.json, or the line SEARCH_API_KEY= to the file that "env" names, and start omega again.',
    );
  });

  it("is said to be held back when it is set but is no model provider's", async () => {
    reads = ["SEARCH_API_KEY"];
    vi.stubEnv("SEARCH_API_KEY", "synthetic search key");
    expect(await hint()).toBe(
      "agent.py line 7 needs SEARCH_API_KEY: it is set in your shell, but only model providers' keys reach a project by themselves; load it in the project, for example from a .env file.",
    );
    given = [];
    expect(
      await hint({ "langgraph.json": JSON.stringify({ graphs: { agent: "./agent.py:graph" } }) }),
    ).toBe(
      'agent.py line 7 needs SEARCH_API_KEY: it is set in your shell, but only model providers\' keys reach a project by themselves; add "SEARCH_API_KEY": "" to "env" in langgraph.json, or the line SEARCH_API_KEY= to the file that "env" names, and save.',
    );
  });
});

it("a listed key without the server's address goes to the project as the list says, and the server's log names the host once", async () => {
  const printed = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  reads = ["OPENAI_API_KEY"];
  vi.stubEnv("OPENAI_API_KEY", "synthetic server key");
  vi.stubEnv("OPENAI_BASE_URL", GATEWAY);
  vi.stubEnv(LIST, "OPENAI_API_KEY");
  const { loadError } = await load({}, true);
  const lines = printed.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.startsWith("omega serve:"));
  printed.mockRestore();
  expect(loadError).toBeUndefined();
  expect(given.map(own)).toEqual([[], ["OPENAI_API_KEY"]]);
  expect(lines).toEqual([
    expect.stringContaining(
      "OPENAI_API_KEY and the prompts go to api.openai.com: OMEGA_BRIDGE_ENV_PASSTHROUGH names the key but not OPENAI_BASE_URL",
    ),
  ]);
});

describe("a project with several files, each of which loads by itself", () => {
  const state = (entries: Awaited<ReturnType<typeof loadAll>>) =>
    Object.fromEntries(
      entries.map(({ id, loadError }) => [
        id,
        loadError === undefined ? "ready" : `${loadError.message} ${loadError.hint}`,
      ]),
    );

  it("a key that one file asks for is given to the project, and the agents of the others stay", async () => {
    others = [
      { id: "second", reads: "ANTHROPIC_API_KEY", ready: { optionalEnv: ["LANGSMITH_API_KEY"] } },
    ];
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic key 0002");
    vi.stubEnv("LANGSMITH_API_KEY", "synthetic key 0003");
    expect(state(await loadAll())).toEqual({ agent: "ready", "second.agent": "ready" });
    expect(given.map(own)).toEqual([
      [],
      ["ANTHROPIC_API_KEY"],
      ["ANTHROPIC_API_KEY", "LANGSMITH_API_KEY"],
    ]);
  });

  it("a key that nobody has is asked for by that file alone: it is not required of the others", async () => {
    others = [{ id: "second", reads: "ANTHROPIC_API_KEY" }];
    const step =
      "second.py line 3 needs ANTHROPIC_API_KEY: set it in the shell where you start omega, and start omega again.";
    expect(state(await loadAll())).toEqual({
      agent: "ready",
      second: `CredentialError: no (second.py:3) ${step}`,
    });
    expect(given).toHaveLength(1);
    // Also on a server whose operator does not list the key.
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic server key");
    vi.stubEnv(LIST, "OTHER");
    expect(state(await loadAll({}, true))).toMatchObject({
      agent: "ready",
      second: expect.stringContaining("its operator can list it in OMEGA_BRIDGE_ENV_PASSTHROUGH."),
    });
  });

  it("a file that loads only in the second start brings its own names, and nothing counts as changed", async () => {
    // Its error names no variable. It loads because the agent of the other file asks for the key.
    others = [
      {
        id: "second",
        reads: "OPENAI_API_KEY",
        quiet: true,
        ready: {
          optionalEnv: ["OPENAI_API_KEY", "LANGSMITH_API_KEY"],
          requiredEnv: ["ANTHROPIC_API_KEY"],
        },
      },
    ];
    for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "LANGSMITH_API_KEY"])
      vi.stubEnv(name, `synthetic ${name}`);
    expect(state(await loadAll())).toEqual({ agent: "ready", "second.agent": "ready" });
    expect(given.map(own)).toEqual([
      [],
      ["OPENAI_API_KEY"],
      ["ANTHROPIC_API_KEY", "LANGSMITH_API_KEY", "OPENAI_API_KEY"],
    ]);
  });

  it("a file that loads without a key and not with it says so itself", async () => {
    others = [
      { id: "second", breaks: "OPENAI_API_KEY", ready: { optionalEnv: ["LANGSMITH_API_KEY"] } },
    ];
    vi.stubEnv("OPENAI_API_KEY", "synthetic key 0001");
    expect(state(await loadAll())).toEqual({
      agent: "ready",
      second: "CredentialError: no (second.py:3) Correct line 3 of second.py and save the file.",
    });
    expect(given).toHaveLength(2);
  });

  it("a file that asks for a name that no agent process is given says so itself, also when the deployment has it", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "demo");
    for (const name of ["FI_API_KEY", "OMEGA_DEMO_KEY", "NODE_AUTH_TOKEN"]) {
      given = [];
      others = [{ id: "second", reads: name }];
      vi.stubEnv(name, "synthetic value 0001");
      vi.stubEnv(DEPLOYED, name);
      const { agent, second } = state(await loadAll());
      expect(agent).toBe("ready");
      expect(second).toBe(
        `CredentialError: no (second.py:3) second.py line 3 needs ${name}: Omega never gives an agent process a variable of this name, as with every OMEGA_* and FI_* one; read it under another name.`,
      );
      expect(given.every((environment) => !(name in environment))).toBe(true);
    }
  });

  it("an agent whose required name nobody gives says so itself; when it is the only one, the project does", async () => {
    others = [{ id: "second", ready: { requiredEnv: ["ANTHROPIC_API_KEY"] } }];
    const step =
      "ANTHROPIC_API_KEY: set it in the shell where you start omega, and start omega again.";
    expect(state(await loadAll())).toEqual({
      agent: "ready",
      "second.agent": `Missing required variables: ANTHROPIC_API_KEY second.agent needs ${step}`,
    });
    ready = { requiredEnv: ["ANTHROPIC_API_KEY"] };
    others = [];
    const [only] = await loadAll();
    expect(only?.loadError).toEqual({
      code: "env_unreadable",
      message: "Missing required variables: ANTHROPIC_API_KEY",
      hint: `This project needs ${step}`,
    });
  });

  it("an agent that changes its names between two starts is still refused", async () => {
    ready = { optionalEnv: ["OPENAI_API_KEY"] };
    others = [{ id: "second", breaks: "OPENAI_API_KEY" }];
    vi.stubEnv("OPENAI_API_KEY", "synthetic key 0001");
    const start = ports.start.getMockImplementation()!;
    ports.start.mockImplementation(async (options: StartOptions) => {
      if (given.length === 1) ready = { optionalEnv: ["OPENAI_API_KEY", "GROQ_API_KEY"] };
      return start(options);
    });
    const [only] = await loadAll();
    expect(only?.loadError?.message).toBe(
      "optionalEnv changed after restart: GROQ_API_KEY, OPENAI_API_KEY",
    );
  });
});

it("a project that never has enough is not started for ever", async () => {
  reads = PROVIDER_KEY_SETTINGS.map(({ keys }) => keys[0]!);
  for (const name of reads) vi.stubEnv(name, `synthetic ${name}`);
  const { loadError } = await load();
  expect(loadError?.hint).toContain(`needs ${reads[6]}`);
  expect(given).toHaveLength(7);
});
