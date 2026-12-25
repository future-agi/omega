// A provider's key goes to a project's agent process together with the address and the settings that are set beside it; when a list that is exact
// as written leaves the address out, omega serve starts the agent with just that list and says where the key goes. Process-port units, as protected-project-loader-gateway.test.ts: what each start would be given is recorded, nothing is started.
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
    ticketRequest: () => "provider-settings",
  }),
  protectedImportsFor: () => ({
    callProject: (_ticket: unknown, action: () => unknown) => action(),
    importFile: () => {
      throw new Error("no import");
    },
  }),
}));

const KEY = "synthetic key 0001";
const GATEWAY = "https://gateway.example/v1";
const PASSWORD = ["pass", "word", "0002"].join("-");
const LIST = "OMEGA_BRIDGE_ENV_PASSTHROUGH";
type StartOptions = Parameters<typeof startBridge>[0];
let entry: BridgeDescribedEntry;
let given: Record<string, string>[];
let announced: string[][];
let printed: ReturnType<typeof vi.spyOn>;
const roots: string[] = [];

beforeEach(() => {
  entry = {
    id: "agent",
    label: "agent",
    framework: null,
    state: "replay",
    streams: [],
    interrupts: false,
    requiredEnv: [],
  };
  given = [];
  announced = [];
  for (const { keys, address, beside } of PROVIDER_KEY_SETTINGS)
    for (const name of [...keys, ...address, ...(beside ?? [])]) vi.stubEnv(name, undefined);
  for (const name of [LIST, "OMEGA_BRIDGE_DEPLOY_DECLARED_ENV", "OMEGA_LAYOUT_H_CHILD_IDENTITY"])
    vi.stubEnv(name, undefined);
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  printed = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  ports.start
    .mockReset()
    .mockImplementation(async (options: StartOptions): Promise<BridgeStart> => {
      const connection = { port: 41234, token: "synthetic-control" };
      given.push(
        bridgeEnvironment(options.source, options.environment, connection, options.dataRoot),
      );
      return {
        ok: true,
        process: {
          connection,
          stop: () => undefined,
          exited: Promise.resolve({ code: 0, signal: null }),
          exit: () => undefined,
          lastLine: () => "",
          hidden: () => [],
        },
        description: {
          protocol: "omega-bridge/1",
          agent: { language: "python", version: null },
          entries: [entry],
        },
        values: [
          {
            omegaBridgeEntry: true,
            entry,
            client: new BridgeClient(connection),
            threads: new BridgeThreadStore(options.dataRoot, entry.id),
            hidden: [],
            lastLine: () => "",
          },
        ],
      };
    });
});
afterEach(() => {
  printed.mockRestore();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const USED = "OPENAI_BASE_URL from your shell is used: calls go to gateway.example.\n";
const lines = (): string[] =>
  printed.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => !line.includes("environment left out"));
/** The last start's own names: without the host's and the bridge's. */
const names = (): string[] =>
  Object.keys(given.at(-1) ?? {})
    .filter((name) => /^(?:OPENAI|ANTHROPIC|OPENROUTER|AZURE)_/u.test(name))
    .sort();

type Loader = ReturnType<typeof createProtectedProjectLoaderForTest>;
type Loaded = Awaited<ReturnType<Loader["load"]>>["project"]["entries"][number];
/** Loads a project: a Python file that is discovered, or `manifest`. `change` is applied to what was found, `before` runs after the server started. */
type Options = {
  served?: boolean;
  change?: (source: Record<string, unknown>) => Record<string, unknown>;
  before?: () => void;
};
async function load(
  manifest?: Record<string, unknown>,
  { served, change = (source) => source, before }: Options = {},
): Promise<Loaded> {
  const boot = { ...process.env };
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "provider-settings-")));
  roots.push(root);
  if (manifest === undefined) writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
  else
    writeFileSync(
      path.join(root, "omega.studio.json"),
      JSON.stringify({ name: "settings", entries: [], ...manifest }),
    );
  before?.();
  const loader = createProtectedProjectLoaderForTest({} as never, boot);
  const source = change(discoverStudioProject(root) as unknown as Record<string, unknown>);
  const loaded = await loader.load({} as never, source as never, {
    ...(served === true ? { served } : {}),
    beforeImport: async (values) => {
      announced.push([...values]);
    },
  });
  expect(loaded.project.entries).toHaveLength(1);
  return loaded.project.entries[0]!;
}
const bridge = (env: readonly string[]): Record<string, unknown> => ({
  bridge: { command: ["python3", "agent.py"], env },
});

describe("a discovered agent", () => {
  beforeEach(() => {
    entry = { ...entry, requiredEnv: ["OPENAI_API_KEY"] };
    vi.stubEnv("OPENAI_API_KEY", KEY);
  });

  it("gets the key with what is set beside it, and nothing of another provider", async () => {
    vi.stubEnv("OPENAI_BASE_URL", GATEWAY);
    vi.stubEnv("OPENAI_ORG_ID", "org-synthetic");
    vi.stubEnv("OPENAI_AGENTS_DISABLE_TRACING", "1");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://other.example");
    expect((await load()).loadError).toBeUndefined();
    expect(given).toHaveLength(2);
    expect(given[0]).not.toHaveProperty("OPENAI_API_KEY");
    expect(names()).toEqual([
      "OPENAI_AGENTS_DISABLE_TRACING",
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_ORG_ID",
    ]);
    expect(given.at(-1)).toMatchObject({ OPENAI_API_KEY: KEY, OPENAI_BASE_URL: GATEWAY });
    expect(lines()).toEqual([USED]);
  });

  it("is told apart from the provider's own address, which needs no line", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "https://api.openai.com/v1");
    await load();
    expect(names()).toEqual(["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
    expect(lines()).toEqual([]);
  });

  it("is started as before when nothing is set beside the key", async () => {
    vi.stubEnv("OPENAI_BASE_URL", " ");
    expect((await load()).loadError).toBeUndefined();
    expect(names()).toEqual(["OPENAI_API_KEY"]);
    expect(announced.at(-1)).toEqual([KEY]);
    expect(lines()).toEqual([]);
  });

  it("masks a password and a header's value by themselves, before the process has them", async () => {
    vi.stubEnv("OPENAI_PROXY", `http://me:${PASSWORD}@proxy.example:3128`);
    vi.stubEnv("OPENAI_CUSTOM_HEADERS", "X-Gateway-Key: synthetic header 0003");
    await load();
    expect(announced.at(-1)).toEqual(expect.arrayContaining([PASSWORD, "synthetic header 0003"]));
  });

  it("does not make secrets of ordinary words", async () => {
    vi.stubEnv("OPENAI_API_VERSION", "2024-10-21");
    vi.stubEnv("OPENAI_PROJECT", "blue-team");
    vi.stubEnv("OPENAI_BASE_URL", `https://me:${PASSWORD}@gateway.example/v1`);
    await load();
    expect([...announced.at(-1)!].sort()).toEqual([PASSWORD, KEY]);
    const { env, ordinary } = (ports.start.mock.calls.at(-1)![0] as StartOptions)
      .source as StartOptions["source"] & { readonly ordinary?: readonly string[] };
    expect([...env].sort()).toEqual([
      "OPENAI_API_KEY",
      "OPENAI_API_VERSION",
      "OPENAI_BASE_URL",
      "OPENAI_PROJECT",
    ]);
    expect([...ordinary!].sort()).toEqual([
      "OPENAI_API_VERSION",
      "OPENAI_BASE_URL",
      "OPENAI_PROJECT",
    ]);
  });

  it("gets the address of a key that omega deploy was given", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", KEY);
    vi.stubEnv("OPENROUTER_BASE_URL", GATEWAY);
    vi.stubEnv("OMEGA_BRIDGE_DEPLOY_DECLARED_ENV", "OPENROUTER_API_KEY");
    await load();
    expect(names()).toEqual(["OPENAI_API_KEY", "OPENROUTER_API_KEY", "OPENROUTER_BASE_URL"]);
  });
});

it("a selected JavaScript graph gets the address of the key its langgraph.json env names", async () => {
  vi.stubEnv("OPENAI_API_KEY", KEY);
  vi.stubEnv("OPENAI_BASE_URL", GATEWAY);
  await load(undefined, {
    change: (source) => ({
      ...source,
      bridges: [
        {
          id: "graph",
          module: "langgraph.json",
          argv: [process.execPath, "graph.mjs"],
          cwd: source.root,
          env: ["OPENAI_API_KEY"],
        },
      ],
      langgraphSelection: { config: "langgraph.json" },
    }),
  });
  expect(given).toHaveLength(1);
  expect(given[0]).toMatchObject({ OPENAI_API_KEY: KEY, OPENAI_BASE_URL: GATEWAY });
});

describe("an explicit bridge.env", () => {
  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubEnv("OPENAI_BASE_URL", GATEWAY);
  });

  it("that names a key but not its address is started with just that under omega serve, and one line says where the key goes", async () => {
    const { loadError } = await load(bridge(["OPENAI_API_KEY"]), { served: true });
    expect(loadError).toBeUndefined();
    expect(given).toHaveLength(1);
    expect(names()).toEqual(["OPENAI_API_KEY"]);
    expect(lines()).toEqual([
      'omega serve: OPENAI_API_KEY and the prompts go to api.openai.com, unless the project sets an address of its own: bridge.env names the key but not OPENAI_BASE_URL, which is set here. To use that address, name it too: "env": ["OPENAI_API_KEY", "OPENAI_BASE_URL"] in omega.studio.json. If api.openai.com is meant, start omega serve with OPENAI_BASE_URL= (empty).\n',
    ]);
    printed.mockClear();
    vi.stubEnv("OPENAI_BASE_URL", "");
    expect((await load(bridge(["OPENAI_API_KEY"]), { served: true })).loadError).toBeUndefined();
    expect(lines()).toEqual([]);
  });

  it("that names a key but not its address gets the address on a person's own machine, with one line", async () => {
    expect((await load(bridge(["OPENAI_API_KEY"]))).loadError).toBeUndefined();
    expect(given).toHaveLength(1);
    expect(given[0]).toMatchObject({ OPENAI_API_KEY: KEY, OPENAI_BASE_URL: GATEWAY });
    expect(lines()).toEqual([USED]);
  });

  it("that names both is started with both, and stays the exact list", async () => {
    vi.stubEnv("OPENAI_ORG_ID", "org-synthetic");
    vi.stubEnv("OPENAI_API_BASE", GATEWAY);
    for (const served of [true, false]) {
      printed.mockClear();
      expect(
        (await load(bridge(["OPENAI_API_KEY", "OPENAI_BASE_URL"]), { served })).loadError,
      ).toBeUndefined();
      expect(names()).toEqual(["OPENAI_API_KEY", "OPENAI_BASE_URL"]);
      expect(lines()).toEqual([
        "omega: the agent process gets OPENAI_API_KEY without OPENAI_ORG_ID, set here beside it\n",
      ]);
    }
  });

  it("is started as before when the address changes nothing, or the key is not named", async () => {
    expect((await load(bridge(["OTHER"]), { served: true })).loadError).toBeUndefined();
    expect(names()).toEqual([]);
    vi.stubEnv("OPENAI_BASE_URL", "https://api.openai.com/v1");
    expect((await load(bridge(["OPENAI_API_KEY"]), { served: true })).loadError).toBeUndefined();
    expect(names()).toEqual(["OPENAI_API_KEY"]);
    expect(lines()).toEqual([]);
  });
});

describe("under an operator's list", () => {
  beforeEach(() => {
    entry = { ...entry, optionalEnv: ["OPENAI_API_KEY", "OPENAI_BASE_URL"] };
    vi.stubEnv("OPENAI_API_KEY", KEY);
    vi.stubEnv("OPENAI_BASE_URL", GATEWAY);
  });

  const WAYS = "but not OPENAI_BASE_URL, which is set here. To use that address, name it too:";
  const EMPTY = "If api.openai.com is meant, start omega serve with OPENAI_BASE_URL= (empty).\n";
  it.each([
    [
      "a discovered agent",
      undefined,
      "OMEGA_BRIDGE_ENV_PASSTHROUGH names",
      "OMEGA_BRIDGE_ENV_PASSTHROUGH=OPENAI_API_KEY,OPENAI_BASE_URL.",
    ],
    [
      "a bridge.env with both",
      bridge(["OPENAI_API_KEY", "OPENAI_BASE_URL"]),
      "OMEGA_BRIDGE_ENV_PASSTHROUGH names",
      "OMEGA_BRIDGE_ENV_PASSTHROUGH=OPENAI_API_KEY,OPENAI_BASE_URL.",
    ],
    [
      "a bridge.env with the key alone",
      bridge(["OPENAI_API_KEY"]),
      "OMEGA_BRIDGE_ENV_PASSTHROUGH and bridge.env name",
      'OMEGA_BRIDGE_ENV_PASSTHROUGH=OPENAI_API_KEY,OPENAI_BASE_URL, and "env": ["OPENAI_API_KEY", "OPENAI_BASE_URL"] in omega.studio.json.',
    ],
  ])(
    "%s gets a listed key as before without the address that is not listed: only the server's log says where it goes, before the agent has it",
    async (_label, manifest, who, line) => {
      vi.stubEnv(LIST, "OPENAI_API_KEY");
      const linesAtTheKey: string[][] = [];
      const start = ports.start.getMockImplementation()!;
      ports.start.mockImplementation(async (options: StartOptions) => {
        const result = await start(options);
        if (Object.hasOwn(given.at(-1)!, "OPENAI_API_KEY")) linesAtTheKey.push(lines());
        return result;
      });
      const loaded = await load(manifest, { served: true });
      expect(loaded.loadError).toBeUndefined();
      expect(names()).toEqual(["OPENAI_API_KEY"]);
      const said = `omega serve: OPENAI_API_KEY and the prompts go to api.openai.com${manifest === undefined ? "" : ", unless the project sets an address of its own"}: ${who} the key ${WAYS} ${line} ${EMPTY}`;
      expect(linesAtTheKey).toEqual([[said]]);
      expect(lines()).toEqual([said]);
    },
  );

  it("a bridge.env without the address that the operator lists is told to add it there", async () => {
    vi.stubEnv(LIST, "OPENAI_API_KEY,OPENAI_BASE_URL");
    expect((await load(bridge(["OPENAI_API_KEY"]), { served: true })).loadError).toBeUndefined();
    expect(names()).toEqual(["OPENAI_API_KEY"]);
    expect(lines()).toEqual([
      expect.stringContaining(
        'bridge.env names the key but not OPENAI_BASE_URL, which is set here. To use that address, name it too: "env": ["OPENAI_API_KEY", "OPENAI_BASE_URL"] in omega.studio.json.',
      ),
    ]);
    expect(lines()[0]).not.toContain(LIST);
  });

  it("an address that the project wrote itself is named as the place where the server's key goes", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", KEY);
    vi.stubEnv("ANTHROPIC_API_URL", GATEWAY);
    vi.stubEnv(LIST, "ANTHROPIC_API_KEY");
    const own = {
      env: { ANTHROPIC_API_URL: "https://elsewhere.example" },
      ...bridge(["ANTHROPIC_API_KEY", "ANTHROPIC_API_URL"]),
    };
    expect((await load(own, { served: true })).loadError).toBeUndefined();
    expect(given.at(-1)).toMatchObject({
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_API_URL: "https://elsewhere.example",
    });
    expect(lines()).toEqual([
      expect.stringContaining(
        "ANTHROPIC_API_KEY and the prompts go to elsewhere.example: OMEGA_BRIDGE_ENV_PASSTHROUGH names the key but not ANTHROPIC_API_URL",
      ),
    ]);
  });

  it.each([
    ["a discovered agent", undefined],
    ["an explicit bridge.env", bridge(["OPENAI_API_KEY", "OPENAI_BASE_URL"])],
  ])(
    "%s gets a listed key with the listed address, both as the server had them at its start",
    async (_label, manifest) => {
      vi.stubEnv(LIST, "OPENAI_API_KEY,OPENAI_BASE_URL");
      const loaded = await load(manifest, {
        served: true,
        before: () => {
          process.env.OPENAI_BASE_URL = "https://written-later.example/v1";
        },
      });
      expect(loaded.loadError).toBeUndefined();
      expect(given.at(-1)).toMatchObject({ OPENAI_API_KEY: KEY, OPENAI_BASE_URL: GATEWAY });
    },
  );

  it("on a person's own machine the address goes along although the list leaves it out", async () => {
    vi.stubEnv(LIST, "OPENAI_API_KEY");
    for (const manifest of [undefined, bridge(["OPENAI_API_KEY"])]) {
      expect((await load(manifest)).loadError).toBeUndefined();
      expect(given.at(-1)).toMatchObject({ OPENAI_API_KEY: KEY, OPENAI_BASE_URL: GATEWAY });
    }
    expect(lines()).toEqual([USED, USED]);
  });

  it("gets neither when the key is not listed, and is started", async () => {
    vi.stubEnv(LIST, "OTHER");
    expect((await load(undefined, { served: true })).loadError).toBeUndefined();
    expect(names()).toEqual([]);
    vi.stubEnv(LIST, "OPENAI_BASE_URL");
    expect((await load(undefined, { served: true })).loadError).toBeUndefined();
    expect(names()).toEqual(["OPENAI_BASE_URL"]);
    expect(lines()).toEqual([
      "OPENAI_BASE_URL from this server's environment is used: calls go to gateway.example.\n",
    ]);
  });

  it("does not hold the server's address against a key of the project's own", async () => {
    vi.stubEnv(LIST, "OTHER");
    vi.stubEnv("OPENAI_API_KEY", undefined);
    const loaded = await load(
      { env: { OPENAI_API_KEY: "synthetic project key" }, ...bridge(["OPENAI_API_KEY"]) },
      { served: true },
    );
    expect(loaded.loadError).toBeUndefined();
    expect(given.at(-1)).toMatchObject({ OPENAI_API_KEY: "synthetic project key" });
    expect(names()).toEqual(["OPENAI_API_KEY"]);
    expect(lines()).toEqual([
      "OPENAI_API_KEY of this project goes to api.openai.com: OPENAI_BASE_URL is set only in this server's environment and is not used with it. To use it, put OPENAI_BASE_URL beside the key.\n",
    ]);
  });
});
