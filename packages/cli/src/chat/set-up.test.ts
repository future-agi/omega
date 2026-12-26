import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { isSetUp } from "./set-up.js";
import { runModelRegistryArgv } from "./tui/model-registry-slash.js";
import { refuseEnvKey, rememberEnvKey } from "./unnamed-model.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-set-up-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A computer where Omega never ran, with `more` in its environment. */
function computer(more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(scratch, "home-"));
  return { HOME: home, OMEGA_HOME: path.join(home, ".omega"), ...more };
}

describe("whether Omega is set up", () => {
  it("not on a new computer, and not with the offline show as the saved model", async () => {
    const env = computer();
    expect(await isSetUp({ args: [], env })).toBe(false);
    expect(await isSetUp({ args: [], env, saved: { backend: "echo", model: "echo" } })).toBe(false);
    expect(await isSetUp({ args: ["--model", "gpt-5.5"], env })).toBe(false);
    expect(await isSetUp({ args: ["--backend", ""], env })).toBe(false);
  });

  it("with a saved key or sign-in, whatever folder it is", async () => {
    const env = computer();
    const store = new OmegaConnectStore({ dir: env.OMEGA_HOME! });
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("made-up-key", "test"),
      source: "manual",
    });
    expect(await isSetUp({ args: [], env })).toBe(true);
    // The saved model lost its key, and another one is there: the chat says so and goes on.
    expect(await isSetUp({ args: [], env, saved: { backend: "groq" } })).toBe(true);
  });

  it("with a model of this computer once it was chosen, not because a server may run", async () => {
    const env = computer();
    expect(await isSetUp({ args: [], env, saved: { backend: "ollama", model: "qwen3:8b" } })).toBe(
      true,
    );
    expect(await isSetUp({ args: [], env: { ...env, OLLAMA_HOST: "127.0.0.1:11434" } })).toBe(
      false,
    );
  });

  it("with a service of the person's own, chosen or only added", async () => {
    const env = computer();
    const saved = { backend: "local-18317", model: "gpt-6.3-astra" };
    expect(await isSetUp({ args: [], env, saved })).toBe(false); // the service is not there
    await runModelRegistryArgv(
      [
        "providers",
        "add",
        "--openai-compatible",
        "http://127.0.0.1:18317/v1",
        "--id",
        "local-18317",
        "--key-stdin",
        "--default-model",
        "gpt-6.3-astra",
      ],
      { env, cwd: env.HOME!, stdin: "made-up-key" },
    );
    expect(await isSetUp({ args: [], env, saved })).toBe(true);
    expect(await isSetUp({ args: [], env })).toBe(true);
  });

  it("with a key in the environment only after a yes, and never after a no", async () => {
    const env = computer({ OPENAI_API_KEY: "made-up-key" });
    mkdirSync(env.OMEGA_HOME!, { recursive: true });
    expect(await isSetUp({ args: [], env })).toBe(false);
    rememberEnvKey(env, "OPENAI_API_KEY");
    expect(await isSetUp({ args: [], env })).toBe(true);
    const { OPENAI_API_KEY: _gone, ...later } = env;
    expect(await isSetUp({ args: [], env: later })).toBe(false);
    const other = computer({ OPENAI_API_KEY: "made-up-key" });
    mkdirSync(other.OMEGA_HOME!, { recursive: true });
    refuseEnvKey(other, "OPENAI_API_KEY");
    expect(await isSetUp({ args: ["--model", "gpt-5.5"], env: other })).toBe(false);
  });

  it("where the key of the saved or named model is in the environment, and not once it is gone", async () => {
    const env = computer({ OPENAI_API_KEY: "made-up-key" });
    expect(await isSetUp({ args: [], env, saved: { backend: "openai", model: "gpt-5.5" } })).toBe(
      true,
    );
    expect(await isSetUp({ args: ["--model", "gpt-5.5"], env })).toBe(true);
    const { OPENAI_API_KEY: _gone, ...later } = env;
    expect(
      await isSetUp({ args: [], env: later, saved: { backend: "openai", model: "gpt-5.5" } }),
    ).toBe(false);
  });

  it("for whoever names a provider, and for Claude Code, which brings its own sign-in", async () => {
    const env = computer();
    expect(await isSetUp({ args: ["--backend", "openai"], env })).toBe(true);
    expect(await isSetUp({ args: [], env, saved: { backend: "claude-code" } })).toBe(true);
  });

  it("not because of a file of settings that nobody can read", async () => {
    const env = computer();
    mkdirSync(env.OMEGA_HOME!, { recursive: true });
    writeFileSync(path.join(env.OMEGA_HOME!, "models.json"), "{ not json");
    expect(await isSetUp({ args: [], env })).toBe(false);
  });
});
