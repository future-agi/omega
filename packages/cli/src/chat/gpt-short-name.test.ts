import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandBackendModelArgument } from "../chat-command/launch-args.js";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { evaluateChatManagedLaunchPolicy } from "./managed-launch-policy.js";
import { checkManagedModelPolicy } from "./managed-settings.js";
import { chatRequestedModel, formatChatModelLabel } from "./session-model-label.js";
import { resolveTypedModelTarget } from "./tui/model-query.js";

/** The managed settings of the machine; the file itself has to belong to root. */
const managed = vi.hoisted(() => ({
  models: undefined as { allowlist?: string[]; denylist?: string[] } | undefined,
}));
vi.mock("./managed-settings.js", async (original) => ({
  ...(await original<typeof import("./managed-settings.js")>()),
  loadManagedSettings: () => ({
    active: managed.models !== undefined,
    settings: managed.models === undefined ? {} : { models: managed.models },
    errors: [],
  }),
}));

const KEY_DEFAULT = "gpt-6.2-sol";
const SIGN_IN_DEFAULT = "gpt-6-luna";
const OWN_ADDRESS = { OPENAI_BASE_URL: "http://127.0.0.1:4000/v1" };

describe("the short names gpt, gpt-5 and gpt5", () => {
  let home: string;
  let sent: string[];
  let lines: string[];
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-gpt-short-name-"));
    sent = [];
    lines = [];
    managed.models = undefined;
  });
  afterEach(() => {
    managed.models = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  const signIn = () =>
    new OmegaConnectStore({ dir: home, env: { OMEGA_HOME: home } }).setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("test-token", "test"),
      source: "login",
      meta: { chatgptAccountId: "acct_test" },
    });

  /** Starts a chat with `flags`, sends one message and gives the model of every request and the one the chat shows. */
  const start = async (
    flags: readonly string[],
    env: Record<string, string> = { OPENAI_API_KEY: "test" },
    refused: readonly string[] = [],
  ) => {
    const args = expandBackendModelArgument(flags);
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      sent.push(`${new URL(String(input)).hostname} ${model}`);
      if (refused.includes(model))
        return Response.json(
          { error: { message: "no access", code: "model_not_found" } },
          { status: 404 },
        );
      const usage = { input_tokens: 1, output_tokens: 1 };
      const done = { type: "response.completed", response: { usage } };
      const delta = { type: "response.output_text.delta", delta: "hi" };
      return String(input).includes("chatgpt.com")
        ? new Response(
            `data: ${JSON.stringify(delta)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`,
            {
              headers: { "content-type": "text/event-stream" },
            },
          )
        : Response.json({
            id: "r",
            object: "response",
            status: "completed",
            model,
            output: [
              {
                type: "message",
                id: "i",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "hi", annotations: [] }],
              },
            ],
            usage,
          });
    }) as typeof globalThis.fetch;
    vi.stubGlobal("fetch", fetch);
    try {
      const resolved = await resolveChatBackend(
        { env: { HOME: home, OMEGA_HOME: home, ...env } as NodeJS.ProcessEnv, fetch },
        args,
        { onNotice: (line) => void lines.push(line) },
      );
      if (!resolved.ok) return resolved.message;
      await resolved.provider.generate({ messages: [{ role: "user", content: "hi" }] } as never);
      const typed = args[args.indexOf("--model") + 1];
      const requested = chatRequestedModel(typed, resolved.model!);
      return formatChatModelLabel(resolved.model!, requested?.name);
    } finally {
      vi.unstubAllGlobals();
    }
  };

  const colon = (name: string) => ["--model", `openai:${name}`];
  const slash = (name: string) => ["--model", `openai/${name}`];
  const flagged = (name: string) => ["--backend", "openai", "--model", name];

  it.each([
    ["openai:gpt", colon("gpt"), KEY_DEFAULT, "gpt"],
    ["--backend openai --model GPT", flagged("GPT"), KEY_DEFAULT, "GPT"],
    ["openai/gpt", slash("gpt"), KEY_DEFAULT, "openai/gpt"],
    ["--backend openai --model openai/gpt", flagged("openai/gpt"), KEY_DEFAULT, "openai/gpt"],
    ["openai:gpt-5", colon("gpt-5"), "gpt-5.5", "gpt-5"],
    ["openai:gpt5", colon("gpt5"), "gpt-5.5", "gpt5"],
    ["--backend openai --model gpt-5", flagged("gpt-5"), "gpt-5.5", "gpt-5"],
    ["--backend openai --model gpt5", flagged("gpt5"), "gpt-5.5", "gpt5"],
    ["openai/gpt5", slash("gpt5"), "gpt-5", "openai/gpt5"],
    ["openai/gpt-5", slash("gpt-5"), "gpt-5", undefined],
  ])("with a key, %s", async (_name, flags, model, from) => {
    expect(await start(flags)).toBe(from === undefined ? model : `${model} (from ${from})`);
    expect(sent).toEqual([`api.openai.com ${model}`]);
  });

  it("with a ChatGPT sign-in, gpt is that sign-in's default, and gpt-5 stays what it was", async () => {
    await signIn();
    for (const flags of [colon("gpt"), flagged("gpt"), slash("gpt")]) await start(flags, {});
    for (const flags of [colon("gpt-5"), flagged("gpt5")]) await start(flags, {});
    expect(sent.map((each) => each.split(" "))).toEqual([
      ...Array.from({ length: 3 }, () => ["chatgpt.com", SIGN_IN_DEFAULT]),
      ...Array.from({ length: 2 }, () => ["chatgpt.com", "gpt-5.5"]),
    ]);
  });

  it("at an address of one's own nothing changes", async () => {
    for (const flags of [
      colon("gpt"),
      flagged("gpt"),
      slash("gpt"),
      colon("gpt-5"),
      flagged("gpt5"),
    ])
      await start(flags, { OPENAI_API_KEY: "test", ...OWN_ADDRESS });
    expect(new Set(sent)).toEqual(new Set(["127.0.0.1 gpt-5.5"]));
  });

  it("gpt is never refused because the saved model list is older than the default", async () => {
    const openai = { id: "openai", models: { "gpt-5.5": { id: "gpt-5.5" } } };
    writeFileSync(
      path.join(home, "models-dev.json"),
      JSON.stringify({ fetchedAt: 1, api: { openai } }),
    );
    expect(await start(flagged("gpt"))).toBe(`${KEY_DEFAULT} (from gpt)`);
    expect(await start(flagged("gpt-9-typo"))).toContain('Unknown model "gpt-9-typo"');
  });

  it("goes on with the model gpt meant before, for an account that does not have the default", async () => {
    await start(colon("gpt"), undefined, [KEY_DEFAULT]);
    await start(colon("gpt"), undefined, [KEY_DEFAULT]);
    expect(sent.map((each) => each.split(" ")[1])).toEqual([KEY_DEFAULT, "gpt-5.5", "gpt-5.5"]);
    expect(lines).toEqual([
      `${KEY_DEFAULT} is not available to this ${VENDOR_PROFILES.openai.label} account; using gpt-5.5, which \`gpt\` meant before. To choose another: --model or /model`,
    ]);
    await expect(start(slash(KEY_DEFAULT), undefined, [KEY_DEFAULT])).rejects.toThrow("no access");
  });

  it("goes on with it when only that one is allowed by the company's rules", async () => {
    managed.models = { allowlist: ["gpt-5.5"] };
    await start(colon("gpt"));
    managed.models = { denylist: [KEY_DEFAULT] };
    await start(colon("gpt"));
    expect(new Set(sent)).toEqual(new Set(["api.openai.com gpt-5.5"]));
    managed.models = { denylist: ["gpt-5.5"] };
    await start(colon("gpt"));
    expect(sent.at(-1)).toBe(`api.openai.com ${KEY_DEFAULT}`);
  });

  it("reads --model=openai/gpt as well, for a caller that does not split it", async () => {
    const io = { env: { HOME: home, OMEGA_HOME: home, OPENAI_API_KEY: "test" } };
    for (const [name, model] of [
      ["gpt", KEY_DEFAULT],
      ["gpt5", "gpt-5"],
    ])
      expect(await resolveChatBackend(io, [`--model=openai/${name}`])).toMatchObject({ model });
  });

  it("a rule is read for the model that is sent", () => {
    const allowed = (rules: string[], model: string, typed = "gpt") =>
      checkManagedModelPolicy({ models: { allowlist: rules } }, model, "openai", typed).allowed;
    for (const model of [KEY_DEFAULT, SIGN_IN_DEFAULT, "gpt-5.5"]) {
      expect(allowed(["gpt"], model), model).toBe(true); // the short name itself is allowed
      expect(allowed([model], model), model).toBe(true);
      expect(allowed(["gpt-4o"], model), model).toBe(false);
      const denied = { models: { denylist: [model] } };
      expect(checkManagedModelPolicy(denied, model, "openai", "gpt").allowed, model).toBe(false);
    }
    expect(allowed(["gpt"], "gpt-4o"), "a model gpt never means").toBe(false);
    expect(allowed(["gpt-5"], "gpt-5.5", "gpt-5")).toBe(false);
  });

  it("the look at the rules before the start reads it that way too", () => {
    const starts = (rules: NonNullable<typeof managed.models>, args: string[]) => {
      managed.models = rules;
      const input = {
        args: expandBackendModelArgument(args),
        workspaceRoot: "/",
        env: {},
        preflightOnly: true,
      };
      return evaluateChatManagedLaunchPolicy(input).ok;
    };
    for (const args of [colon("gpt"), flagged("gpt"), slash("gpt")]) {
      for (const model of [KEY_DEFAULT, SIGN_IN_DEFAULT, "gpt-5.5"])
        expect(starts({ allowlist: [model] }, args), `${args.join(" ")} ${model}`).toBe(true);
      expect(starts({ allowlist: ["gpt-4o"] }, args)).toBe(false);
      expect(starts({ allowlist: [KEY_DEFAULT], denylist: ["gpt"] }, args)).toBe(false);
    }
    expect(starts({ denylist: ["gpt"] }, colon("gpt"))).toBe(false); // openai/gpt: once the model is known
    const opus = ["--backend", "anthropic", "--model", "opus"];
    expect(starts({ allowlist: [canonicalizeModelAlias("anthropic", "opus")] }, opus)).toBe(true);
    expect(starts({ allowlist: ["claude-haiku-*"] }, opus)).toBe(false);
  });

  it("another provider's openai/gpt is left alone", async () => {
    const key = { OPENROUTER_API_KEY: "test", OPENAI_API_KEY: "test" };
    await start(["--backend", "openrouter", "--model", "openai/gpt"], key).catch(() => undefined);
    expect(sent[0]).toBe("openrouter.ai openai/gpt");
  });

  it("/model gpt in the full screen leaves the model to the way in use", () => {
    const options = [
      { vendor: "openai", label: "OpenAI", defaultModel: SIGN_IN_DEFAULT, configured: true },
    ];
    const typed = (name: string) => resolveTypedModelTarget(name, options, () => [], "openai");
    expect(typed("gpt")).toEqual({ kind: "switch", vendor: "openai", modelId: "gpt" });
    expect(typed("gpt5")).toEqual({ kind: "switch", vendor: "openai", modelId: "gpt-5.5" });
  });
});
