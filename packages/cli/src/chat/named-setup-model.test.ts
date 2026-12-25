import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectChatConfigPath } from "./config.js";
import { modelNamedFor } from "./named-setup-model.js";
import { persistOnboardingProviderChoice } from "./onboarding-persistence.js";
import { runOnboarding } from "./onboarding-wizard.js";
import { createLiveTuiController } from "./tui/live-controller.js";

let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-named-setup-"));
  const home = path.join(root, "home");
  mkdirSync(home);
  env = { HOME: home, OMEGA_HOME: home, OPENAI_API_KEY: "fake-key", ANTHROPIC_API_KEY: "fake-key" };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function save(where: "project" | "user", settings: Record<string, unknown>): void {
  const file =
    where === "project" ? projectChatConfigPath(root) : path.join(root, "home", "config.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
}
const project = (): Record<string, unknown> =>
  JSON.parse(readFileSync(projectChatConfigPath(root), "utf8"));
const named = (backend: string, ...args: readonly string[]) =>
  modelNamedFor(backend, args, root, env);

describe("the model that somebody named for a provider", () => {
  it("is the one of --model, with the provider before it or beside it", () => {
    expect(named("openai", "--model", "openai/gpt-4o-mini")).toBe("gpt-4o-mini");
    expect(named("openai", "--model", "openai:gpt-4o-mini")).toBe("gpt-4o-mini");
    expect(named("openai", "--backend", "openai", "--model", "gpt-4o-mini")).toBe("gpt-4o-mini");
    expect(named("openrouter", "--backend", "openrouter", "--model", "openai/gpt-4o")).toBe(
      "openai/gpt-4o",
    );
    expect(named("openrouter", "--model", "openrouter/openai/gpt-4o")).toBe("openai/gpt-4o");
    expect(named("vertex", "--model", "vertex/gemini-3.5-flash")).toBe("gemini-3.5-flash");
    expect(named("my-server", "--model", "my-server/big")).toBe("big");
  });

  it("is none when --model names another provider's, or no provider at all", () => {
    expect(named("openai", "--model", "anthropic/claude-sonnet-5")).toBeUndefined();
    expect(named("openai", "--backend", "openrouter", "--model", "openai/gpt-4o")).toBeUndefined();
    expect(named("openai", "--model", "claude-sonnet-5-5")).toBeUndefined();
    expect(named("openai", "--model", "no-such-model")).toBeUndefined();
    expect(
      named("anthropic", "--backend", "anthropic", "--model", "openai/gpt-4o"),
    ).toBeUndefined();
  });

  it("is the one of --model alone when the provider's list has it", () => {
    expect(named("openai", "--model", "gpt-4o-mini")).toBe("gpt-4o-mini");
    expect(named("anthropic", "--model", "claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
  });

  it.each([
    ["groq", "openai/gpt-oss-20b", "openai/gpt-oss-20b"],
    ["ollama", "mistral:7b", "mistral:7b"],
    ["groq", "openai/gpt-4o", undefined],
    ["anthropic", "openai/gpt-4o", undefined],
  ])("settings with %s and %s: is %s", (backend, model, expected) => {
    save("project", { backend, model });
    expect(named(backend)).toBe(expected);
    persistOnboardingProviderChoice({ workspaceRoot: root, backend, model, modelNamed: true });
    expect(project()).toMatchObject({ backend, model });
  });

  it("is the one of the settings, then the one of the provider's variable", () => {
    env.OMEGA_OPENAI_MODEL = "from-variable";
    expect(named("openai")).toBe("from-variable");
    save("user", { backend: "openai", model: "from-settings" });
    expect(named("openai")).toBe("from-settings");
    expect(named("anthropic")).toBeUndefined();
    save("project", { backend: "openai", model: "from-project" });
    expect(named("openai")).toBe("from-project");
    expect(named("openai", "--model", "openai/typed")).toBe("typed");
  });
});

describe("what setup saves for a named model", () => {
  const choose = (backend: string) =>
    persistOnboardingProviderChoice({
      workspaceRoot: root,
      backend,
      model: "typed",
      modelNamed: true,
    });

  it("is the provider alone, and the settings keep their own model of it", () => {
    expect(choose("openai").model).toBe("typed");
    expect(project()).toMatchObject({ backend: "openai" });
    expect(project()).not.toHaveProperty("model");
    save("project", { backend: "openai", model: "from-project" });
    choose("openai");
    expect(project()).toMatchObject({ backend: "openai", model: "from-project" });
    choose("anthropic");
    expect(project()).toMatchObject({ backend: "anthropic" });
    expect(project()).not.toHaveProperty("model");
  });

  it.each([
    ["anthropic/claude-sonnet-5-5", undefined],
    ["claude-sonnet-5-5", undefined],
    ["openai/gpt-4o", "gpt-4o"],
  ])("without a saved provider, the saved model %s becomes %s", (model, kept) => {
    save("project", { model });
    persistOnboardingProviderChoice({
      workspaceRoot: root,
      backend: "openai",
      model: "gpt-4o-mini",
      modelNamed: true,
    });
    expect(project()).toMatchObject({ backend: "openai" });
    expect(project().model).toBe(kept);
    expect(named("openai")).toBe(kept);
  });
});

describe("setup inside a chat", () => {
  const setup = async (vendor: string, ...args: readonly string[]) =>
    await createLiveTuiController({ args, workspaceRoot: root, io: { env } }).completeOnboarding?.(
      vendor,
    );

  it.each([
    ["openai", "openai/gpt-4o", "gpt-4o"],
    ["openai", "openai/gpt-4o-mini", "gpt-4o-mini"],
    ["anthropic", "anthropic/claude-opus-5-5", "claude-opus-5-5"],
  ])("full screen, %s: goes on with --model %s", async (vendor, typed, model) => {
    expect(await setup(vendor, "--model", typed)).toMatchObject({
      ok: true,
      model,
      providerId: model,
    });
    expect(project()).toMatchObject({ backend: vendor });
    expect(project()).not.toHaveProperty("model");
  });

  it.each([
    ["ANTHROPIC_BASE_URL", "http://127.0.0.1:9", "anthropic", "claude-opus-5-6"],
    ["OPENAI_BASE_URL", "http://127.0.0.1:9/v1", "openai", "gpt-6.2-sol"],
  ])("full screen, %s set: goes on with the typed model", async (variable, url, vendor, model) => {
    env[variable] = url;
    expect(await setup(vendor, "--model", `${vendor}/${model}`)).toMatchObject({ ok: true, model });
  });

  it("full screen: takes the provider's default when the typed model is another provider's", async () => {
    expect(await setup("openai", "--model", "anthropic/claude-opus-5-5")).toMatchObject({
      ok: true,
      model: "gpt-6.2-sol",
    });
  });

  it("line mode: /getstarted saves the model that is named in the command itself", async () => {
    await runOnboarding(
      {
        io: { env, stdout: { write: () => true } },
        json: false,
        workspaceRoot: root,
        currentModel: "gpt-4.1",
        env,
        namedModel: () => "gpt-4.1",
      } as unknown as Parameters<typeof runOnboarding>[0],
      "/getstarted use openai gpt-4o",
    );
    expect(project()).toMatchObject({ backend: "openai", model: "gpt-4o" });
  });
  it("line mode: /getstarted goes on with the typed model and does not save it", async () => {
    let out = "";
    await runOnboarding(
      {
        io: {
          env,
          stdout: {
            write: (text: string) => {
              out += text;
              return true;
            },
          },
        },
        json: false,
        workspaceRoot: root,
        currentModel: "gpt-4o",
        env,
        namedModel: (backend: string) =>
          modelNamedFor(backend, ["--model", "openai/gpt-4o"], root, env),
      } as unknown as Parameters<typeof runOnboarding>[0],
      "/getstarted use openai",
    );
    expect(out).toContain("gpt-4o");
    expect(out).not.toContain("gpt-6");
    expect(project()).toMatchObject({ backend: "openai" });
    expect(project()).not.toHaveProperty("model");
  });
});
