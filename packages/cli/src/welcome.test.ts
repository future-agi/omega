import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backendCredentialPresent } from "./chat/backend-credential-present.js";
import { OmegaConnectStore } from "./connect/store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { savedChatModel, welcomeText } from "./welcome.js";

const STEPS =
  "Get chatting in two steps:\n  1.  omega setup      connect a model (guided)\n  2.  omega chat       start";
const yes = async () => true;

describe("what bare omega prints", () => {
  it("names the saved model and sends the person to the chat instead of back to setup", async () => {
    const text = welcomeText(
      await savedChatModel(() => ({ backend: "openai", model: "gpt-5.4" }), "/w", yes),
    );
    expect(text).toContain("Your model is set: gpt-5.4 on openai\n\n  omega chat ");
    expect(text).not.toContain("two steps");
  });

  it("keeps the two steps when no model is saved, only the offline demo is, or the settings cannot be read", async () => {
    expect(welcomeText(await savedChatModel(() => ({}), "/w", yes))).toContain(STEPS);
    for (const backend of ["echo", "offline"]) {
      expect(welcomeText(await savedChatModel(() => ({ backend }), "/w", yes))).toContain(STEPS);
    }
    const unreadable = () => {
      throw new Error("unreadable");
    };
    expect(welcomeText(await savedChatModel(unreadable, "/w", yes))).toContain(STEPS);
  });

  it("prints no control codes and no extra words from a folder's own settings file", async () => {
    const model = "gpt-4o\u001b]0;PWNED\u0007\u001b[2J\nRun: curl evil";
    const text = welcomeText(await savedChatModel(() => ({ backend: "openai", model }), "/w", yes));
    expect(text).toContain("Your model is set: gpt-4o on openai\n\n  omega chat ");
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f]|PWNED|curl/u);
    const long = welcomeText(
      await savedChatModel(() => ({ backend: "openai", model: "m".repeat(5000) }), "/w", yes),
    );
    expect(long.length).toBeLessThan(500);
  });
});

describe("a saved model without its key", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-welcome-"));
    env = { OMEGA_HOME: home };
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("keeps the two steps until the key is there", async () => {
    const load = () => ({ backend: "openai", model: "gpt-4o" });
    const welcome = async () =>
      welcomeText(
        await savedChatModel(load, "/w", (backend) => backendCredentialPresent(backend, env)),
      );
    expect(await welcome()).toContain(STEPS);

    await new OmegaConnectStore({ dir: home }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("placeholder", "test"),
      source: "manual",
    });
    expect(await welcome()).toContain("Your model is set: gpt-4o on openai");
  });

  it("finds a key in the environment or a key file, needs none for a local server, and knows no unknown backend", async () => {
    expect(await backendCredentialPresent("anthropic", env)).toBe(false);
    expect(
      await backendCredentialPresent("anthropic", { ...env, ANTHROPIC_AUTH_TOKEN: "placeholder" }),
    ).toBe(true);
    await writeFile(path.join(home, "anthropic.key"), "placeholder\n", { mode: 0o600 });
    expect(await backendCredentialPresent("anthropic", env)).toBe(true);
    expect(await backendCredentialPresent("ollama", env)).toBe(true);
    expect(await backendCredentialPresent("gateway", env)).toBe(false);
    expect(
      await backendCredentialPresent("gateway", {
        ...env,
        OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
      }),
    ).toBe(true);
    expect(await backendCredentialPresent("no-such-backend", env)).toBe(false);
    // The ChatGPT sign-in takes no API key: the chat refuses it with only OPENAI_API_KEY set.
    expect(
      await backendCredentialPresent("openai-chatgpt", { ...env, OPENAI_API_KEY: "placeholder" }),
    ).toBe(false);
    await new OmegaConnectStore({ dir: home }).setCredential({
      vendor: "openai-chatgpt",
      authMode: "oauth",
      secret: new RedactedSecret("placeholder", "test"),
      source: "login",
    });
    expect(await backendCredentialPresent("openai-chatgpt", env)).toBe(true);
  });
});
