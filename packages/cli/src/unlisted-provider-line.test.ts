import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { mintServeToken, serveTokenDigest } from "@omega/agent-server";
import { MODELS_DEV_PROVIDERS, createProviderFromModel, describeModelRoute } from "@omega/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signInGuardNodeOption } from "../../../scripts/lib/no-sign-in-guard.mjs";
import { GATEWAY_TEST_KEY } from "./chat/gateway-key.test-helper.js";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { parseStudioDevArgs, startStudioDev } from "./dev/dev-command.js";
import { servedModelRefusal } from "./model-policy.js";
import { serveCommand } from "./serve-command.js";
import { unlistedProviderLine } from "./unlisted-provider-line.js";

/** The managed list of providers at the start of a server: a line for the administrator, and the start goes on. */
let root = "";
let file = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-unlisted-provider-")));
  file = path.join(root, "managed-settings.json");
  mkdirSync(path.join(root, "home"), { mode: 0o700 });
});
const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
const list = (...allowedProviders: string[]): void => {
  writeFileSync(file, JSON.stringify({ auth: { allowedProviders } }), { mode: 0o600 });
  setManagedSettingsSystemPathForTests(file);
};
/** The variables core asks for. Undefined for a provider it does not know. */
function own(provider: string): readonly string[] | undefined {
  try {
    return describeModelRoute(`${provider}:any`, { env: {} }).requiredEnv.flat();
  } catch {
    return provider === "futureagi" ? [] : undefined;
  }
}
/** Whether a server that obeys the list refuses a run on `model`. Undefined when core can not build it. */
function refusedLater(model: string, env: NodeJS.ProcessEnv): boolean | undefined {
  try {
    return servedModelRefusal(env)(createProviderFromModel(model, { env })) !== undefined;
  } catch {
    return undefined;
  }
}
const words = (command: string, name: string): string =>
  `omega ${command}: the list of allowed providers in ${file} does not name ${name}. This server does not go by that list. To keep a provider out, give the server no key for it.`;

describe("the providers of a project beside the managed list", () => {
  const line = (models: readonly string[], keys: Record<string, string> = {}) => {
    const app = { studioConfiguredModels: models.map((id) => ({ id })) };
    return unlistedProviderLine("serve", [{ body: { fixture: { app } } }, {}, { body: {} }], keys);
  };

  it("names each one that the list leaves out, once", () => {
    list("anthropic");
    expect(line(["openai:gpt-5.5", "openai:gpt-5.4", "anthropic:claude-haiku-5-5"])).toBe(
      words("serve", "openai"),
    );
    expect(line(["openai:gpt-5.5", "groq:llama-3.3-70b-versatile"])).toContain(
      "does not name groq, openai. This server does not go by that list. To keep a provider out, give the server no key for it.",
    );
    const gateway = { AGENTCC_API_KEY: GATEWAY_TEST_KEY };
    for (const keys of [{}, gateway])
      expect(line(["futureagi:openai/gpt-5.5"], keys)).toBe(words("serve", "future-agi"));
    list("openai");
    expect(line(["openai:gpt-5.5"], gateway)).toBe(
      words("serve", "future-agi. AGENTCC_API_KEY, a key of Future AGI, answers for openai"),
    );
  });

  it("says nothing without a list, for a provider on it by any of its names, and for the project's own", () => {
    setManagedSettingsSystemPathForTests(path.join(root, "absent.json"));
    expect(line(["openai:gpt-5.5"])).toBeUndefined();
    list("google", "future-agi");
    const listed = ["gemini:gemini-3.5-flash", "futureagi:openai/gpt-5.5", "echo", "support:mine"];
    expect(line(listed)).toBeUndefined();
    // The gateway's one key may answer for a provider that has no key here. With its own key it does not.
    expect(line(["openai:gpt-5.5"])).toBeUndefined();
    expect(line(["openai:gpt-5.5"], { OPENAI_API_KEY: "stub" })).toBe(words("serve", "openai"));
  });
});

it("speaks where the later version refuses, for every provider, and is silent only where no key is seen", () => {
  const [wrong, seen]: [string[], { spoke: number; silent: number }] = [
    [],
    { spoke: 0, silent: 0 },
  ];
  const names = [
    ...MODELS_DEV_PROVIDERS.map(({ id }) => id),
    ...[
      "openai",
      "anthropic",
      "google",
      "groq",
      "ollama",
      "bedrock",
      "vertex",
      "cohere",
      "futureagi",
    ],
  ];
  for (const name of new Set(names)) {
    const model = `${name}:any`;
    const required = own(name);
    if (required === undefined) continue;
    const mine = Object.fromEntries(required.map((variable) => [variable, "https://own.example"]));
    const one = { AGENTCC_API_KEY: GATEWAY_TEST_KEY };
    for (const [state, keys] of Object.entries({
      none: {},
      one,
      mine,
      both: { ...one, ...mine },
    })) {
      const env = { PATH: process.env.PATH, HOME: root, ...keys };
      for (const allowed of [
        [name],
        ["future-agi"],
        ["gateway"],
        ["anthropic"],
        [name, "future-agi"],
      ]) {
        list(...allowed);
        const app = { studioConfiguredModels: [{ id: model }] };
        const line = unlistedProviderLine("serve", [{ body: { fixture: { app } } }], env);
        const refused = refusedLater(model, env);
        if (refused === undefined) continue;
        seen[line === undefined ? "silent" : "spoke"] += 1;
        const noKey = state === "none" || (state === "mine" && required.length === 0);
        const unknown = noKey && line === undefined;
        if ((line !== undefined) !== refused && !unknown)
          wrong.push(`${name} ${state} [${allowed}]`);
      }
    }
  }
  expect(wrong).toEqual([]);
  expect(seen.spoke).toBeGreaterThan(300);
  expect(seen.silent).toBeGreaterThan(300);
}, 120_000);

describe("a server that starts with a provider that is not on the list", () => {
  // The CLI's test setup preloads its sign-in guard through NODE_OPTIONS, and a worker refuses any preload.
  let guarded: string | undefined;
  beforeAll(() => {
    guarded = process.env.NODE_OPTIONS;
    const rest = guarded?.replace(signInGuardNodeOption(), "").trim();
    if (rest === undefined || rest === "") delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = rest;
  });
  afterAll(() => {
    if (guarded === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = guarded;
  });

  const freePort = (): Promise<number> =>
    new Promise((resolve) => {
      const probe = http.createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });

  /** What `omega init` writes for one agent. */
  function project(): string {
    const folder = path.join(root, "project");
    mkdirSync(folder);
    const spec = { id: "agent", name: "agent", instructions: "hi", model: "openai:gpt-5.5" };
    writeFileSync(path.join(folder, "omega.agent.json"), JSON.stringify(spec));
    for (const [name, value] of Object.entries({
      OMEGA_HOME: path.join(root, "home"),
      OPENAI_API_KEY: "stub",
      OMEGA_TELEMETRY: "0",
    }))
      vi.stubEnv(name, value);
    return folder;
  }

  it("omega serve says it once on stderr and serves", async () => {
    const folder = project();
    list("anthropic");
    const port = await freePort();
    const token = path.join(root, "token");
    writeFileSync(token, mintServeToken(), { mode: 0o600 });
    const [out, err]: [string[], string[]] = [[], []];
    const stop = new AbortController();
    const running = serveCommand(
      ["--project", folder, "--port", String(port), "--token-file", token, "--grace-ms", "0"],
      {
        print: (line) => out.push(line),
        printError: (line) => err.push(line),
        stop: stop.signal,
      },
    );
    running.catch((error: unknown) => err.push(String(error)));
    closing.push(() => {
      stop.abort();
      return running;
    });
    await vi.waitFor(
      async () => {
        const health = await fetch(`http://127.0.0.1:${String(port)}/health`).catch(
          () => undefined,
        );
        expect(health?.status, err.join("\n")).toBe(200);
        expect(out.join("\n")).toContain("Omega agent server");
      },
      { timeout: 60_000, interval: 100 },
    );
    expect(err.filter((line) => line.includes("allowed providers"))).toEqual([
      words("serve", "openai"),
    ]);
    expect(out.join("\n")).not.toContain("allowed providers");
  }, 90_000);

  it("the server of a deployment says it once in its log when it takes over", async () => {
    const folder = project();
    list("anthropic");
    for (const [name, value] of Object.entries({
      OMEGA_DEPLOY_NAME: "unlisted-provider",
      OMEGA_DEPLOY_REVISION: "1",
      OMEGA_SERVE_TOKEN: serveTokenDigest(mintServeToken()),
      OMEGA_REVISION_CONTROL_DIGEST: serveTokenDigest("synthetic-revision-control-credential-0000"),
    }))
      vi.stubEnv(name, value);
    const err: string[] = [];
    const stop = new AbortController();
    const store = path.join(root, "studio.sqlite");
    const managed = ["--revision-mode", "bootstrap", "--revision-control-port", "0"];
    const running = serveCommand(
      [
        ...["--project", folder, "--port", String(await freePort()), "--store", store],
        ...["--grace-ms", "0", ...managed, "--revision-admission-generation", "0"],
      ],
      { print: () => {}, printError: (line) => err.push(line), stop: stop.signal },
    );
    running.catch((error: unknown) => err.push(String(error)));
    closing.push(() => {
      stop.abort();
      return running;
    });
    await vi.waitFor(() => expect(err).toEqual([words("serve", "openai")]), { timeout: 60_000 });
  }, 90_000);

  it("omega dev and omega studio say it once on stderr and start", async () => {
    const folder = project();
    list("anthropic");
    const err: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      err.push(String(text));
      return true;
    });
    const out: string[] = [];
    const args = parseStudioDevArgs(["--project", folder, "--port", "0"], folder);
    const handle = await startStudioDev(args, { print: (line) => out.push(line) });
    closing.push(() => handle.close());
    expect(handle.server.port).toBeGreaterThan(0);
    expect(err.filter((line) => line.includes("allowed providers"))).toEqual([
      `${words("dev", "openai")}\n`,
    ]);
    expect(out.join("\n")).not.toContain("allowed providers");
  }, 90_000);
});
