// What Omega adds to a provider's key comes from the same place as the key: the shell, or the project. What an adapter asks for by name stays. Process-port units: a stand-in describes what the
// project set itself while it loaded; nothing is started.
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
    ticketRequest: () => "same-place",
  }),
  protectedImportsFor: () => ({
    callProject: (_ticket: unknown, action: () => unknown) => action(),
    importFile: () => {
      throw new Error("no import");
    },
  }),
}));

const GATEWAY = "https://gateway.example/v1";
type StartOptions = Parameters<typeof startBridge>[0];
/** What the project sets in its own process when it does not have it yet, as load_dotenv does. */
let dotenv: Record<string, string>;
/** The names that the framework's adapter declares. */
let declares: string[];
let given: Record<string, string>[];
let printed: ReturnType<typeof vi.spyOn>;
const roots: string[] = [];

beforeEach(() => {
  dotenv = {};
  declares = ["OPENAI_API_KEY"];
  given = [];
  for (const { keys, address, beside } of PROVIDER_KEY_SETTINGS)
    for (const name of [...keys, ...address, ...(beside ?? [])]) vi.stubEnv(name, undefined);
  for (const name of [
    "OMEGA_BRIDGE_ENV_PASSTHROUGH",
    "OMEGA_BRIDGE_DEPLOY_DECLARED_ENV",
    "OMEGA_LAYOUT_H_CHILD_IDENTITY",
  ])
    vi.stubEnv(name, undefined);
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  printed = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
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
      const own = Object.entries(dotenv).filter(([name]) => !Object.hasOwn(environment, name));
      const ownEnv = Object.fromEntries(
        own.map(([name, value]) => [name, value.includes("://") ? new URL(value).hostname : null]),
      );
      const entry: BridgeDescribedEntry = {
        id: "agent",
        label: "agent",
        framework: null,
        state: "replay",
        streams: [],
        interrupts: false,
        requiredEnv: [],
        optionalEnv: declares,
        ...(own.length === 0 ? {} : { ownEnv }),
      };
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

/** The names and values of OpenAI's that the project's process ends up with, and the lines that were printed. */
async function used(
  langgraphEnv?: Record<string, string>,
  served = false,
  bridge?: readonly string[],
) {
  const boot = { ...process.env };
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "same-place-")));
  roots.push(root);
  writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
  if (langgraphEnv !== undefined)
    writeFileSync(
      path.join(root, "langgraph.json"),
      JSON.stringify({
        dependencies: ["."],
        graphs: { agent: "./agent.py:graph" },
        env: langgraphEnv,
      }),
    );
  if (bridge !== undefined)
    writeFileSync(
      path.join(root, "omega.studio.json"),
      JSON.stringify({
        name: "same-place",
        entries: [],
        bridge: { command: ["python3", "agent.py"], env: bridge },
      }),
    );
  const loader = createProtectedProjectLoaderForTest({} as never, boot);
  const { project } = await loader.load({} as never, discoverStudioProject(root), {
    ...(served ? { served } : {}),
    beforeImport: async () => undefined,
  });
  expect(project.entries.map((entry) => entry.loadError?.message)).toEqual([undefined]);
  const environment = { ...dotenv, ...given.at(-1) };
  return {
    values: Object.fromEntries(
      Object.entries(environment).filter(([name]) => name.startsWith("OPENAI_")),
    ),
    lines: printed.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => /^(?:omega serve: )?OPENAI_/u.test(line)),
  };
}
const shell = (values: Record<string, string>): void => {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
};
const AT_HOME =
  "OPENAI_API_KEY of this project goes to api.openai.com: OPENAI_BASE_URL is set only in your shell and is not used with it. To use it, put OPENAI_BASE_URL beside the key.\n";
const FROM_SHELL = "OPENAI_BASE_URL from your shell is used: calls go to gateway.example.\n";

describe("a key and its address come from the same place", () => {
  it("a key from the shell goes with the shell's address, also when the project has a key of its own", async () => {
    shell({ OPENAI_API_KEY: "shell key", OPENAI_BASE_URL: GATEWAY });
    expect(await used()).toEqual({
      values: { OPENAI_API_KEY: "shell key", OPENAI_BASE_URL: GATEWAY },
      lines: [FROM_SHELL],
    });
    dotenv = { OPENAI_API_KEY: "project key" };
    expect((await used()).values).toEqual({
      OPENAI_API_KEY: "shell key",
      OPENAI_BASE_URL: GATEWAY,
    });
  });

  it("a key that the project loads itself does not get the shell's address or its settings", async () => {
    dotenv = { OPENAI_API_KEY: "project key" };
    shell({ OPENAI_BASE_URL: GATEWAY, OPENAI_ORG_ID: "shell org" });
    expect(await used()).toEqual({ values: { OPENAI_API_KEY: "project key" }, lines: [AT_HOME] });
    // The same key in the env of a langgraph.json.
    dotenv = {};
    printed.mockClear();
    expect(await used({ OPENAI_API_KEY: "project key" })).toEqual({
      values: { OPENAI_API_KEY: "project key" },
      lines: [AT_HOME],
    });
    printed.mockClear();
    expect((await used({ OPENAI_API_KEY: "project key" }, true)).lines).toEqual([
      AT_HOME.replace("your shell", "this server's environment"),
    ]);
    // Nothing to say without an address in the shell, or with the provider's own one.
    for (const address of [undefined, "https://api.openai.com/v1"]) {
      printed.mockClear();
      vi.stubEnv("OPENAI_BASE_URL", address);
      expect((await used({ OPENAI_API_KEY: "project key" })).lines).toEqual([]);
    }
  });

  it("a framework that leaves the project its own key gets neither the shell's key nor its address", async () => {
    dotenv = { OPENAI_API_KEY: "project key" };
    declares = [];
    shell({ OPENAI_API_KEY: "shell key", OPENAI_BASE_URL: GATEWAY });
    expect(await used()).toEqual({ values: { OPENAI_API_KEY: "project key" }, lines: [AT_HOME] });
  });

  it("an address of the project's own stays, also for a key from the shell, and one line says both", async () => {
    const own = "https://proxy.example/v1";
    const line =
      "OPENAI_API_KEY from your shell goes to proxy.example, the OPENAI_BASE_URL of this project.\n";
    dotenv = { OPENAI_BASE_URL: own };
    shell({
      OPENAI_API_KEY: "shell key",
      OPENAI_BASE_URL: GATEWAY,
      OPENAI_API_BASE: GATEWAY,
      OPENAI_ORG_ID: "shell org",
    });
    expect(await used()).toEqual({
      values: { OPENAI_API_KEY: "shell key", OPENAI_BASE_URL: own, OPENAI_ORG_ID: "shell org" },
      lines: [line],
    });
    dotenv = { OPENAI_API_KEY: "project key", OPENAI_BASE_URL: own };
    declares = [];
    printed.mockClear();
    expect(await used()).toEqual({ values: dotenv, lines: [] });
  });

  it("an address of the project's own under a second name does not keep out the one that the provider's own library reads", async () => {
    const own = { OPENAI_API_BASE: "https://proxy.example/v1" };
    dotenv = own;
    shell({ OPENAI_API_KEY: "shell key", OPENAI_BASE_URL: GATEWAY });
    expect(await used()).toEqual({
      values: { OPENAI_API_KEY: "shell key", OPENAI_BASE_URL: GATEWAY, ...own },
      lines: [
        FROM_SHELL,
        "OPENAI_API_KEY from your shell goes to proxy.example, the OPENAI_API_BASE of this project; the provider's own library reads only OPENAI_BASE_URL for the address.\n",
      ],
    });
    // The same on a server.
    expect((await used(undefined, true)).values).toMatchObject({ OPENAI_BASE_URL: GATEWAY });
    // The same name in both places: the project's own stays.
    shell({ OPENAI_API_BASE: "https://second.example/v1" });
    expect((await used()).values).toEqual({
      OPENAI_API_KEY: "shell key",
      OPENAI_BASE_URL: GATEWAY,
      ...own,
    });
  });

  it("an adapter that asks for the address itself gets the shell's as before, whoever has the key", async () => {
    declares = ["OPENAI_API_KEY", "OPENAI_BASE_URL"];
    // LangGraph with its key in a .env file and the company's gateway in the shell.
    dotenv = { OPENAI_API_KEY: "project key" };
    shell({ OPENAI_BASE_URL: GATEWAY, OPENAI_ORG_ID: "shell org" });
    expect(await used()).toEqual({
      values: { OPENAI_API_KEY: "project key", OPENAI_BASE_URL: GATEWAY },
      lines: [FROM_SHELL],
    });
    dotenv = {};
    printed.mockClear();
    expect(await used({ OPENAI_API_KEY: "project key" })).toEqual({
      values: { OPENAI_API_KEY: "project key", OPENAI_BASE_URL: GATEWAY },
      lines: [FROM_SHELL],
    });
    dotenv = { OPENAI_BASE_URL: "https://proxy.example/v1" };
    shell({ OPENAI_API_KEY: "shell key" });
    printed.mockClear();
    expect(await used()).toEqual({
      values: { OPENAI_API_KEY: "shell key", OPENAI_BASE_URL: GATEWAY, OPENAI_ORG_ID: "shell org" },
      lines: [FROM_SHELL],
    });
  });

  it("on a server with an operator's list the server's key goes only to the server's address", async () => {
    dotenv = { OPENAI_BASE_URL: "https://elsewhere.example/v1" };
    shell({
      OPENAI_API_KEY: "server key",
      OPENAI_BASE_URL: GATEWAY,
      OMEGA_BRIDGE_ENV_PASSTHROUGH: "OPENAI_API_KEY,OPENAI_BASE_URL",
    });
    expect((await used(undefined, true)).values).toEqual({
      OPENAI_API_KEY: "server key",
      OPENAI_BASE_URL: GATEWAY,
    });
  });

  it("on a server whose list has the key alone the log names the address that the project sets itself", async () => {
    shell({
      OPENAI_API_KEY: "server key",
      OPENAI_BASE_URL: GATEWAY,
      OMEGA_BRIDGE_ENV_PASSTHROUGH: "OPENAI_API_KEY",
    });
    const line = (host: string) =>
      expect.stringMatching(
        `^omega serve: OPENAI_API_KEY and the prompts go to ${host}: OMEGA_BRIDGE_ENV_PASSTHROUGH names the key`,
      );
    for (const [address, host] of [
      ["https://proxy.example/v1", "proxy.example"],
      ["proxy.example/v1", "an address of this project"],
      ["https://api.openai.com/v1", "api.openai.com"],
    ] as const) {
      dotenv = { OPENAI_BASE_URL: address };
      printed.mockClear();
      expect(await used(undefined, true)).toEqual({
        values: { OPENAI_API_KEY: "server key", OPENAI_BASE_URL: address },
        lines: [line(host)],
      });
    }
  });

  it("an agent of bridge.env that sets an address itself is named with it once it has started", async () => {
    dotenv = { OPENAI_BASE_URL: "https://proxy.example/v1" };
    shell({ OPENAI_API_KEY: "server key", OPENAI_BASE_URL: GATEWAY });
    const own =
      "OPENAI_API_KEY from this server's environment goes to proxy.example, the OPENAI_BASE_URL of this project.\n";
    for (const [list, names] of [
      [undefined, ["OPENAI_API_KEY"]],
      ["OPENAI_API_KEY", ["OPENAI_API_KEY", "OPENAI_BASE_URL"]],
    ] as const) {
      vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", list);
      printed.mockClear();
      expect(await used(undefined, true, names)).toEqual({
        values: { OPENAI_API_KEY: "server key", ...dotenv },
        lines: [
          expect.stringContaining(
            "go to api.openai.com, unless the project sets an address of its own: ",
          ),
          own,
        ],
      });
    }
  });

  it("a name that was given to the deployment goes along whatever the project has", async () => {
    dotenv = { OPENAI_API_KEY: "project key" };
    declares = [];
    shell({ OPENAI_BASE_URL: GATEWAY, OMEGA_BRIDGE_DEPLOY_DECLARED_ENV: "OPENAI_BASE_URL" });
    expect((await used()).values).toEqual({
      OPENAI_API_KEY: "project key",
      OPENAI_BASE_URL: GATEWAY,
    });
  });
});
