import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envKeyQuestion } from "../chat-command/env-key-question.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { vendorDefaultModel } from "../doctor/checks.js";
import { providerCheckSentence } from "../run-key-lines.js";
import { projectChatConfigPath } from "./config.js";
import { rememberRefusedDefaultModel } from "./default-model-notice.js";
import { detectProviders, runOnboarding } from "./onboarding-wizard.js";
import { defaultModelIn190 } from "./old-default-models.js";
import { startModel } from "./start-default-model.js";

const now = VENDOR_PROFILES.openai.defaultModel;
const before = defaultModelIn190("openai") ?? "none";
const OWN = "http://127.0.0.1:18080/v1";
let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-start-default-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Every place that names the model before a chat runs. */
function named(extra: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const env = { HOME: home, OMEGA_HOME: home, OPENAI_API_KEY: "fake-key", ...extra };
  const question = envKeyQuestion({ vendor: "openai", envVar: "OPENAI_API_KEY" }, env);
  return {
    start: startModel("openai", "apiKey", env),
    question: /\((\S+)\)\?/u.exec(question)?.[1],
    list: detectProviders(env).find((provider) => provider.vendor === "openai")?.defaultModel,
    doctor: vendorDefaultModel("openai", env),
    check: /openai\/(\S+) --live/u.exec(providerCheckSentence("openai", undefined, env) ?? "")?.[1],
  };
}
const all = (model: string) => ({
  start: model,
  question: model,
  list: model,
  doctor: model,
  check: model,
});

describe("the default model that is named before a chat runs is the one the chat uses", () => {
  it("the default of now at the provider's own address", () => {
    expect(named({})).toEqual(all(now));
    expect(named({ OPENAI_BASE_URL: "https://api.openai.com/v1" })).toEqual(all(now));
  });

  it("the one before it at an address of one's own", () => {
    expect(named({ OPENAI_BASE_URL: OWN })).toEqual(all(before));
  });

  it("the one of a ChatGPT sign-in, which goes to an address of one's own only with a key", () => {
    const env = { HOME: home, OMEGA_HOME: home, OPENAI_BASE_URL: OWN };
    expect(startModel("openai-chatgpt", "oauth", env)).toBe(
      VENDOR_PROFILES["openai-chatgpt"].defaultModel,
    );
    expect(startModel("openai-chatgpt", "apiKey", { ...env, OPENAI_API_KEY: "fake-key" })).toBe(
      defaultModelIn190("openai-chatgpt"),
    );
  });

  it("the one before it after the provider refused the default for this account", () => {
    rememberRefusedDefaultModel("openai", now, { OMEGA_HOME: home });
    expect(named({})).toEqual(all(before));
  });

  it("the one that the variable names, also at an address of one's own", () => {
    const { modelEnv } = VENDOR_PROFILES.openai;
    expect(named({ OPENAI_BASE_URL: OWN, [modelEnv]: "my-model" })).toMatchObject({
      start: "my-model",
      question: "my-model",
      check: "my-model",
    });
  });

  it.each([
    [OWN, before],
    ["https://api.openai.com/v1", now],
  ])(
    "line mode: /getstarted use openai with the address %s goes on with %s",
    async (url, model) => {
      const env = {
        HOME: home,
        OMEGA_HOME: home,
        OPENAI_API_KEY: "fake-key",
        OPENAI_BASE_URL: url,
      };
      const switchModel = vi.fn();
      const input = {
        io: { env, stdout: { write: () => true } },
        json: false,
        workspaceRoot: path.join(home, "project"),
        currentModel: "echo",
        env,
        switchModel,
      } as unknown as Parameters<typeof runOnboarding>[0];
      await runOnboarding(input, "/getstarted use openai");
      expect(switchModel).toHaveBeenCalledWith(model);
      const saved = JSON.parse(readFileSync(projectChatConfigPath(input.workspaceRoot), "utf8"));
      expect(saved).toMatchObject({ backend: "openai" });
      expect(saved).not.toHaveProperty("model");
    },
  );
});
