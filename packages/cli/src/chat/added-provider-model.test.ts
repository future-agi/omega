/**
 * `--model <provider>/<model>` for a provider the user added, through the launch's own path: the config files are read
 * from disk, the arguments go through `resolveChatStartupRuntime`, and one request is made to a captured fetch.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "@omega/core";
import { chatUnknownBackendText } from "../chat-command/unknown-backend-refusal.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import {
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "../connect/model-registry-overlay.js";
import {
  confirmProjectProviders,
  projectProviderEntries,
} from "../connect/project-provider-boundary.js";
import {
  addedProviderChoices,
  addedProviderModel,
  addedProviderModelArgs,
  addedProviderNotStarted,
} from "./added-provider-model.js";
import { augmentArgsWithConfig, loadChatConfig } from "./config.js";
import { oneShotFailureContext } from "./one-shot-turn-failure.js";
import { profileConnectStore } from "./profiles.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { isKeylessFallbackRefusal } from "./backend-resolution.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";

let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;

const HOSTS = {
  alpha: "https://alpha.test/v1",
  beta: "https://beta.test/v1",
  proxy: "https://proxy.test/v1",
  empty: "https://empty.test/v1",
  "meta-llama": "https://llama.test/v1",
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-added-provider-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  env = { OMEGA_HOME: home, HOME: root };
  vi.stubEnv("OMEGA_HOME", home);
  setModelRegistryProjectRoot(project);
  writeFileSync(
    path.join(home, "models.json"),
    JSON.stringify({
      version: 1,
      providers: Object.fromEntries(
        Object.entries(HOSTS).map(([id, baseUrl]) => [id, { baseUrl, auth: { none: true } }]),
      ),
      models: [
        { id: "small", provider: "alpha" },
        { id: "vendor/large:free", provider: "alpha" },
        { id: "small", provider: "beta" },
        { id: "alpha/small", provider: "proxy" },
        { id: "own", provider: "meta-llama" },
        { id: "meta-llama/house-build", provider: "together" },
      ],
    }),
  );
  resetModelRegistryCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  rmSync(root, { recursive: true, force: true });
});

const save = (config: Record<string, unknown>) =>
  writeFileSync(path.join(project, ".omega", "chat.config.json"), JSON.stringify(config));

/** Start a chat with `args` and send one message: where the request went and with which model, or the refusal. */
async function launch(
  args: readonly string[],
): Promise<{ sent?: string; refused?: string; header?: string; card?: readonly string[] }> {
  let sent: string | undefined;
  const fetchStub = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent = `${new URL(String(url)).host} ${body.model}`;
    return new Response(
      JSON.stringify({
        choices: [
          { index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } },
        ],
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  // One of Omega's own vendors is called with the global fetch, not the one handed in: stub both, so no test leaves here.
  vi.stubGlobal("fetch", fetchStub);
  const started = await resolveChatStartupRuntime(args, {
    env,
    workspace: project,
    fetch: fetchStub,
    isTty: false,
  });
  if (!started.ok)
    return {
      refused: started.actionable.summary,
      card: started.actionable.fixes.map((fix) => `${fix.label}: ${fix.text}`),
    };
  await started.runtime.provider.generate({
    agent: { id: "a", name: "a", instructions: "", model: "m" },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
  } as unknown as ModelRequest);
  return { ...(sent !== undefined ? { sent } : {}), header: started.runtime.model };
}

describe("--model names a provider the user added", () => {
  it.each([
    ["alpha/small", "small"],
    ["alpha:small", "small"],
    ["Alpha/small", "small"],
    ["alpha/vendor/large:free", "vendor/large:free"],
    ["alpha:vendor/large:free", "vendor/large:free"],
    ["alpha/not-listed", "not-listed"],
  ])("%s goes to that provider as %s", async (typed, model) => {
    expect(await launch(["--model", typed])).toEqual({
      sent: `alpha.test ${model}`,
      header: model,
    });
  });

  it("over a saved backend, as --model openai:<model> is, and over one that is gone", async () => {
    for (const backend of ["beta", "echo", "removed-provider"]) {
      save({ backend, model: "small" });
      for (const typed of ["alpha/small", "alpha:small"]) {
        expect(await launch(["--model", typed]), `${backend} ${typed}`).toEqual({
          sent: "alpha.test small",
          header: "small",
        });
        expect(
          chatUnknownBackendText(["--model", typed], { env, workspace: project }),
        ).toBeUndefined();
      }
    }
  });

  it("a backend beside the model, typed or saved, gets the name as it is written", async () => {
    for (const model of ["alpha/small", "alpha:small", "alpha/not-listed"]) {
      const whole = { sent: `alpha.test ${model}`, header: model };
      rmSync(path.join(project, ".omega", "chat.config.json"), { force: true });
      expect(await launch(["--backend", "alpha", "--model", model]), model).toEqual(whole);
      save({ backend: "alpha", model });
      expect(await launch([]), model).toEqual(whole);
      save({ backend: "groq", model });
      env = { ...env, GROQ_API_KEY: "placeholder" };
      expect((await launch([])).sent, model).toBe(`api.groq.com ${model}`);
    }
  });

  it("a saved backend that is gone or misspelt is refused, whatever provider the saved model names", async () => {
    for (const backend of ["removed-provider", "alhpa"]) {
      for (const model of ["alpha/small", "alpha:small", "small"]) {
        save({ backend, model });
        const started = await launch([]);
        expect(started.sent, `${backend} ${model}`).toBeUndefined();
        expect(started.refused, `${backend} ${model}`).toMatch(/^no backend/u);
      }
    }
  });

  it("a --backend that names another provider wins, and gets the text as typed", async () => {
    expect((await launch(["--backend", "beta", "--model", "alpha/small"])).sent).toBe(
      "beta.test alpha/small",
    );
  });

  it("--backend=<name> names a provider too: the launch never goes to the one in --model", async () => {
    const args = (name: string) => [`--backend=${name}`, "--model", "alpha/small"];
    expect((await launch(args("beta"))).sent).toBe("beta.test alpha/small");
    for (const [name, why] of [
      ["openai", "openai could not start — No openai credential found."],
      ["nobody", 'no backend named "nobody"'],
    ] as const) {
      const started = await launch(args(name));
      expect(started.sent, name).toBeUndefined();
      expect(started.refused, name).toBe(why);
    }
    save({ backend: "beta" });
    expect((await launch(args("beta"))).sent).toBe("beta.test alpha/small");
  });

  it("over a saved provider that has a model of that name", async () => {
    save({ backend: "proxy" });
    expect((await launch(["--model", "alpha/small"])).sent).toBe("alpha.test small");
  });

  it.each([
    ["groq", "GROQ_API_KEY", "one in its catalog", "meta-llama/llama-prompt-guard-2-86m"],
    ["together", "TOGETHER_API_KEY", "one models.json files under it", "meta-llama/house-build"],
    ["deepinfra", "DEEPINFRA_API_KEY", "its default, with no catalog", undefined],
    [
      "openrouter",
      "OPENROUTER_API_KEY",
      "a vendor and a model",
      "meta-llama/llama-3.3-70b-instruct",
    ],
  ] as const)(
    "over a saved %s (%s) that has a model of that name: %s",
    async (vendor, key, _which, listed) => {
      env = { ...env, [key]: "placeholder" };
      save({ backend: vendor });
      const profile = VENDOR_PROFILES[vendor];
      const model = listed ?? profile.defaultModel;
      expect((await launch(["--model", model])).sent).toBe(
        `llama.test ${model.slice("meta-llama/".length)}`,
      );
      // With the vendor beside it, or saved with it, the name is the vendor's.
      const there = `${new URL(profile.baseUrl!).host} ${model}`;
      expect((await launch(["--backend", vendor, "--model", model])).sent).toBe(there);
      save({ backend: vendor, model });
      expect((await launch([])).sent).toBe(there);
    },
  );

  it("over a saved gateway", () => {
    for (const backend of ["gateway", "omega"])
      expect(addedProviderModelArgs(["--model", "alpha/small"], env, { backend }), backend).toEqual(
        ["--model", "small", "--backend", "alpha"],
      );
  });

  it("--model=<name> is changed in its own place", () => {
    expect(addedProviderModelArgs(["--port", "80", "--model=alpha/other"], env)).toEqual([
      "--port",
      "80",
      "--model=other",
      "--backend",
      "alpha",
    ]);
  });

  it("reads the same name where a place takes it on its own", () => {
    expect(addedProviderModel("alpha:vendor/large:free", env)).toEqual({
      backend: "alpha",
      model: "vendor/large:free",
    });
    expect(addedProviderModel("openai:gpt-5-mini", env)).toBeUndefined();
  });

  it("leaves a vendor of Omega's, an unknown prefix and an incomplete name alone", () => {
    for (const model of [
      "openai/gpt-5-mini",
      "openai:gpt-5-mini",
      "nobody/small",
      "qwen2.5:3b",
      "small",
      "alpha/",
      "/small",
    ]) {
      const args = ["--model", model];
      expect(addedProviderModelArgs(args, env), model).toBe(args);
    }
  });

  it("a provider with no models yet is still the provider named, never part of a model id", () => {
    expect(addedProviderModelArgs(["--model", "empty/m1"], env)).toEqual([
      "--model",
      "m1",
      "--backend",
      "empty",
    ]);
    save({ backend: "beta" });
    expect(addedProviderModelArgs(["--model", "empty/m1"], env, { backend: "beta" })).toEqual([
      "--model",
      "m1",
      "--backend",
      "empty",
    ]);
  });

  it("a project file's provider counts only in a trusted directory, once it is confirmed", () => {
    writeFileSync(
      path.join(project, ".omega", "models.json"),
      JSON.stringify({
        version: 1,
        // It asks for a key, so trust in the directory alone does not cover it.
        providers: { fromrepo: { baseUrl: "https://repo.test/v1", auth: { env: "FROMREPO_KEY" } } },
        models: [{ id: "m", provider: "fromrepo" }],
      }),
    );
    resetModelRegistryCache();
    env = { ...env, FROMREPO_KEY: "placeholder" };
    const args = ["--model", "fromrepo/m"];
    expect(addedProviderModelArgs(args, env)).toBe(args);
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "added-provider",
      env,
    });
    resetModelRegistryCache();
    const own = Object.keys(HOSTS).filter((id) => id !== "empty");
    expect(addedProviderModelArgs(args, env)).toBe(args);
    expect(addedProviderChoices("m", env)).toEqual({ ids: own, listsModel: false });
    confirmProjectProviders({
      workspaceRoot: project,
      entries: projectProviderEntries(project, env),
      save: true,
      env,
    });
    resetModelRegistryCache();
    expect(addedProviderChoices("m", env)).toEqual({ ids: ["fromrepo"], listsModel: true });
    expect(addedProviderModelArgs(args, env)).toEqual(["--model", "m", "--backend", "fromrepo"]);
  });
});

describe("a model whose own id starts with the provider's id", () => {
  const OWN = "moonshotai/Kimi-K2-Thinking";
  const kept = { sent: `moonshotai.test ${OWN}`, header: OWN };

  // `models` is optional in providers.json, so the default is the one model this provider lists.
  const addMoonshot = (more: Record<string, unknown> = {}) => {
    env = { ...env, MOONSHOT_TEST_KEY: "placeholder" };
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "moonshotai",
            kind: "openai-compatible",
            baseUrl: "https://moonshotai.test/v1",
            apiKeyEnv: "MOONSHOT_TEST_KEY",
            defaultModel: "moonshotai/Kimi-K2",
            ...more,
          },
        ],
      }),
    );
  };

  /** The launch as the line chat makes it, and as the full-screen chat does: with the config applied once before. */
  const launchBoth = async (args: readonly string[]) => {
    const line = await launch(args);
    const applied = augmentArgsWithConfig(args, loadChatConfig(project, env), env);
    expect(await launch(applied), "full-screen").toEqual(line);
    return line;
  };

  it("is sent as saved, and is the model the header shows", async () => {
    addMoonshot();
    save({ backend: "moonshotai", model: OWN });
    expect(await launchBoth([])).toEqual(kept);
    expect(await launchBoth(["--model", OWN])).toEqual(kept);
    expect(await launchBoth(["--backend", "moonshotai"])).toEqual(kept);
  });

  it("is sent by the resume command of a session that ran it", async () => {
    addMoonshot();
    save({ backend: "moonshotai", model: OWN });
    const cfgArgs = augmentArgsWithConfig([], loadChatConfig(project, env), env);
    const { resume } = oneShotFailureContext(cfgArgs, OWN, "s1", "s1");
    expect(resume).toBe(`omega chat --session s1 --backend moonshotai --model ${OWN}`);
    rmSync(path.join(project, ".omega", "chat.config.json"));
    expect(await launchBoth(resume!.split(" ").slice(2))).toEqual(kept);
  });

  it("is kept when the provider lists it, with no backend beside it too", async () => {
    addMoonshot();
    const listed = "moonshotai/Kimi-K2";
    const whole = { sent: `moonshotai.test ${listed}`, header: listed };
    expect(await launchBoth(["--model", listed])).toEqual(whole);
    for (const backend of ["moonshotai", "beta"]) {
      save({ backend });
      expect(await launchBoth(["--model", listed]), backend).toEqual(whole);
    }
  });

  it.each([
    ["alpha/alpha/unlisted", "alpha/unlisted"],
    ["alpha:alpha/unlisted", "alpha/unlisted"],
    ["alpha/alpha/alpha/small", "alpha/alpha/small"],
    ["alpha/alpha/small", "alpha/small"],
  ])("--model %s takes one prefix off", async (typed, model) => {
    const expected = { sent: `alpha.test ${model}`, header: model };
    expect(await launchBoth(["--model", typed])).toEqual(expected);
    for (const backend of ["alpha", "beta"]) {
      save({ backend, model: "small" });
      expect(await launchBoth(["--model", typed]), backend).toEqual(expected);
    }
  });
});

describe("a --model with no backend, when providers were added", () => {
  it("names the ones that list the model and a command that works", async () => {
    const { refused, card } = await launch(["--model", "small"]);
    expect(refused).toBe("--model small names no backend, and none is selected");
    expect(card).toEqual([
      "next: start again with --backend alpha --model small",
      "listed by: alpha, beta",
    ]);
    expect((await launch(["--backend", "alpha", "--model", "small"])).sent).toBe(
      "alpha.test small",
    );
  });

  it("goes to the only one that lists the model, and the start says so", async () => {
    expect(await launch(["--model", "own"])).toEqual({ sent: "llama.test own", header: "own" });
    const started = await resolveChatStartupRuntime(["--model", "own"], {
      env,
      workspace: project,
      isTty: false,
    });
    expect(started.ok && started.runtime.payerLine).toBe(
      "meta-llama answers: no other provider set up here lists own. To use another one, start with --backend <provider>.",
    );
    save({ backend: "alpha" });
    expect((await launch(["--model", "own"])).sent).toBe("alpha.test own");
  });

  it("does so for every model in providers.json, not only for the default one", async () => {
    const older = (id: string) => ({
      id,
      label: id,
      kind: "openai-compatible",
      baseUrl: `https://${id}.test/v1`,
      apiKeyEnv: "OLDER_KEY",
      defaultModel: "first",
      models: ["first", "listed"],
    });
    const write = (...ids: string[]) =>
      writeFileSync(
        path.join(home, "providers.json"),
        JSON.stringify({ providers: ids.map(older) }),
      );
    env.OLDER_KEY = "fixture";
    write("older");
    for (const model of ["first", "listed"])
      expect((await launch(["--model", model])).sent).toBe(`older.test ${model}`);
    write("older", "oldest");
    for (const model of ["first", "listed"])
      expect((await launch(["--model", model])).card?.at(-1)).toBe("listed by: older, oldest");
  });

  it("names every added provider when none lists it, and never a prefix on a prefix", async () => {
    const { refused, card } = await launch(["--model", "alpah/small"]);
    expect(refused).toBe("--model alpah/small names no backend, and none is selected");
    expect(card?.at(-1)).toBe("you added: alpha, beta, proxy, meta-llama");
    expect(JSON.stringify(card)).not.toMatch(/<vendor>|none is configured/u);
  });
});

describe.each([
  ["local", "echo"],
  ["claude", "anthropic"],
])("a provider added as %s, which is also a name of %s", (id, own) => {
  const save = (...ids: string[]) => {
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        version: 1,
        providers: Object.fromEntries(
          ids.map((name) => [name, { baseUrl: `https://${name}.test/v1`, auth: { none: true } }]),
        ),
        models: ids.map((provider) => ({ id: "small", provider })),
      }),
    );
    resetModelRegistryCache();
  };

  it("is not in a hint that ends in a --backend command", async () => {
    save(id);
    expect(addedProviderChoices("small", env)).toBeUndefined();
    const alone = await launch(["--model", "small"]);
    expect(alone.refused).toContain("--model small names no backend");
    expect(JSON.stringify(alone)).not.toContain(id);
    save(id, "zed");
    expect((await launch(["--model", "small"])).sent).toBe("zed.test small");
    save(id, "zed", "last");
    expect((await launch(["--model", "small"])).card).toEqual([
      "next: start again with --backend zed --model small",
      "listed by: zed, last",
    ]);
  });

  it("is told apart from the backend a chat starts on", () => {
    save(id, "zed");
    expect(addedProviderNotStarted(id.toUpperCase(), env)).toContain(
      `provider ${id} is not in use: "${id}" is also a name of Omega's own backend ${own}`,
    );
    expect(addedProviderNotStarted("zed", env)).toBeUndefined();
    save("zed");
    expect(addedProviderNotStarted(id, env)).toBeUndefined();
  });
});

describe("a launch that names no backend and no model, when providers were added", () => {
  const start = (args: readonly string[], more: Record<string, unknown> = {}) =>
    resolveChatStartupRuntime(
      args,
      { env, workspace: project, isTty: false, ...more },
      { keylessScriptRefusal: true },
    );

  it.each([
    ["a message as an argument", [], { oneShot: true }],
    ["--json", ["--json"], {}],
  ] as const)(
    "%s is refused with the provider and the command that uses it, not with omega login",
    async (_name, args, more) => {
      const started = await start(args, more);
      if (started.ok) throw new Error("expected a refusal");
      const detail = started.context.guidance?.detail ?? "";
      expect(isKeylessFallbackRefusal(detail)).toBe(true);
      expect(detail).toBe(
        "No backend was selected, so this non-interactive run was not sent. You added providers (alpha, beta, proxy, meta-llama): run `omega chat --backend alpha` to use the first.",
      );
    },
  );

  it("the offline echo names it too, and one provider is named on its own", async () => {
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        version: 1,
        providers: { alpha: { baseUrl: HOSTS.alpha, auth: { none: true } } },
        models: [{ id: "small", provider: "alpha" }],
      }),
    );
    resetModelRegistryCache();
    const started = await start([]);
    if (!started.ok) throw new Error(started.message);
    const reply = await started.runtime.provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    } as unknown as ModelRequest);
    expect(reply.content).toBe(
      "Using offline echo (no --backend given). You added the provider alpha: run `omega chat --backend alpha` to use it.\nEcho: hi",
    );
  });

  it("--model auto says which --backend to add, and that command starts", async () => {
    expect(await launch(["--model", "auto"])).toEqual({
      refused: "--model auto names no backend, and none is selected",
      card: [
        "next: start again with --backend alpha --model auto",
        "you added: alpha, beta, proxy, meta-llama",
      ],
    });
    expect(await launch(["--backend", "alpha", "--model", "auto"])).toMatchObject({
      sent: "alpha.test small",
    });
  });

  it("a key stored with omega login is used, and the added providers are not", async () => {
    await profileConnectStore(env).setCredential({
      vendor: "groq",
      authMode: "apiKey",
      secret: new RedactedSecret("placeholder", "groq-apiKey"),
      source: "manual",
    });
    const started = await start(["--json"]);
    if (!started.ok) throw new Error(started.actionable.summary);
    expect(started.runtime.model).toBe(VENDOR_PROFILES.groq.defaultModel);
  });
});
