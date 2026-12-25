// Which keys the agents of a found framework get: any provider's that is set, with its address, but none that the project loaded itself; and
// what is said about an agent whose key is missing. Process-port units: a stand-in describes the entries; nothing is started.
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
    ticketRequest: () => "provider-keys",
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
type Described = Partial<BridgeDescribedEntry> & { readonly needs?: string };
/** The entries, and what the project itself sets when it loads. `needs` names the key without which the entry says that it lacks it. */
let described: Described[];
let project: Record<string, string>;
let given: Record<string, string>[];
let printed: ReturnType<typeof vi.spyOn>;
const roots: string[] = [];

beforeEach(() => {
  described = [{ id: "agent", anyProvider: true }];
  project = {};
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
      const entries = described.map(
        ({ needs, ...entry }): BridgeDescribedEntry => ({
          id: "agent",
          label: entry.id ?? "agent",
          framework: null,
          state: "replay",
          streams: [],
          interrupts: false,
          requiredEnv: [],
          ...entry,
          ...(needs === undefined || environment[needs] || project[needs]
            ? {}
            : { missingEnv: [needs] }),
        }),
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
          entries,
        },
        values: entries.map((entry) => ({
          omegaBridgeEntry: true,
          entry,
          client: new BridgeClient(connection),
          threads: new BridgeThreadStore(options.dataRoot, entry.id),
          hidden: [],
          lastLine: () => "",
        })),
      };
    });
});
afterEach(() => {
  printed.mockRestore();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function load(served = false) {
  const boot = { ...process.env };
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "provider-keys-")));
  roots.push(root);
  writeFileSync(path.join(root, "agent.py"), "import synthetic_sdk\n");
  const loader = createProtectedProjectLoaderForTest({} as never, boot);
  return (
    await loader.load({} as never, discoverStudioProject(root), {
      ...(served ? { served } : {}),
      beforeImport: async () => undefined,
    })
  ).project.entries;
}
const own = (environment = given.at(-1)): string[] =>
  Object.keys(environment ?? {})
    .filter((name) => /_(?:API_KEY|BASE_URL|TOKEN)$/u.test(name) && !name.startsWith("OMEGA_"))
    .sort();
const set = (...names: string[]): void => {
  for (const name of names) vi.stubEnv(name, name.endsWith("_URL") ? GATEWAY : `synthetic ${name}`);
};

describe("a framework that runs models of any provider", () => {
  it("gets the key of each provider that is set, with its address, and no other name", async () => {
    set("GROQ_API_KEY", "GROQ_BASE_URL", "MISTRAL_API_KEY", "OPENROUTER_BASE_URL");
    vi.stubEnv("SEARCH_API_KEY", "synthetic search key");
    expect((await load())[0]?.loadError).toBeUndefined();
    expect(own()).toEqual(["GROQ_API_KEY", "GROQ_BASE_URL", "MISTRAL_API_KEY"]);
  });

  it("gets nothing of a provider for which the project loaded a key itself", async () => {
    described = [{ id: "agent", anyProvider: true, ownEnv: { GOOGLE_API_KEY: null } }];
    set("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "MISTRAL_API_KEY");
    await load();
    expect(own()).toEqual(["MISTRAL_API_KEY"]);
  });

  it("gets from a server only what its operator lists", async () => {
    set("GROQ_API_KEY", "MISTRAL_API_KEY");
    vi.stubEnv("OMEGA_BRIDGE_ENV_PASSTHROUGH", "MISTRAL_API_KEY");
    await load(true);
    expect(own()).toEqual(["MISTRAL_API_KEY"]);
  });
});

it("a framework of one provider gets only what it names", async () => {
  described = [{ id: "agent", requiredEnv: ["OPENAI_API_KEY"] }];
  set("OPENAI_API_KEY", "GROQ_API_KEY");
  await load();
  expect(own()).toEqual(["OPENAI_API_KEY"]);
});

describe("an agent whose model has no key", () => {
  const needs = () =>
    printed.mock.calls
      .map(([line]: unknown[]) => String(line))
      .filter((line: string) => line.includes(" needs "));

  it("is started, and one line says which key and where to set it", async () => {
    described = [{ id: "tutor", needs: "OPENAI_API_KEY" }, { id: "other" }];
    expect((await load()).map(({ loadError }) => loadError)).toEqual([undefined, undefined]);
    expect(needs()).toEqual([
      "omega: tutor needs OPENAI_API_KEY for its model and does not have it: set it in the shell where you start omega, and start omega again.\n",
    ]);
    expect(given).toHaveLength(1);
  });

  it("is not named when the key is set, or when the project has its own", async () => {
    described = [{ id: "tutor", needs: "OPENAI_API_KEY" }];
    set("OPENAI_API_KEY");
    await load();
    expect(own()).toEqual(["OPENAI_API_KEY"]);
    vi.stubEnv("OPENAI_API_KEY", undefined);
    project = { OPENAI_API_KEY: "from the project" };
    await load();
    expect(needs()).toEqual([]);
  });
});

it("a key may move from the required names to the optional ones when the process has it", async () => {
  // A project whose own .env file gives the key asks for none at the first start; with the one of the shell it is asked for as usual.
  set("OPENAI_API_KEY");
  ports.start.mockImplementationOnce(async (options: StartOptions) => {
    described = [
      { id: "agent", requiredEnv: [], optionalEnv: ["OPENAI_API_KEY", "OPENAI_BASE_URL"] },
    ];
    const first = await ports.start.getMockImplementation()!(options);
    described = [
      { id: "agent", requiredEnv: ["OPENAI_API_KEY"], optionalEnv: ["OPENAI_BASE_URL"] },
    ];
    return first;
  });
  expect((await load())[0]?.loadError).toBeUndefined();
  expect(given).toHaveLength(2);
  expect(own()).toEqual(["OPENAI_API_KEY"]);
});
