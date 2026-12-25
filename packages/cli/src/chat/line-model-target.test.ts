import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  argsWithNamedProvider,
  canLeaveRoute,
  lineModelTarget,
  typedOverSignIn,
} from "./line-model-target.js";
import { leftPayerLine, savedPayer, typedOverSignInLine } from "./saved-payer.js";
import type { TuiModelOption } from "./tui/types.js";
import { withProviderCredential } from "../connect/provider-credential.js";
import { valueAfter } from "./utils.js";

/** A provider that sends a key of `vendor` from the environment, a sign-in, or none: a local server, the gateway's one key. */
const sending = (vendor: string, authMode?: "apiKey" | "oauth"): ModelProvider =>
  withProviderCredential(
    {} as ModelProvider,
    authMode && { vendor, source: "env", authMode, held: async () => true },
  );

const LISTS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["claude-opus-5-5"],
  openai: ["gpt-5.5", "gpt-4o", "text-embedding-3-large"],
  "openai-chatgpt": ["gpt-5.6-terra"],
  google: ["gemini-3-pro"],
  groq: ["openai/gpt-oss-120b"],
  openrouter: ["openai/gpt-4o", "anthropic/claude-sonnet-4.5"],
  "github-copilot": ["gpt-4o"],
  huggingface: ["Qwen/new"],
  mistral: ["mistral-large-latest"],
  ollama: ["llama3.3"],
  mine: ["small-local", "gpt-4o", "auto"],
};
const option = (vendor: string, configured = true): TuiModelOption => ({
  vendor,
  label: vendor,
  defaultModel: LISTS[vendor]![0]!,
  configured,
});
const options = [
  option("anthropic"),
  option("openai"),
  option("openai-chatgpt"),
  option("google", false),
  option("groq"),
  option("openrouter"),
  option("github-copilot", false),
  option("huggingface", false),
  option("mistral"),
  option("ollama", false),
  option("mine"),
];
const vendorModels = (row: TuiModelOption): readonly string[] => LISTS[row.vendor] ?? [];
const target = (typed: string, active: string | undefined, env: NodeJS.ProcessEnv = {}) =>
  lineModelTarget(typed, active, { env, options, vendorModels });
/** The same for a chat that was on these routes before, `<provider>=<model>`, the last one at the end. */
const after = (was: readonly string[], typed: string, active = "google", rows = options) =>
  lineModelTarget(typed, active, {
    env: {},
    options: rows,
    vendorModels,
    used: was.map((route) => ({ vendor: route.split("=")[0]!, model: route.split("=")[1]! })),
  });
/** The same person without a ChatGPT sign-in. */
const withoutAccount = options.map((row) =>
  row.vendor === "openai-chatgpt" ? option(row.vendor, false) : row,
);

describe("the provider a typed line-mode /model names", () => {
  it("moves to the named provider, with the model or its default", () => {
    expect(target("openai/gpt-5.5", "anthropic")).toEqual({ vendor: "openai", model: "gpt-5.5" });
    expect(target("mine:small-local", "anthropic")).toEqual({
      vendor: "mine",
      model: "small-local",
    });
    expect(target("groq/openai/gpt-oss-120b", "anthropic")).toEqual({
      vendor: "groq",
      model: "openai/gpt-oss-120b",
    });
    expect(target("anthropic", "openai")).toEqual({
      vendor: "anthropic",
      model: "claude-opus-5-5",
    });
    // Not set up yet: the switch itself then says what is missing.
    expect(target("google/gemini-3-pro", "openai")).toEqual({
      vendor: "google",
      model: "gemini-3-pro",
    });
    expect(target("openai/gpt-5.5", undefined)).toEqual({ vendor: "openai", model: "gpt-5.5" });
  });

  it("finds the provider of an id that only another one lists", () => {
    expect(
      lineModelTarget("gpt-5.5", "anthropic", { env: {}, options: withoutAccount, vendorModels }),
    ).toEqual({ vendor: "openai", model: "gpt-5.5" });
    expect(target("claude-opus-5-5", "openai")).toEqual({
      vendor: "anthropic",
      model: "claude-opus-5-5",
    });
    expect(target("gemini-3-pro", "openai")).toBeUndefined();
  });

  it("stays when the session's own provider lists the id, or nobody does", () => {
    expect(target("openai/gpt-oss-120b", "groq")).toBeUndefined();
    expect(target("openai/gpt-4o", "openrouter")).toBeUndefined();
    expect(target("openai/some-new-model", "openrouter")).toBeUndefined();
    // An aggregator serves makers and ids this install does not list.
    expect(target("google/gemini-3-pro", "openrouter")).toBeUndefined();
    expect(target("claude-opus-5-5", "openrouter")).toBeUndefined();
    expect(target("mine/small-local", "mine")).toEqual({ vendor: "mine", model: "small-local" });
    expect(target("mine/new-id", "mine")).toBeUndefined();
    expect(target("mine/small-local", "openrouter")).toEqual({
      vendor: "mine",
      model: "small-local",
    });
    expect(target("anthropic", "openrouter")).toEqual({
      vendor: "anthropic",
      model: "claude-opus-5-5",
    });
    expect(target("gpt-4o", "mine")).toBeUndefined();
    // The provider's own name in front goes: OpenAI has no model called `openai/gpt-4o`.
    expect(target("anthropic/claude-new", "anthropic")).toEqual({
      vendor: "anthropic",
      model: "claude-new",
    });
    expect(target("groq/new-model", "groq")).toEqual({ vendor: "groq", model: "new-model" });
    expect(target("claude-new", "anthropic")).toBeUndefined();
    expect(target("acme/some-model", "anthropic")).toBeUndefined();
  });

  it("never swaps a ChatGPT account for the OpenAI API key unless OpenAI is named alone", () => {
    for (const typed of [
      "gpt-4o",
      "gpt-5.5",
      "gpt-5.3-codex",
      "text-embedding-3-large",
      "codex",
      "gpt",
      "GPT",
    ])
      expect(target(typed, "openai-chatgpt"), typed).toBeUndefined();
    for (const typed of ["openai/gpt-5.5", "openai:gpt-5.5", "OpenAI/gpt-5.5", "codex/gpt-5.5"])
      expect(target(typed, "openai-chatgpt"), typed).toEqual({
        vendor: "openai-chatgpt",
        model: "gpt-5.5",
      });
    expect(target("gpt-5.6-terra", "openai")).toBeUndefined();
    expect(target("openai", "openai-chatgpt")).toEqual({ vendor: "openai", model: "gpt-5.5" });
    expect(target("claude-opus-5-5", "openai-chatgpt")).toEqual({
      vendor: "anthropic",
      model: "claude-opus-5-5",
    });
  });

  it("asks a ChatGPT sign-in, not the billed key, from another provider too", () => {
    const from = (typed: string, rows = options) => after([], typed, "google", rows);
    const account = ["openai=gpt-5.5", "openai-chatgpt=gpt-5.6-terra", "groq=openai/gpt-oss-120b"];
    const key = ["chatgpt-subscription=gpt-5.6-terra", "codex=gpt-4o"];
    for (const typed of ["gpt-5.5", "gpt-4o", "text-embedding-3-large"])
      expect(from(typed), typed).toEqual({ vendor: "openai-chatgpt", model: typed });
    for (const typed of ["codex", "gpt", "GPT"])
      expect(from(typed), typed).toEqual({ vendor: "openai-chatgpt", model: "gpt-5.6-terra" });
    // The key's provider named: the key, unless this chat came from the account.
    expect(from("openai/gpt-5.5")).toEqual({ vendor: "openai", model: "gpt-5.5" });
    for (const typed of ["openai/gpt-5.5", "gpt-5.5", "gpt-4o"])
      expect(after(account, typed), typed).toEqual({
        vendor: "openai-chatgpt",
        model: typed.replace("openai/", ""),
      });
    expect(after(account, "openai")).toEqual({ vendor: "openai", model: "gpt-5.5" });
    // After `/model openai` the chat goes on with the key it was told to use.
    for (const typed of ["openai/gpt-5.5", "gpt-5.5", "gpt-4o"])
      expect(after(key, typed), typed).toEqual({
        vendor: "openai",
        model: typed.replace("openai/", ""),
      });
    // Signed out of the account meanwhile: the switch then says so, and nothing is billed to the key.
    expect(after(account, "gpt-5.5", "google", withoutAccount)?.vendor).toBe("openai-chatgpt");
    // A sign-in stored for `openai` itself is a ChatGPT account too, and without one the key answers.
    const signedIn = options.map((row) =>
      row.vendor === "openai" ? { ...row, authMode: "oauth" as const } : row,
    );
    expect(from("gpt-5.5", signedIn)?.vendor).toBe("openai");
    expect(from("gpt-5.5", withoutAccount)?.vendor).toBe("openai");
  });

  it("takes codex, gpt and claude as a model on a route that serves many makers' models", () => {
    for (const active of ["github-copilot", "openrouter", "vertex"])
      for (const typed of ["claude", "gpt", "codex", "gemini"])
        expect(target(typed, active), `${typed} on ${active}`).toBeUndefined();
    expect(target("claude", "openai")).toEqual({ vendor: "anthropic", model: "claude-opus-5-5" });
    expect(target("mistral", "github-copilot")?.vendor).toBe("mistral");
  });

  it("brings a chat that left GitHub Copilot back to it, not to a paid key", () => {
    // `gpt-4o` is in Copilot's list, `claude-opus-5-5` is only what this chat asked there.
    const was = ["github-copilot=gpt-4o", "github-copilot=claude-opus-5-5"];
    for (const typed of ["gpt-4o", "GPT-4o", "claude-opus-5-5"])
      expect(after(was, typed), typed).toEqual({ vendor: "github-copilot", model: typed });
    expect(after(was, "claude")).toEqual({ vendor: "github-copilot", model: "claude-opus-5-5" });
    expect(after(was, "gpt")).toEqual({ vendor: "github-copilot", model: "gpt-4o" });
    expect(after([...was, "anthropic=claude-opus-5-5"], "gpt-4o")?.vendor).toBe("github-copilot");
    // The provider's own name, and an id of the provider in use, still count.
    expect(after(was, "openai/gpt-4o")).toEqual({ vendor: "openai", model: "gpt-4o" });
    expect(after(was, "anthropic")?.vendor).toBe("anthropic");
    expect(after(was, "gpt-4o", "openai")).toBeUndefined();
    // Moved to the key by name since then: the key.
    expect(after([...was, "openai=gpt-5.5"], "gpt-4o")?.vendor).toBe("openai");
  });

  it("brings a chat back to GitHub Copilot for a model Omega does not list there", () => {
    const was = ["github-copilot=gpt-4o"];
    // Listed by a provider with a key, by one without, by nobody, and in Copilot's own spelling.
    for (const typed of ["gpt-5.5", "GPT-5.5", "claude-opus-5-5", "gpt-4.1", "claude-sonnet-4.5"])
      expect(after(was, typed), typed).toEqual({ vendor: "github-copilot", model: typed });
    expect(after(["openai=gpt-5.5", ...was], "gpt-5.5")?.vendor).toBe("github-copilot");
    // Not for a model of the provider in use, one Copilot does not serve, or a provider named since then.
    expect(after(was, "gemini-new")).toBeUndefined();
    expect(after(was, "claude-new", "anthropic")).toBeUndefined();
    expect(after(was, "gpt-new", "openai")).toBeUndefined();
    expect(after(was, "gpt-oss-120b")).toBeUndefined();
    expect(after(was, "mistral-large-latest")?.vendor).toBe("mistral");
    expect(after(was, "openai/gpt-5.5")?.vendor).toBe("openai");
    expect(after([...was, "openai=gpt-4o"], "gpt-5.5")?.vendor).toBe("openai");
    expect(after([], "claude-opus-5-5")?.vendor).toBe("anthropic");
  });

  it("reads gpt as OpenAI's default model when the chat asked a one-maker provider before", () => {
    expect(after(["openai=gpt-4o"], "gpt")).toEqual({ vendor: "openai", model: "gpt-5.5" });
    expect(after(["groq=openai/gpt-oss-120b"], "gpt")?.vendor).toBe("openai-chatgpt");
  });

  it("goes back for the exact id a chat asked before, also one that starts with a maker's name", () => {
    for (const [route, id] of [
      ["openrouter", "openai/gpt-4o"],
      ["groq", "openai/gpt-oss-120b"],
      ["mine", "openai/gpt-5.5"],
      ["openrouter", "acme/some-model"],
    ] as const)
      expect(after([`${route}=${id}`], id), id).toEqual({ vendor: route, model: id });
    // Typed on OpenAI itself it is OpenAI's.
    expect(after(["openrouter=openai/gpt-4o"], "openai/gpt-4o", "openai")).toEqual({
      vendor: "openai",
      model: "gpt-4o",
    });
    // Started with `--model openai/gpt-4o`: OpenAI knows it as gpt-4o.
    expect(after(["openai=openai/gpt-4o"], "openai/gpt-4o")).toEqual({
      vendor: "openai",
      model: "gpt-4o",
    });
    // On a list there but not asked: the maker that the id names.
    expect(after(["openrouter=anthropic/claude-sonnet-4.5"], "openai/gpt-4o")?.vendor).toBe(
      "openai",
    );
    // Another id of the maker goes to the maker; one that names no provider goes to the list it was in.
    expect(after(["openrouter=openai/gpt-4o"], "openai/gpt-5.5")?.vendor).toBe("openai");
    expect(after(["huggingface=x/y"], "Qwen/new")).toEqual({
      vendor: "huggingface",
      model: "Qwen/new",
    });
  });

  it("goes back to the provider a chat came from by its name, also from a route that keeps other names", () => {
    const proxy = { OPENAI_BASE_URL: "http://localhost:4000/v1" };
    const used = [
      { vendor: "anthropic", model: "claude-opus-5-5" },
      { vendor: "mistral", model: "mistral-large-latest" },
    ];
    for (const [active, env] of [
      ["mine", {}],
      ["ollama", {}],
      ["openai", proxy],
    ] as const) {
      const typed = (name: string) =>
        lineModelTarget(name, active, { env, options, vendorModels, used });
      expect(typed("anthropic"), active).toEqual({ vendor: "anthropic", model: "claude-opus-5-5" });
      // Never there, a word for a model, a local model of that name, a maker's id: these stay.
      for (const name of ["groq", "claude", "mistral", "anthropic/claude-opus-5-5"])
        expect(typed(name), `${name} on ${active}`).toBeUndefined();
    }
  });

  it("never leaves a Claude Code sign-in, or a route that can not be bound again", () => {
    for (const route of ["claude-code", "futureagi/gateway", "openai/codex", "gateway/sign-in"])
      expect(canLeaveRoute(route), route).toBe(false);
    for (const route of ["openai-chatgpt", "github-copilot", "gateway", "ollama", "mine"])
      expect(canLeaveRoute(route), route).toBe(true);
    expect(canLeaveRoute(undefined)).toBe(false);
  });

  it("reads a provider's name alone as a model on a local server, your own provider and a proxy", () => {
    for (const active of ["ollama", "mine"])
      for (const typed of ["mistral", "mistral:7b", "anthropic", "gpt-5.5"])
        expect(target(typed, active)).toBeUndefined();
    expect(target("mistral", "openai", { OPENAI_BASE_URL: "http://localhost:4000/v1" })).toBe(
      undefined,
    );
    expect(target("mistral", "anthropic", { ANTHROPIC_BASE_URL: "http://localhost:4000" })).toBe(
      undefined,
    );
    expect(target("mistral", "openai")).toEqual({
      vendor: "mistral",
      model: "mistral-large-latest",
    });
  });

  it("keeps every maker's id on a provider of your own, also one the maker lists and has a key for", () => {
    for (const typed of ["openai/gpt-5.5", "openai:gpt-5.5", "anthropic/claude-opus-5-5"])
      expect(target(typed, "mine"), typed).toBeUndefined();
  });

  it("stays on a proxy whatever name the project saved its provider under", () => {
    const openAi = { OPENAI_BASE_URL: "http://localhost:4000/v1" };
    const anthropic = { ANTHROPIC_BASE_URL: "http://localhost:4000" };
    for (const [saved, env] of [
      ["openai", openAi],
      ["codex", openAi],
      ["gpt", openAi],
      ["GPT", openAi],
      ["anthropic", anthropic],
      ["claude", anthropic],
      ["Claude", anthropic],
    ] as const)
      for (const typed of ["mistral", "mistral/mistral-large-latest", "groq", "mine/small-local"])
        expect(target(typed, saved, env), `${typed} on ${saved}`).toBeUndefined();
    // Without the address the same names move, one provider's address says nothing about the other, and a ChatGPT sign-in uses none.
    for (const [saved, env] of [
      ["codex", anthropic],
      ["gpt", {}],
      ["claude", openAi],
      ["openai-chatgpt", openAi],
      ["chatgpt-subscription", { ...openAi, OPENAI_API_KEY: "fixture" }],
    ] as const)
      expect(target("mistral", saved, env)?.vendor, saved).toBe("mistral");
  });

  it("stays on a gateway and on Azure for a provider's name alone", () => {
    for (const saved of ["gateway", "azure", "azure-openai"])
      for (const typed of ["mistral", "openai", "openai/gpt-5.5"])
        expect(target(typed, saved), `${typed} on ${saved}`).toBeUndefined();
  });

  it("stays on a gateway and on a proxy with ids of its own", () => {
    expect(target("openai/gpt-5.5", "agentcc")).toBeUndefined();
    expect(target("google/gemini-3-pro", "vertex")).toBeUndefined();
    expect(
      target("anthropic/claude-opus-5-5", "openai", {
        OPENAI_BASE_URL: "http://localhost:4000/v1",
      }),
    ).toBeUndefined();
    expect(
      target("openai/gpt-5.5", "anthropic", { ANTHROPIC_BASE_URL: "http://localhost:4000" }),
    ).toBeUndefined();
  });
});

describe("--model <provider>/<model> over a saved backend", () => {
  const launch = (args: readonly string[], saved?: string, env: NodeJS.ProcessEnv = {}) =>
    argsWithNamedProvider(args, saved, { env, options, vendorModels });

  it("asks a ChatGPT sign-in for an OpenAI model, not the billed key", () => {
    const account = (model: string) => ["--model", model, "--backend", "openai-chatgpt"];
    expect(launch(["--model", "gpt-5.5"], "anthropic")).toEqual(account("gpt-5.5"));
    expect(launch(["--model", "codex"], "anthropic")).toEqual(account("gpt-5.6-terra"));
    for (const saved of ["openai-chatgpt", "chatgpt-subscription"])
      expect(launch(["--model", "openai/gpt-5.5"], saved)).toEqual(account("gpt-5.5"));
    expect(launch(["--model", "openai"], "openai-chatgpt")).toEqual([
      "--model",
      "gpt-5.5",
      "--backend",
      "openai",
    ]);
  });

  it("goes to your own provider for an id alone that only it lists, and says who answers", () => {
    const args = ["--model", "small-local", "--json"];
    expect(launch(args)).toEqual([...args, "--backend", "mine"]);
    const typed = typedOverSignIn(args, undefined, { env: {}, options, vendorModels })!;
    const line = (key?: "apiKey") => typedOverSignInLine(typed, sending("mine", key), "mine", {});
    expect(line("apiKey")).toBe(
      "mine answers and is paid with its own key: no other provider set up here lists small-local. To use another one, start with --backend <provider>.",
    );
    expect(line()).toMatch(/^mine answers: no other provider set up here lists small-local\./u);
  });

  it("goes nowhere for an id alone when more than one provider lists it, or none that is set up", () => {
    const start = (model: string, ...rows: readonly TuiModelOption[]) => {
      const args = ["--model", model];
      const input = { env: {}, options: rows, vendorModels };
      const went = argsWithNamedProvider(args, undefined, input);
      expect(typedOverSignIn(args, undefined, input) !== undefined).toBe(went !== args);
      return valueAfter(went, "--backend");
    };
    const second = { ...option("mine"), vendor: "second" };
    const claude = { ...option("mine"), vendor: "claude" };
    expect(start("small-local", option("mine"), second)).toBeUndefined();
    expect(start("small-local", option("mine"), { ...second, configured: false })).toBe("mine");
    expect(start("small-local", option("mine", false))).toBeUndefined();
    // OpenAI lists it too, and it has a key here: who should be paid?
    expect(start("gpt-4o", option("openai"), option("mine"))).toBeUndefined();
    expect(start("gpt-4o", option("openai", false), option("mine"))).toBe("mine");
    // `claude` means Anthropic to a chat, so that provider is no choice.
    expect(start("small-local", claude)).toBeUndefined();
    expect(start("small-local", claude, second)).toBe("second");
    expect(start("auto", option("mine"))).toBeUndefined();
    expect(start("nobody-has-it", option("mine"))).toBeUndefined();
  });

  it("does not leave the gateway for an id your own provider lists too", () => {
    const args = ["--model", "small-local"];
    expect(launch(args, undefined, { OMEGA_CHAT_LIVE: "1" })).toBe(args);
    const home = mkdtempSync(path.join(tmpdir(), "omega-line-model-"));
    try {
      const signIn = { version: 1, gatewayUrl: "http://127.0.0.1:4100", accessToken: "fixture" };
      writeFileSync(path.join(home, "auth.json"), JSON.stringify(signIn));
      expect(launch(args, undefined, { OMEGA_HOME: home })).toBe(args);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("goes to the provider that was named", () => {
    expect(launch(["--model", "google/gemini-3-pro", "--json"], "openai")).toEqual([
      "--model",
      "gemini-3-pro",
      "--json",
      "--backend",
      "google",
    ]);
    expect(launch(["--model", "claude-opus-5-5"], "openai")).toEqual([
      "--model",
      "claude-opus-5-5",
      "--backend",
      "anthropic",
    ]);
    expect(launch(["--model", "mine/small-local"])).toEqual([
      "--model",
      "small-local",
      "--backend",
      "mine",
    ]);
  });

  describe("who pays when another maker is named", () => {
    let home = "";
    beforeEach(() => {
      home = mkdtempSync(path.join(tmpdir(), "omega-line-payer-"));
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));
    const store = (vendor: string, authMode: string) =>
      writeFileSync(
        path.join(home, "connect.json"),
        JSON.stringify({
          version: 1,
          credentials: {
            [vendor]: { vendor, authMode, secret: "fixture-secret", source: "login" },
          },
        }),
        { mode: 0o600 },
      );
    const google = ["--model", "google/gemini-3-pro"];
    const KEY = { GEMINI_API_KEY: "fixture-of-google" };
    const at = (args: readonly string[], saved: string, env: NodeJS.ProcessEnv = {}) =>
      launch(args, saved, { OMEGA_HOME: home, ...env });
    /** The line, for a provider that sends the credential of the vendor that the arguments name. */
    const line = (args: readonly string[], saved: string, env: NodeJS.ProcessEnv = {}) => {
      const all = { OMEGA_HOME: home, ...env };
      const typed = typedOverSignIn(args, saved, { env: all, options, vendorModels });
      const vendor = valueAfter(at(args, saved, env), "--backend") ?? saved;
      const keyless = vendor === "ollama" || savedPayer(vendor, all) === "gateway";
      const provider = sending(vendor, keyless ? undefined : "apiKey");
      return typed && typedOverSignInLine(typed, provider, vendor, all);
    };

    it("keeps a chat on the gateway's one key", () => {
      const gateway = {
        ...KEY,
        ANTHROPIC_API_KEY: "fixture",
        AGENTCC_API_KEY: ["sk", "agentcc", "fixture-of-a-key"].join("-"),
      };
      expect(at(google, "openai", gateway)).toBe(google);
      const claude = ["--model", "claude-opus-5-5"];
      expect(at(claude, "openai", gateway)).toBe(claude);
      expect(at(["--model", "mine/small-local"], "openai", gateway)).toContain("mine");
      expect(line(google, "openai", gateway)).toBeUndefined();
      store("openai", "apiKey");
      expect(at(google, "openai", gateway)).toContain("google");
      expect(line(google, "openai", gateway)).toBeUndefined();
    });

    it("says so when the gateway's one key pays in place of a key or sign-in of your own", () => {
      const ONE_KEY = { AGENTCC_API_KEY: ["sk", "agentcc", "fixture-of-a-key"].join("-") };
      const own = { ...ONE_KEY, OPENAI_API_KEY: "fixture" };
      const paid =
        "Google answers through the gateway and is paid with the key in AGENTCC_API_KEY, not with your";
      expect(at(google, "openai", own)).toContain("google");
      expect(line(google, "openai", own)).toBe(
        `${paid} OpenAI key. To stay on OpenAI, start without --model.`,
      );
      expect(
        line(["--model", "mistral/m"], "anthropic", { ...ONE_KEY, ANTHROPIC_API_KEY: "fixture" }),
      ).toMatch(/^Mistral answers through the gateway .* Anthropic key/u);
      const left = (from: string, to: string, env: NodeJS.ProcessEnv) =>
        leftPayerLine(from, to, "m", sending(to), { OMEGA_HOME: home, ...env });
      expect(left("openai", "google", own)).toBe(
        `${paid} OpenAI key. To stay on OpenAI, type /model openai to go back.`,
      );
      // Nobody else pays: the maker has a key, the gateway paid before, or the model runs on this machine.
      expect(line(google, "openai", { ...own, ...KEY })).toBeUndefined();
      expect(line(google, "openai", ONE_KEY)).toBeUndefined();
      expect(line(["--model", "ollama/llama3"], "openai", own)).toBeUndefined();
      expect(left("openai", "ollama", own)).toBeUndefined();
      expect(left("google", "mistral", ONE_KEY)).toBeUndefined();
      expect(left("openai", "openai", own)).toBeUndefined();
      store("openai-chatgpt", "oauth");
      expect(left("openai-chatgpt", "google", ONE_KEY)).toBe(
        `${paid} ChatGPT sign-in. To stay on ChatGPT, type /model openai-chatgpt to go back.`,
      );
      expect(line(google, "openai-chatgpt", ONE_KEY)).toContain(
        "This chat stays on your ChatGPT sign-in",
      );
    });

    it("says so when /model takes a ChatGPT sign-in to an OpenAI key", () => {
      store("openai-chatgpt", "oauth");
      const left = (from: string, to: string, env: NodeJS.ProcessEnv) =>
        leftPayerLine(
          from,
          to,
          "gpt-5.5",
          sending(to, env.OPENAI_API_KEY && to === "openai" ? "apiKey" : "oauth"),
          { OMEGA_HOME: home, ...env },
        );
      const key = { OPENAI_API_KEY: "fixture" };
      expect(left("openai-chatgpt", "openai", key)).toBe(
        "OpenAI answers and is paid with the key in OPENAI_API_KEY, not with your ChatGPT sign-in. To stay on the sign-in, type /model openai-chatgpt to go back.",
      );
      // A company rule put the key in place of the sign-in before: the chat leaves that key, not the sign-in.
      const to = sending("google", "apiKey"),
        all = { OMEGA_HOME: home, ...key, ...KEY };
      const google = (before: "apiKey" | "oauth") =>
        leftPayerLine("openai-chatgpt", "google", "m", to, all, sending("openai", before));
      expect(google("oauth")).toContain("not with your ChatGPT sign-in");
      expect(google("apiKey")).toBeUndefined();
      expect(left("openai-chatgpt", "openai", {})).toBeUndefined();
      expect(left("openai-chatgpt", "openai-chatgpt", key)).toBeUndefined();
      expect(left("openai", "openai-chatgpt", key)).toBeUndefined();
      store("openai", "oauth");
      expect(left("openai", "openai-chatgpt", {})).toBeUndefined();
      expect(left("openai-chatgpt", "openai", {})).toBeUndefined();
    });

    it.each(["openai", "openai-chatgpt"])(
      "leaves a ChatGPT sign-in saved as %s only for a maker with a key, and says who pays",
      (saved) => {
        store(saved, "oauth");
        expect(at(google, saved, KEY)).toContain("google");
        expect(line(google, saved, KEY)).toBe(
          "Google answers and is paid with the key in GEMINI_API_KEY, not with your ChatGPT sign-in. To stay on the sign-in, start without --model or name an OpenAI model.",
        );
        expect(at(google, saved)).toBe(google);
        expect(line(google, saved)).toContain("Add one with `omega login google --api-key`.");
        expect(
          line(["--model", "claude-opus-5-5"], saved, { ANTHROPIC_API_KEY: "fixture" }),
        ).toContain("ANTHROPIC_API_KEY");
        for (const model of [
          "gpt-5.5",
          "openai/gpt-5.5",
          "nobody-lists-this",
          "openai/gpt-oss-120b",
        ])
          expect(line(["--model", model], saved, KEY)).toBeUndefined();
        // A server on this computer needs no key: it answers, and no key is asked for.
        const local = ["--model", "ollama/llama3.3"];
        expect(at(local, saved)).toEqual(["--model", "llama3.3", "--backend", "ollama"]);
        expect(line(local, saved)).toBe(
          "Ollama answers, not your ChatGPT sign-in. To stay on the sign-in, start without --model or name an OpenAI model.",
        );
      },
    );

    it.each([
      // A sign-in saved as `openai` gives way to an address only with a key beside it; one saved as `openai-chatgpt` never does.
      ["openai", { OPENAI_API_KEY: "fixture" }, false],
      ["openai", {}, true],
      ["openai-chatgpt", { OPENAI_API_KEY: "fixture" }, true],
      ["openai-chatgpt", {}, true],
    ])(
      "goes where its line says for a sign-in saved as %s beside an address and %j",
      (saved, key, leaves) => {
        store(saved, "oauth");
        const env = { ...key, OPENAI_BASE_URL: "http://localhost:4000/v1" };
        expect(at(google, saved, { ...env, ...KEY }).includes("--backend")).toBe(leaves);
        expect(line(google, saved, { ...env, ...KEY })?.startsWith("Google answers")).toBe(
          leaves || undefined,
        );
        expect(at(google, saved, env)).toBe(google);
        expect(line(google, saved, env)?.startsWith("This chat stays on")).toBe(
          leaves || undefined,
        );
      },
    );
  });

  it("does not leave a proxy saved under another name of its provider", () => {
    const proxied = (model: string, saved: string, env: NodeJS.ProcessEnv) => {
      const args = ["--model", model];
      return (
        argsWithNamedProvider(args, saved, {
          env,
          options,
          vendorModels: (row) => LISTS[row.vendor] ?? [],
        }) === args
      );
    };
    for (const saved of ["openai", "codex", "gpt", "GPT"])
      for (const model of ["mistral", "claude-opus-5-5", "groq/openai/gpt-oss-120b"]) {
        expect(proxied(model, saved, { OPENAI_BASE_URL: "http://localhost:4000/v1" })).toBe(true);
        expect(proxied(model, saved, {})).toBe(false);
      }
    for (const saved of ["anthropic", "claude"])
      for (const model of ["mistral", "gpt-5.5", "groq/openai/gpt-oss-120b"]) {
        expect(proxied(model, saved, { ANTHROPIC_BASE_URL: "http://localhost:4000" })).toBe(true);
        expect(proxied(model, saved, {})).toBe(false);
      }
  });

  it("leaves every other launch as typed", () => {
    for (const [args, saved] of [
      [["--backend", "openrouter", "--model", "anthropic/claude-opus-5-5"], "openai"],
      [["--model", "openai/gpt-4o"], "openrouter"],
      [["--model", "openai/gpt-5.5"], "mine"],
      [["--model", "google/gemini-3-pro"], "openrouter"],
      [["--model", "gpt-4o"], "openai"],
      [["--model", "google/gemini-3-pro"], "claude-code"],
      [["--model", "claude-opus-5-5"], "claude-code"],
      [["--model", "auto"], "openai"],
      [["--model", "mine/new-id"], "mine"],
      [["--model", "mine:small-local"], "mine"],
      [["--model", "gpt-4o"], "openai-chatgpt"],
      [["--model", "codex"], "openai-chatgpt"],
      [["--model", "gpt"], "openai-chatgpt"],
      [["--model", "GPT"], "openai-chatgpt"],
      [["--model", "openai/gpt-new"], "openai"],
      [["--model", "anthropic/claude-new"], "claude"],
      [["--model", "mistral"], "ollama"],
      [["--model", "mistral"], "openrouter"],
      [["--model", "mistral"], "mine"],
      [["--model", "mine"], "ollama"],
      [["--model", "openai/gpt-5.5"], undefined],
      [["hello"], "openai"],
    ] as const)
      expect(launch(args, saved)).toBe(args);
  });
});
