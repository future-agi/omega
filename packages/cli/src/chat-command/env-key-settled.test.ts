/** What is told about a key in the environment before the first screen, held against the question itself, which looks everywhere. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { refuseEnvKey, rememberEnvKey } from "../chat/unnamed-model.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { envKeyToAsk } from "./env-key-question.js";
import { hasNothingToAsk } from "./env-key-settled.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-env-key-settled-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Place {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
}

function place(extra: NodeJS.ProcessEnv = {}): Place {
  const root = mkdtempSync(path.join(scratch, "case-"));
  const home = path.join(root, ".omega");
  mkdirSync(home);
  return { home, env: { HOME: root, OMEGA_HOME: home, OPENAI_API_KEY: "fake-env-key", ...extra } };
}

/** What it says, and what the question says for the same start. */
async function both(at: Place, args: readonly string[] = []) {
  const given = args.includes("--workspace")
    ? args
    : ["--workspace", path.dirname(at.home), ...args];
  return {
    isSettled: await hasNothingToAsk(given, at.env),
    asked: (await envKeyToAsk(given, { env: at.env }, true))?.envVar,
  };
}

const SETTLED = { isSettled: true, asked: undefined };
const ASKED = { isSettled: false, asked: "OPENAI_API_KEY" };

describe("a start that nobody is asked about a key", () => {
  it.each(["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GITHUB_TOKEN"])(
    "a named provider, with %s set",
    async (name) => {
      const at = place({ OPENAI_API_KEY: undefined, [name]: "fake-env-key" });
      expect(await both(at, ["--backend", "gateway"])).toEqual(SETTLED);
      expect(await both(at, ["--backend=gateway"])).toEqual(SETTLED);
      expect(await both(at)).toEqual({ isSettled: false, asked: name });
    },
  );

  it("CI, and a saved login to the gateway", async () => {
    expect(await both(place({ CI: "true" }))).toEqual(SETTLED);
    const at = place();
    writeFileSync(
      path.join(at.home, "auth.json"),
      JSON.stringify({ version: 1, gatewayUrl: "https://gateway.example.test", token: "fake" }),
      { mode: 0o600 },
    );
    const { isSettled, asked } = await both(at);
    expect(isSettled).toBe(asked === undefined);
  });

  it("each key that is set was answered, with a yes or a no; one more key is asked about", async () => {
    const yes = place();
    rememberEnvKey(yes.env, "OPENAI_API_KEY");
    expect(await both(yes)).toEqual(SETTLED);
    expect(await both(yes, ["--model", "gpt-5.6-sol"])).toEqual(SETTLED);
    const no = place({ GITHUB_TOKEN: "fake-token" });
    refuseEnvKey(no.env, "OPENAI_API_KEY");
    expect(await both(no)).toEqual({ isSettled: false, asked: "GITHUB_TOKEN" });
    refuseEnvKey(no.env, "GITHUB_TOKEN");
    expect(await both(no)).toEqual(SETTLED);
  });

  it("the person's own config names a provider, in either form of the file, whatever the project's says", async () => {
    for (const config of [{ backend: "ollama" }, { chat: { backend: "ollama", model: "llama" } }]) {
      const at = place();
      writeFileSync(path.join(at.home, "config.json"), JSON.stringify(config));
      expect(await both(at)).toEqual(SETTLED);
      expect(await both(at, ["--model", "gpt-5.6-sol"])).toEqual(SETTLED);
      const project = path.join(path.dirname(at.home), "shop", ".omega");
      mkdirSync(project, { recursive: true });
      writeFileSync(path.join(project, "chat.config.json"), '{"model":"gpt-5.6-sol"}');
      expect(await both(at, ["--workspace", path.dirname(project)])).toEqual(SETTLED);
    }
  });

  it("an account that omega login saved", async () => {
    const at = place();
    await new OmegaConnectStore({ dir: at.home }).setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret("fake", "test"),
      source: "manual",
    });
    expect(await both(at)).toEqual(SETTLED);
  });
});

describe("what it does not know is left to the question", () => {
  it("nothing is saved", async () => {
    expect(await both(place())).toEqual(ASKED);
    expect(await both(place(), ["--backend"])).toEqual(ASKED);
  });

  it("files that can not be read answer nothing", async () => {
    const at = place();
    writeFileSync(path.join(at.home, "chat-model-choice.json"), '{"envKeys":"OPENAI_API_KEY"}');
    expect(await both(at)).toEqual(ASKED);
    writeFileSync(path.join(at.home, "connect.json"), "{", { mode: 0o600 });
    expect((await both(at)).isSettled).toBe(false);
  });

  it("an account in another file", async () => {
    const at = place();
    await new OmegaProviderStore({ env: at.env, dir: at.home }).addAccount({
      providerId: "anthropic",
      label: "work",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("fake", "test") },
    });
    expect(await both(at)).toEqual({ isSettled: false, asked: undefined });
  });

  it("a profile: its home is not the one that is looked at", async () => {
    const at = place();
    rememberEnvKey(at.env, "OPENAI_API_KEY");
    expect(await hasNothingToAsk([], { ...at.env, OMEGA_PROFILE: "work" })).toBe(false);
    writeFileSync(path.join(at.home, "profiles.json"), '{"activeName":"work"}');
    expect(await both(at)).toEqual(ASKED);
  });
});

it("the first screen follows at once where nothing is asked, and the program behind the question is not loaded", async () => {
  vi.resetModules();
  const loaded = vi.fn();
  vi.doMock("./env-key-question.js", () => {
    loaded();
    return { envKeyToAsk: async () => ({ vendor: "openai", envVar: "OPENAI_API_KEY" }) };
  });
  try {
    const { chatStart } = await import("../chat/tui/fast-boot-start.js");
    const { env } = place();
    const named = ["--backend", "gateway"];
    expect(await chatStart(named, env, true)).toEqual({ kind: "screen", args: named });
    expect(loaded).not.toHaveBeenCalled();
    expect(await chatStart([], env, true)).toEqual({ kind: "other" });
    expect(loaded).toHaveBeenCalledTimes(1);
  } finally {
    vi.doUnmock("./env-key-question.js");
  }
});
