/**
 * Which server gets the question when a name of a provider the person added is given with no backend beside it, in every
 * command and chat that takes a model. Each request is answered here by a stubbed fetch; none leaves the test.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main as cliMain } from "../cli-main.js";
import { resetModelRegistryCache } from "../connect/model-registry-overlay.js";
import { acpCommand } from "../ide-command.js";
import { mcpServeCommand } from "../mcp-serve-command.js";
import { resolveSocietyModel } from "../society-run-command.js";
import { webCommand } from "../web-command.js";
import {
  forgetConnectedAddedProvidersForTests,
  setManagedSettingsSystemPathForTests,
} from "./managed-settings.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

// The first test loads the whole chat, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

let acpOptions:
  | {
      readonly provider?: ModelProvider;
      readonly modelRefusal?: (provider: unknown) => string | undefined;
    }
  | undefined;
vi.mock("@omega/agent-server/acp", async (load) => ({
  ...(await load<Record<string, unknown>>()),
  createOmegaAcpBackend: (options: { readonly provider?: ModelProvider }) => {
    acpOptions = options;
  },
  startStdioAcpServer: () => void setImmediate(() => process.stdin.emit("end")),
}));

let workspace: string;
let asked: Set<string>;
let cwd: string;

/** Answers any chat request, streamed or not, and notes the host and the model it was sent to. */
const answer = (async (url: string | URL | Request, init?: RequestInit) => {
  const target = new URL(url instanceof Request ? url.url : String(url));
  const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
  if (body?.model === undefined) return new Response('{"data":[]}', { status: 200 });
  asked.add(`${target.host} ${body.model}`);
  const message = { role: "assistant", content: "ok" };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (body.stream !== true)
    return new Response(
      JSON.stringify({ choices: [{ index: 0, message, finish_reason: "stop" }], usage }),
      { headers: { "content-type": "application/json" } },
    );
  const last = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage };
  return new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: message }] })}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}) as typeof fetch;

beforeEach(() => {
  asked = new Set();
  workspace = sessionWorkspace();
  const home = process.env.OMEGA_HOME!;
  mkdirSync(home, { recursive: true });
  writeFileSync(
    path.join(home, "models.json"),
    JSON.stringify({
      version: 1,
      providers: {
        mybox: {
          baseUrl: "https://mybox.test/v1",
          auth: { none: true },
          defaultModel: "large",
        },
      },
      models: [{ id: "large", provider: "mybox" }],
    }),
  );
  writeFileSync(
    path.join(workspace, "omega.agent.json"),
    JSON.stringify({ id: "a1", name: "A", instructions: "Answer.", model: "echo", tools: [] }),
  );
  resetModelRegistryCache();
  vi.stubEnv("GROQ_API_KEY", "placeholder");
  vi.stubGlobal("fetch", answer);
  cwd = process.cwd();
  process.chdir(workspace);
});

afterEach(async () => {
  process.chdir(cwd);
  process.exitCode = undefined;
  vi.restoreAllMocks();
  await cleanSessionSaveFixtures();
  vi.unstubAllGlobals();
  forgetConnectedAddedProvidersForTests(); // each command here has to know the added provider by itself
  resetModelRegistryCache();
});

const save = (config: Record<string, unknown>) => {
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(config));
};

/** What a command wrote to both streams. */
function captured(): () => string {
  let text = "";
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, "write").mockImplementation((chunk) => {
      text += String(chunk);
      return true;
    });
  return () => text;
}

const NAMES = [
  ["mybox:small", "small"],
  ["mybox/small", "small"],
  ["mybox/org/small", "org/small"],
] as const;

describe("a name of an added provider with no backend beside it", () => {
  it.each(NAMES)("omega chat --model %s, in place of the saved backend", async (typed, model) => {
    save({ backend: "groq", model: "llama-3.3-70b-versatile" });
    await runLineChat(workspace, undefined, ["hey", "/exit"], ["--model", typed]);
    expect([...asked]).toEqual([`mybox.test ${model}`]);
  });

  it.each(NAMES)("omega run --model %s", async (typed, model) => {
    const text = captured();
    await cliMain(["run", "--spec", "omega.agent.json", "--input", "hey", "--model", typed]);
    expect([...asked], text()).toEqual([`mybox.test ${model}`]);
  });

  it.each(NAMES)("omega society run --model %s", async (typed, model) => {
    const resolved = await resolveSocietyModel(typed, process.env, workspace);
    expect(resolved).toMatchObject({ ok: true, model });
  });

  it("omega mcp serve and omega web take it as the backend and its model", async () => {
    const serve = (model: string) =>
      mcpServeCommand(["--spec", "none.json", "--model", model], {
        stdout: () => {},
        stderr: () => {},
      });
    expect(await serve("mybox/small")).toBe(1); // past the arguments, to the missing spec file
    expect(await serve("nobody/small")).toBe(2);
    const text = captured();
    expect(await webCommand(["--spec", "none.json", "--model", "mybox/small"])).toBe(1);
    expect(text()).toContain("none.json");
    expect(await webCommand(["--spec", "none.json", "--model", "nobody/small"])).toBe(1);
    expect(text()).toContain("--model needs --backend");
  });

  it.each(NAMES)("omega acp with OMEGA_ACP_MODEL=%s", async (typed, model) => {
    const env = { ...process.env, OMEGA_ACP_MODEL: typed };
    expect(await acpCommand([], { env })).toBe(0);
    await acpOptions?.provider?.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hey" }],
      tools: [],
      modalities: ["text"],
    } as unknown as ModelRequest);
    expect([...asked]).toEqual([`mybox.test ${model}`]);
    // A backend or a base URL beside the name keeps it, and so does any other name.
    for (const other of [
      { ...env, OMEGA_ACP_BACKEND: "groq" },
      { ...env, OMEGA_MODEL_BASE_URL: "https://proxy.test/v1" },
      { ...env, OMEGA_ACP_MODEL: "openai:gpt-4o-mini" },
    ]) {
      expect(await acpCommand([], { env: other })).toBe(0);
      expect(acpOptions).not.toHaveProperty("provider");
    }
  });

  it("omega acp judges it by the managed rules for that provider", async () => {
    const env = { ...process.env, OMEGA_ACP_MODEL: "mybox/small" };
    const rule = (models: unknown) => {
      const file = path.join(workspace, "managed-settings.json");
      writeFileSync(file, JSON.stringify({ models }), { mode: 0o600 });
      setManagedSettingsSystemPathForTests(file);
    };
    try {
      rule({ allowlist: ["mybox/*"] });
      expect(await acpCommand([], { env })).toBe(0);
      const judged = () => acpOptions?.modelRefusal?.(acpOptions.provider);
      expect(judged()).toBeUndefined();
      rule({ denylist: ["mybox/*"] });
      expect(judged()).toContain("managed policy");
      expect(await acpCommand([], { env })).toBe(2);
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  });

  /** The company's rules for models, for one test. */
  const underRules = async (models: unknown, test: () => Promise<void>) => {
    const file = path.join(workspace, "managed-settings.json");
    writeFileSync(file, JSON.stringify({ models }), { mode: 0o600 });
    setManagedSettingsSystemPathForTests(file);
    try {
      await test();
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  };
  const agent = ["--spec", "omega.agent.json"];
  const pair = ["--backend", "x-ai", "--model", "m1"];
  /** Every command that sends a model's name to a provider, on one the person added as `x-ai`: what it printed. */
  const EVERY_COMMAND: readonly (readonly [string, () => Promise<string>])[] = [
    ["chat --backend", async () => await printedBy(["chat", ...pair, "hey"])],
    ["chat --model", async () => await printedBy(["chat", "--model", "x-ai/m1", "hey"])],
    ["chat, saved", async () => await printedBy(["chat", "hey"], true)],
    ["run --backend", async () => await printedBy(["run", ...agent, "--input", "hey", ...pair])],
    [
      "run --model",
      async () => await printedBy(["run", ...agent, "--input", "hey", "--model", "x-ai:m1"]),
    ],
    ["society run --model", async () => await printedBy([...SOCIETY, "--model", "x-ai/m1"])],
    ["society run, saved", async () => await printedBy(SOCIETY, true)],
    [
      "runs search --ai",
      async () => await printedBy(["runs", "search", "failed runs", "--ai"], true),
    ],
    ["web --backend", async () => await printedBy(["web", ...agent, ...pair])],
    ["web --model", async () => await printedBy(["web", ...agent, "--model", "x-ai/m1"])],
    ["mcp serve", async () => await printedBy(["mcp", "serve", ...agent, ...pair])],
    ["acp", async () => await printedBy(["acp"])],
    ["setup --apply, saved", async () => await printedBy(["setup", "--apply"], true)],
  ];
  const SOCIETY = ["society", "run", "--goal", "hey", "--max-agents", "1"];
  const printedBy = async (args: string[], saved = false) => {
    if (saved) save({ backend: "x-ai", model: "m1" });
    vi.stubEnv("OMEGA_ACP_MODEL", "x-ai/m1");
    const text = captured();
    await cliMain(args).catch((error: unknown) => {
      process.stderr.write(String(error));
    });
    return text();
  };

  it.each(EVERY_COMMAND)(
    "omega %s asks a provider added as x-ai only under a rule that names x-ai",
    async (_name, command) => {
      const file = path.join(process.env.OMEGA_HOME!, "models.json");
      const added = { baseUrl: "https://x-ai.test/v1", auth: { none: true }, defaultModel: "m1" };
      writeFileSync(file, JSON.stringify({ version: 1, providers: { "x-ai": added } }));
      resetModelRegistryCache();
      await underRules({ allowlist: ["xai/*", "xai:*", "mybox/*"] }, async () => {
        expect(await command()).toContain('Model "m1" is not permitted by managed policy');
        expect([...asked]).toEqual([]);
      });
    },
  );

  it("a rule that names x-ai permits it, and one for anthropic still means Omega's own", async () => {
    const auth = { none: true };
    const providers = {
      "x-ai": { baseUrl: "https://x-ai.test/v1", auth, defaultModel: "m1" },
      claude: { baseUrl: "https://claude.test/v1", auth, defaultModel: "m1" },
    };
    const file = path.join(process.env.OMEGA_HOME!, "models.json");
    writeFileSync(file, JSON.stringify({ version: 1, providers }));
    resetModelRegistryCache();
    vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
    await underRules({ allowlist: ["x-ai/*", "anthropic/*"] }, async () => {
      await printedBy(["chat", ...pair, "hey"]);
      await printedBy(["run", ...agent, "--input", "hey", ...pair]);
      expect(asked).toEqual(new Set(["x-ai.test m1"]));
      asked.clear();
      await printedBy(["chat", "--backend", "claude", "--model", "claude-opus-5-5", "hey"]);
      expect(asked).toEqual(new Set(["api.anthropic.com claude-opus-5-5"]));
    });
  });

  it("any other name in omega run still runs the model of the spec", async () => {
    captured();
    await cliMain(["run", "--spec", "omega.agent.json", "--input", "hey", "--model", "nobody/x"]);
    expect(asked.size).toBe(0);
  });
});

describe("with a backend beside it, the name is sent as it is written", () => {
  it.each(["mybox:small", "mybox/small", "small"])("%s", async (model) => {
    const pair = ["--backend", "mybox", "--model", model];
    captured();
    await cliMain(["run", "--spec", "omega.agent.json", "--input", "hey", ...pair]);
    expect([...asked], "omega run").toEqual([`mybox.test ${model}`]);
    asked.clear();
    await runLineChat(workspace, undefined, ["hey", "/exit"], pair);
    expect([...asked], "omega chat").toEqual([`mybox.test ${model}`]);
    asked.clear();
    save({ backend: "mybox", model });
    await runLineChat(workspace, undefined, ["hey", "/exit"]);
    expect([...asked], "the saved pair").toEqual([`mybox.test ${model}`]);
  });
});

describe("/model with a name of an added provider in a chat on another one", () => {
  const onGroq = ["--backend", "groq", "--model", "llama-3.3-70b-versatile"];

  it.each(["mybox:small", "mybox/small"])("line mode moves to %s", async (typed) => {
    const { out } = await runLineChat(
      workspace,
      undefined,
      [`/model ${typed}`, "hey", "/exit"],
      onGroq,
    );
    expect(out).toContain("small");
    expect(out).not.toContain("omega chat --backend mybox");
    expect([...asked]).toEqual(["mybox.test small"]);
  });

  it.each(["mybox:small", "mybox/small"])(
    "line mode on an address from OPENAI_BASE_URL asks it for %s, and names the command for the added provider",
    async (typed) => {
      vi.stubEnv("OPENAI_API_KEY", "placeholder");
      vi.stubEnv("OPENAI_BASE_URL", "https://proxy.test/v1");
      let said = "";
      const stderr = { write: (text: string) => Boolean((said += text)) };
      const lines = [`/model ${typed}`, "hey", "/exit"];
      const args = ["--backend", "openai", "--model", "gpt-6-luna"];
      await runLineChat(workspace, undefined, lines, args, undefined, { stderr });
      expect(said).toContain("omega chat --backend mybox --model small");
      expect([...asked]).toEqual([`proxy.test ${typed}`]);
    },
  );

  it.each(["mybox:small", "mybox/small"])(
    "the full screen's command route moves to %s",
    async (typed) => {
      const window = await openWindow(workspace, undefined, onGroq);
      window.controller.dispatchSlash!(`/model ${typed}`);
      await vi.waitFor(() => expect(printed(window.seen)).toContain("small / mybox"));
      asked.clear();
      await window.ask("hey");
      expect([...asked]).toEqual(["mybox.test small"]);
    },
  );
});
