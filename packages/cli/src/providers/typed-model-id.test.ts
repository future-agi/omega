import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { markTestFetch } from "@omega/core/testing";
import type { ModelRequest } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { resolveChatBackend } from "../chat/backend-resolution.js";
import { checkManagedModelPolicy } from "../chat/managed-settings.js";
import { createModelSlashCommands } from "../chat/model-surface.js";
import { oneShotFailureContext } from "../chat/one-shot-turn-failure.js";
import { resolveTypedModelTarget } from "../chat/tui/model-query.js";
import type { TuiModelOption } from "../chat/tui/types.js";
import { bundledCatalogForVendor } from "../connect/models-dev.js";
import { resolveSocietyModel } from "../society-run-command.js";
import { providersCommand } from "./providers-command.js";
import {
  modelIdAsListed,
  modelIdAsProviderSpells,
  modelIdTypedForBackend,
  respelledModelLine,
  wholeModelId,
} from "./typed-model-id.js";

const HOME = mkdtempSync(path.join(tmpdir(), "omega-typed-model-id-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

const KEYS = {
  OPENROUTER_API_KEY: "sk-or-test",
  NVIDIA_API_KEY: "nv-test",
  GROQ_API_KEY: "groq-test",
};
const NEMOTRON = "nvidia/nemotron-3-ultra-550b-a55b";
const request = {
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
} as unknown as ModelRequest;

/** The `model` field of the request that `omega chat` sends with these arguments. */
async function sent(
  args: readonly string[],
  env: Record<string, string> = KEYS,
): Promise<string | undefined> {
  let model: string | undefined;
  const fetch = markTestFetch((async (_url: unknown, init?: RequestInit) => {
    if (init?.body === undefined)
      return Response.json({
        data: ["openrouter/free", NEMOTRON, "groq/compound"].map((id) => ({ id })),
      });
    model = (JSON.parse(String(init.body)) as { model?: string }).model;
    return Response.json({
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
  }) as typeof globalThis.fetch);
  const original = globalThis.fetch;
  globalThis.fetch = fetch; // the `--backend` path takes no fetch of its own
  try {
    const resolved = await resolveChatBackend(
      { env: { OMEGA_HOME: HOME, ...env } as NodeJS.ProcessEnv, fetch },
      args,
    );
    if (!resolved.ok) throw new Error(resolved.message);
    await resolved.provider.generate(request);
  } finally {
    globalThis.fetch = original;
  }
  return model;
}

describe("a model whose own id starts with the provider's name", () => {
  it.each([
    [["--backend", "openrouter", "--model", "openrouter/free"], "openrouter/free"],
    [["--backend", "openrouter", "--model", "openrouter/auto"], "openrouter/auto"],
    [["--model", "openrouter/free"], "openrouter/free"],
    [["--model", "openrouter/auto"], "openrouter/auto"],
    [["--backend", "openrouter", "--model", "openrouter:openrouter/free"], "openrouter/free"],
    [["--backend", "openrouter", "--model", "openrouter/openrouter/free"], "openrouter/free"],
    [["--model", "openrouter/openrouter/free"], "openrouter/free"],
    [["--model", NEMOTRON], NEMOTRON],
    [["--model", `nvidia/${NEMOTRON}`], NEMOTRON],
    [["--backend", "nvidia", "--model", NEMOTRON], NEMOTRON],
    [["--backend", "nvidia", "--model", `nvidia:${NEMOTRON}`], NEMOTRON],
    // Every id NVIDIA lists holds a `/`, and its own begin with its name: so does one that is not listed yet.
    [["--model", "nvidia/not-in-the-list"], "nvidia/not-in-the-list"],
  ])("omega chat %j sends %s", async (args, model) => {
    expect(await sent(args)).toBe(model);
  });

  it.each([
    [["--model", "openrouter/openai/gpt-4o-mini"], "openai/gpt-4o-mini"],
    [["--backend", "openrouter", "--model", "openrouter/openai/gpt-4o-mini"], "openai/gpt-4o-mini"],
    [["--backend", "openrouter", "--model", "openai/gpt-4o-mini"], "openai/gpt-4o-mini"],
    [
      ["--backend", "openrouter", "--model", "google/gemma-4-26b-a4b-it:free"],
      "google/gemma-4-26b-a4b-it:free",
    ],
    [["--model", "openrouter/api/openai/gpt-4o-mini"], "openai/gpt-4o-mini"],
    [["--model", "openrouter/api/openrouter/free"], "openrouter/free"],
    [["--model", "nvidia/meta/llama-3.3-70b-instruct"], "meta/llama-3.3-70b-instruct"],
    [["--backend", "groq", "--model", "groq:openai/gpt-oss-120b"], "openai/gpt-oss-120b"],
    [["--model", "groq/llama-3.3-70b-versatile"], "llama-3.3-70b-versatile"],
  ])("omega chat %j still sends %s", async (args, model) => {
    expect(await sent(args)).toBe(model);
  });

  it("a gateway key alone still asks the gateway's catalogue for the name as typed", async () => {
    const env = {
      AGENTCC_API_KEY: "sk-agentcc-test-fixture-12345678",
      AGENTCC_BASE_URL: "http://127.0.0.1:9/v1",
    };
    for (const model of ["openrouter/free", NEMOTRON, "groq/compound"])
      expect(await sent(["--model", model], env)).toBe(model);
  });

  it("omega society run and omega providers check use the same id", async () => {
    const env = { OMEGA_HOME: HOME, ...KEYS } as NodeJS.ProcessEnv;
    expect(await resolveSocietyModel("openrouter:openrouter/free", env)).toMatchObject({
      ok: true,
      model: "openrouter/free",
    });
    const out: string[] = [];
    const io = {
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => out.push(text) },
      env,
      cacheDir: HOME,
    };
    expect(await providersCommand(["check", NEMOTRON], io)).toBe(0);
    expect(await providersCommand(["capabilities", "openrouter/free", "--json"], io)).toBe(0);
    expect(out.join("")).toContain(`nvidia/api/${NEMOTRON}`);
    expect(out.join("")).toContain('"modelId": "openrouter/free"');
  });

  it("/model in the full-screen chat", () => {
    const options: readonly TuiModelOption[] = ["openrouter", "nvidia", "groq"].map((vendor) => ({
      vendor,
      label: vendor,
      defaultModel: "x/y",
      configured: true,
      via: "env",
    }));
    const picked = (query: string) => {
      const target = resolveTypedModelTarget(query, options, () => []);
      return target.kind === "switch" ? `${target.vendor} ${target.modelId}` : target.kind;
    };
    expect(
      [
        "openrouter/free",
        "openrouter:openrouter/free",
        "openrouter/openrouter/free",
        "openrouter openrouter/free",
      ].map(picked),
    ).toEqual(Array(4).fill("openrouter openrouter/free"));
    expect(picked("openrouter/openai/gpt-4o-mini")).toBe("openrouter openai/gpt-4o-mini");
    expect(picked(NEMOTRON)).toBe(`nvidia ${NEMOTRON}`);
    expect(picked("nvidia/meta/llama-3.3-70b-instruct")).toBe("nvidia meta/llama-3.3-70b-instruct");
  });

  it("/model in line mode", async () => {
    const asked = async (backend: string, name: string): Promise<string> => {
      const calls: string[] = [];
      const command = createModelSlashCommands({
        io: { stdout: { write: () => true }, env: { OMEGA_HOME: HOME } },
        json: false,
        getModel: () => "m",
        getProviderId: () => "p",
        getBackend: () => backend,
        isSwitchable: () => true,
        switchModel: async (target) => {
          calls.push(target);
          return { ok: true, model: target, providerId: target };
        },
      }).model;
      await command.run(`/model ${name}`, {} as never);
      return calls.join();
    };
    for (const name of [
      "openrouter/free",
      "openrouter:openrouter/free",
      "openrouter/openrouter/free",
    ])
      expect(await asked("openrouter", name)).toBe("openrouter/free");
    expect(await asked("openrouter", "openrouter/openai/gpt-4o-mini")).toBe("openai/gpt-4o-mini");
    expect(await asked("nvidia", `nvidia/${NEMOTRON}`)).toBe(NEMOTRON);
    for (const name of ["nvidia/not-in-the-list", "nvidia:not-in-the-list"])
      expect(await asked("nvidia", name)).toBe("nvidia/not-in-the-list");
    expect(await asked("openai", "openai/gpt-4o")).toBe("gpt-4o");
    // Sent as typed: the name in front is another one's.
    expect(await asked("openrouter", "openai/gpt-4o-mini")).toBe("openai/gpt-4o-mini");
  });

  it("the advice after a failed message names the id that was sent", () => {
    expect(
      oneShotFailureContext(["--model", "openrouter/free"], "openrouter/free", "c", "c").model,
    ).toBe("openrouter/free");
    expect(
      oneShotFailureContext(["--model", "openrouter/openai/x"], "openrouter/openai/x", "c", "c")
        .model,
    ).toBe("openai/x");
  });

  it("a deny rule for the short name covers the whole id, an allow rule names the id that is sent", () => {
    const judge = (
      models: { allowlist?: string[]; denylist?: string[] },
      model: string,
      provider: string,
    ) => checkManagedModelPolicy({ models } as never, model, provider).allowed;
    for (const rule of ["free", "openrouter/free", "openrouter/*"])
      expect(judge({ denylist: [rule] }, "openrouter/free", "openrouter")).toBe(false);
    expect(judge({ denylist: ["nemotron-*"] }, NEMOTRON, "nvidia")).toBe(false);
    expect(judge({ denylist: ["free"] }, "google/gemma:free", "openrouter")).toBe(true);
    expect(judge({ allowlist: ["openrouter/free"] }, "openrouter/free", "openrouter")).toBe(true);
    expect(judge({ allowlist: ["openai/*"] }, "openrouter/free", "openrouter")).toBe(false);
  });

  it("a listed short name wins, and the list's spelling is sent", () => {
    const list = (...ids: string[]) => ({ listModelIds: () => ids });
    expect(wholeModelId("acme", "Fast", list("acme/fast"))).toBe("acme/fast");
    expect(wholeModelId("acme", "fast", list("acme/fast", "fast"))).toBeUndefined();
    expect(wholeModelId("openrouter", "mine", list("mine"))).toBeUndefined();
    expect(modelIdTypedForBackend("ollama", "ollama:qwen2.5")).toBe("qwen2.5");
    expect(modelIdTypedForBackend("ollama", "qwen:7b")).toBeUndefined();
    expect(modelIdTypedForBackend(undefined, "openrouter/free")).toBeUndefined();
    // Every OpenRouter id in the bundled list has a `/`, and none starts with `openrouter:`.
    const ids = bundledCatalogForVendor("openrouter")!.models;
    expect(ids.filter((id) => !id.includes("/") || id.startsWith("openrouter:"))).toEqual([]);
  });
});

describe("a model id typed in other capitals", () => {
  it("is read as the provider spells it", () => {
    for (const typed of ["GPT-6.3-ASTRA", "Gpt-6.3-Astra", "gpt-6.3-astra"]) {
      expect(modelIdAsProviderSpells("openai", typed, {})).toBe("gpt-6.3-astra");
      expect(modelIdAsProviderSpells("openai-chatgpt", typed, {})).toBe("gpt-6.3-astra");
    }
    const mixed = bundledCatalogForVendor("together")!.models.find(
      (id) => id !== id.toLowerCase(),
    )!;
    expect(modelIdAsProviderSpells("together", mixed.toLowerCase(), {})).toBe(mixed);
  });

  it("stays as typed when no list has it, and at a server of the person's own", () => {
    expect(modelIdAsProviderSpells("openai", "My-New-Model", {})).toBe("My-New-Model");
    expect(modelIdAsProviderSpells("azure", "GPT-6.3-ASTRA", {})).toBe("GPT-6.3-ASTRA");
    const own = { OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    expect(modelIdAsProviderSpells("openai", "GPT-6.3-ASTRA", own)).toBe("GPT-6.3-ASTRA");
  });

  it("never merges two ids that differ only in capitals", () => {
    const twins = ["Model-A", "model-a"];
    expect(modelIdAsListed(twins, "Model-A")).toBe("Model-A");
    expect(modelIdAsListed(twins, "model-a")).toBe("model-a");
    expect(modelIdAsListed(twins, "MODEL-A")).toBe("MODEL-A");
    expect(modelIdAsListed(["Model-A", "Model-A"], "model-a")).toBe("Model-A");
  });

  it("is said in one line, and only when the capitals changed", () => {
    const line =
      "omega: the provider spells this model gpt-x, so that is the name sent, not GPT-X.";
    expect(respelledModelLine("GPT-X", "gpt-x")).toBe(line);
    expect(respelledModelLine(" openai/GPT-X ", "gpt-x")).toBe(line);
    for (const typed of [undefined, "", "gpt-x", "openai:gpt-x", "fable", "myGPT-X"]) {
      expect(respelledModelLine(typed, "gpt-x")).toBeUndefined();
    }
  });
});
