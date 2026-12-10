import { describe, expect, it } from "vitest";
import { describeModelRoute } from "../model-route-description.js";
import type { ModelRequest } from "../types.js";
import { VERTEX_CREDENTIAL_ENV_KEYS } from "../vertex-credentials.js";
import { LIVE_MATRIX_VENDORS, type LiveVendorProfile } from "./live-matrix-vendors.js";
import { LIVE_MATRIX_OUTPUT_CAPS, liveMatrixSummary, liveModelMatrix, probeLiveModelMatrix } from "./live-matrix.js";
import { liveOutputCap } from "./cap-output.js";
import { scriptedModel } from "./scripted-model.js";

// Every test passes its own `env` and, where a provider could call out, its own `fetch`: nothing here reads
// process.env or reaches the network, so a key in the shell that runs the suite changes no result.

const request = (text: string): ModelRequest => ({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "user", content: text }], tools: [], modalities: ["text"] });
const byVendor = (entries: ReturnType<typeof liveModelMatrix>) => new Map(entries.map((entry) => [entry.vendor, entry]));
const VENDORS = LIVE_MATRIX_VENDORS.map((profile) => profile.vendor);

/** A fetch that fails the test if anything calls it. */
const noNetwork = (async () => {
  throw new Error("the matrix made a network call");
}) as typeof globalThis.fetch;

/** A fetch that records each URL and answers 418, so a provider's call fails without the network. */
function recordingFetch() {
  const urls: string[] = [];
  const fetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response("refused by the test", { status: 418 });
  }) as typeof globalThis.fetch;
  return { urls, fetch };
}

/** A fetch that answers Ollama's `GET /api/tags` with `models`, and records the URL. */
function ollamaTags(models: readonly string[], status = 200) {
  const urls: string[] = [];
  const fetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ models: models.map((name) => ({ name })) }), { status });
  }) as typeof globalThis.fetch;
  return { urls, fetch };
}

/** A one-vendor table whose model is scripted, for the call cap. */
const FAKE: LiveVendorProfile = {
  vendor: "fake",
  aliases: [],
  defaultModel: "m",
  env: [],
  billed: false,
  id: (model) => `fake:${model}`,
  build: ({ model }) => scriptedModel({ id: `fake:${model}`, turns: Array.from({ length: 30 }, () => "ok") })
};

describe("the vendor table", () => {
  it("covers every vendor once, the free local server first", () => {
    expect(VENDORS).toEqual([
      "ollama",
      "vertex",
      "openai",
      "anthropic",
      "google",
      "openrouter",
      "groq",
      "mistral",
      "xai",
      "deepseek",
      "cohere",
      "azure",
      "bedrock",
      "together",
      "fireworks",
      "watsonx",
      "sap-ai-core",
      "vertex-anthropic",
      "huggingface",
      "baseten",
      "nebius",
      "upstage",
      "ai21",
      "siliconflow",
      "sarvam",
      "deepinfra",
      "sambanova",
      "aimlapi",
      "clova",
      "featherless",
      "telnyx",
      "apertis",
      "doubleword",
      "azure-foundry",
      "runpod"
    ]);
    expect(LIVE_MATRIX_VENDORS.filter((profile) => !profile.billed).map((profile) => profile.vendor)).toEqual(["ollama"]);
    const names = LIVE_MATRIX_VENDORS.flatMap((profile) => [profile.vendor, ...profile.aliases]);
    expect(new Set(names).size).toBe(names.length);
  });

  it("names, for every routed vendor and alias, the variables the router reads for its default model", () => {
    for (const profile of LIVE_MATRIX_VENDORS) {
      if (profile.vendor === "ollama") continue;
      const spec = profile.id(profile.defaultModel);
      if (profile.vendor === "vertex") {
        // `vertex:` is createLiveModel's route, not describeModelRoute's; it reads the first credential variable set.
        expect(spec).toBe("vertex:gemini-3.5-flash");
        expect(profile.env.flat().every((name) => (VERTEX_CREDENTIAL_ENV_KEYS as readonly string[]).includes(name))).toBe(true);
        continue;
      }
      const route = describeModelRoute(spec, { env: {} });
      expect(route.model, spec).toBe(profile.defaultModel);
      for (const option of profile.env) {
        for (const group of route.requiredEnv) expect(group.some((name) => option.includes(name)), `${spec}: ${option.join("+")} vs ${group.join("|")}`).toBe(true);
      }
      for (const alias of profile.aliases) {
        expect(describeModelRoute(`${alias}:${profile.defaultModel}`, { env: {} }).requiredEnv, `${profile.vendor} alias ${alias}`).toEqual(route.requiredEnv);
      }
    }
  });
});

describe("liveModelMatrix", () => {
  it("with no variables skips every vendor, and each reason names the missing variable", () => {
    const matrix = byVendor(liveModelMatrix({ env: {}, fetch: noNetwork }));
    expect([...matrix.keys()]).toEqual(VENDORS);
    expect([...matrix.values()].every((entry) => !entry.available)).toBe(true);
    expect(matrix.get("openai")).toMatchObject({
      model: "openai:gpt-4o-mini",
      envKeys: ["OPENAI_API_KEY"],
      available: false,
      reason: "OPENAI_API_KEY missing",
      billed: true,
      title: "openai (openai:gpt-4o-mini) skipped: OPENAI_API_KEY missing"
    });
    expect(matrix.get("ollama")).toMatchObject({
      model: "ollama/qwen2.5:0.5b",
      billed: false,
      reason: "OMEGA_TEST_OLLAMA_URL missing (or await probeLiveModelMatrix() to look for a local server)"
    });
    expect(matrix.get("vertex")?.reason).toBe("OMEGA_VERTEX_CREDS missing");
    expect(matrix.get("cohere")?.reason).toBe("COHERE_API_KEY missing (or set CO_API_KEY)");
    expect(matrix.get("azure")?.reason).toBe("AZURE_OPENAI_API_KEY and AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_DEPLOYMENT missing");
    expect(matrix.get("bedrock")?.reason).toBe(
      "AWS_BEARER_TOKEN_BEDROCK and AWS_REGION missing (or set AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY + AWS_REGION)"
    );
    expect(matrix.get("together")?.model).toBe("togetherai:meta-llama/Llama-3.3-70B-Instruct-Turbo");
    expect(matrix.get("fireworks")?.model).toBe("fireworks-ai:accounts/fireworks/models/gpt-oss-120b");
    expect(matrix.get("watsonx")?.reason).toBe("WATSONX_AI_APIKEY and WATSONX_AI_PROJECT_ID missing");
  });

  it("makes a vendor available when every variable of one set is set and not blank", () => {
    const env = { OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "  ", CO_API_KEY: "k", AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "secret" };
    const matrix = byVendor(liveModelMatrix({ env }));
    const openai = matrix.get("openai")!;
    expect(openai).toMatchObject({ available: true, envKeys: ["OPENAI_API_KEY"], title: "openai (openai:gpt-4o-mini)" });
    expect("reason" in openai).toBe(false);
    expect(matrix.get("anthropic")).toMatchObject({ available: false, reason: "ANTHROPIC_API_KEY missing" });
    expect(matrix.get("cohere")).toMatchObject({ available: true, envKeys: ["CO_API_KEY"] });
    // The reason names the set closest to complete, and the envKeys are that set.
    expect(matrix.get("bedrock")).toMatchObject({
      available: false,
      envKeys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
      reason: "AWS_REGION missing (or set AWS_BEARER_TOKEN_BEDROCK + AWS_REGION)"
    });
    expect(byVendor(liveModelMatrix({ env: { ...env, AWS_REGION: "us-east-1" } })).get("bedrock")?.available).toBe(true);
    expect(byVendor(liveModelMatrix({ env: { OMEGA_TEST_OLLAMA_URL: "http://127.0.0.1:11434" } })).get("ollama")).toMatchObject({
      available: true,
      envKeys: ["OMEGA_TEST_OLLAMA_URL"]
    });
  });

  it("runs only the vendors OMEGA_LIVE_VENDORS names, by name or alias; the vendors option replaces it", () => {
    const keys = { OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k", GROQ_API_KEY: "k" };
    const filtered = byVendor(liveModelMatrix({ env: { ...keys, OMEGA_LIVE_VENDORS: " openai, Claude ,," } }));
    expect(filtered.get("openai")?.available).toBe(true);
    expect(filtered.get("anthropic")?.available).toBe(true);
    expect(filtered.get("groq")).toMatchObject({ available: false, reason: "not in OMEGA_LIVE_VENDORS" });
    // The filter is reported before a missing key: the vendor was not asked for.
    expect(filtered.get("mistral")?.reason).toBe("not in OMEGA_LIVE_VENDORS");
    const option = byVendor(liveModelMatrix({ env: { ...keys, OMEGA_LIVE_VENDORS: "openai" }, vendors: ["groq"] }));
    expect(option.get("groq")?.available).toBe(true);
    expect(option.get("openai")?.reason).toBe("not in the vendors option");
    for (const all of ["all", "", " , "]) {
      expect(liveModelMatrix({ env: { ...keys, OMEGA_LIVE_VENDORS: all } }).filter((entry) => entry.available).map((entry) => entry.vendor)).toEqual([
        "openai",
        "anthropic",
        "groq"
      ]);
    }
  });

  it("throws on a vendor name it does not know, so a typo cannot select nothing", () => {
    expect(() => liveModelMatrix({ env: { OMEGA_LIVE_VENDORS: "openai,opneai" } })).toThrow(
      /^OMEGA_LIVE_VENDORS names "opneai", which is not a live matrix vendor\. Known: ollama, vertex, openai, .*, runpod, or all\.$/
    );
    expect(() => liveModelMatrix({ env: {}, vendors: ["gpt"] })).toThrow(/^The vendors option names "gpt"/);
    expect(() => liveModelMatrix({ env: {}, models: { opneai: "x" } })).toThrow(/^The models option names "opneai", which is not a live matrix vendor\./);
  });

  it("takes the model from the option, then OMEGA_LIVE_MODEL_<VENDOR>, then the vendor's model variable, then the default", () => {
    const models = (env: Record<string, string>, options: { models?: Record<string, string> } = {}) =>
      byVendor(liveModelMatrix({ env, ...options }));
    expect(models({ OMEGA_LIVE_MODEL_OPENAI: " gpt-4.1-nano " }).get("openai")?.model).toBe("openai:gpt-4.1-nano");
    expect(models({ OMEGA_LIVE_MODEL_OPENAI: "  " }).get("openai")?.model).toBe("openai:gpt-4o-mini");
    expect(models({ OMEGA_LIVE_MODEL_OPENAI: "gpt-4.1-nano" }, { models: { openai: "gpt-5.4-nano" } }).get("openai")?.model).toBe("openai:gpt-5.4-nano");
    expect(models({ OMEGA_LIVE_MODEL_SAP_AI_CORE: "anthropic--claude-4.5-sonnet" }).get("sap-ai-core")?.model).toBe("sap-ai-core:anthropic--claude-4.5-sonnet");
    expect(models({ OMEGA_LIVE_MODEL_OLLAMA: "qwen2.5:3b" }).get("ollama")?.model).toBe("ollama/qwen2.5:3b");
    expect(models({ AZURE_OPENAI_DEPLOYMENT: "team-gpt" }).get("azure")?.model).toBe("azure:team-gpt");
    expect(models({ AZURE_OPENAI_DEPLOYMENT: "team-gpt", OMEGA_LIVE_MODEL_AZURE: "other" }).get("azure")?.model).toBe("azure:other");
    expect(models({}).get("azure")?.model).toBe("azure:gpt-4.1-mini");
  });

  it("under requireOptIn, holds back a billed vendor until OMEGA_LIVE_MATRIX=1, never a local server", () => {
    const env = { OPENAI_API_KEY: "k", OMEGA_TEST_OLLAMA_URL: "http://127.0.0.1:11434" };
    const held = byVendor(liveModelMatrix({ env, requireOptIn: true }));
    expect(held.get("openai")).toMatchObject({ available: false, reason: "billed: set OMEGA_LIVE_MATRIX=1 to run it" });
    expect(held.get("ollama")?.available).toBe(true);
    expect(held.get("anthropic")?.reason).toBe("ANTHROPIC_API_KEY missing");
    expect(byVendor(liveModelMatrix({ env: { ...env, OMEGA_LIVE_MATRIX: "true" }, requireOptIn: true })).get("openai")?.available).toBe(false);
    expect(byVendor(liveModelMatrix({ env: { ...env, OMEGA_LIVE_MATRIX: "1" }, requireOptIn: true })).get("openai")?.available).toBe(true);
    expect(byVendor(liveModelMatrix({ env })).get("openai")?.available).toBe(true);
  });
});

describe("liveMatrixSummary", () => {
  it("names every vendor that ran and every vendor skipped, with the reason", () => {
    const summary = liveMatrixSummary(liveModelMatrix({ env: { OPENAI_API_KEY: "k", OMEGA_VERTEX_CREDS: "/keys/sa.json" } }));
    expect(summary).toMatch(/^live vendors: 2 run \(vertex, openai\), 33 skipped \(ollama: OMEGA_TEST_OLLAMA_URL missing \(or await /);
    expect(summary).toContain("; anthropic: ANTHROPIC_API_KEY missing; google: GEMINI_API_KEY missing;");
    expect(summary).toMatch(/; runpod: RUNPOD_API_KEY and RUNPOD_ENDPOINT_ID missing\)$/);
    expect(liveMatrixSummary(liveModelMatrix({ env: {} }))).toMatch(/^live vendors: 0 run, 35 skipped \(ollama: /);
    expect(liveMatrixSummary(liveModelMatrix({ env: {}, table: [FAKE, { ...FAKE, vendor: "other" }] }))).toBe("live vendors: 2 run (fake, other), 0 skipped");
    expect(liveMatrixSummary([])).toBe("live vendors: 0 run, 0 skipped");
  });
});

describe("output caps for limited vendors", () => {
  function recording(vendor: string) {
    const seen: Array<number | undefined> = [];
    const profile: LiveVendorProfile = { ...FAKE, vendor, build: () => ({ id: `${vendor}:m`, supports: ["text"], generate: async (r: ModelRequest) => { seen.push(r.maxOutputTokens); return { content: "ok" }; } }) };
    const [entry] = liveModelMatrix({ env: {}, table: [profile] });
    return { model: entry!.createModel(), seen };
  }
  it.each([["groq", 1024], ["cohere", 1024], ["openrouter", 256]])("%s: a request with no cap or a larger one is clamped to %i, a smaller one is kept", async (vendor, cap) => {
    const { model, seen } = recording(vendor);
    await model.generate(request("a"));
    await model.generate({ ...request("b"), maxOutputTokens: 4096 });
    await model.generate({ ...request("c"), maxOutputTokens: 64 });
    expect(seen).toEqual([cap, cap, 64]);
    expect(model.id).toBe(`${vendor}:m`);
    expect(model.calls).toBe(3);
  });
  // Round 2, row 13: the deliverables scenario asks Groq for 1,024 output tokens (liveOutputCap), but the matrix
  // clamped every Groq request to 512 underneath it, so the document's JSON was cut off. A scenario's own cap must
  // be the one that applies: the matrix cap is a ceiling for requests that name none, never lower than the tier's.
  it.each(Object.keys(LIVE_MATRIX_OUTPUT_CAPS))("%s: the matrix cap is never lower than the cap a live scenario asks for", (vendor) => {
    expect(LIVE_MATRIX_OUTPUT_CAPS[vendor]).toBeGreaterThanOrEqual(liveOutputCap(vendor) ?? 0);
  });
  it("clamps a streamed request too, so a streaming scenario cannot ask a limited tier for more", async () => {
    const seen: Array<number | undefined> = [];
    const profile: LiveVendorProfile = {
      ...FAKE,
      vendor: "groq",
      build: () => ({
        id: "groq:m",
        supports: ["text"],
        generate: async () => ({ content: "ok" }),
        stream: async function* (r: ModelRequest) { seen.push(r.maxOutputTokens); yield { type: "text-delta", text: "ok" } as never; }
      })
    };
    const [entry] = liveModelMatrix({ env: {}, table: [profile] });
    const model = entry!.createModel({ stream: true });
    for await (const _ of model.stream!({ ...request("a"), maxOutputTokens: 8192 })) void _;
    for await (const _ of model.stream!({ ...request("b"), maxOutputTokens: 64 })) void _;
    expect(seen).toEqual([LIVE_MATRIX_OUTPUT_CAPS["groq"], 64]);
  });
  it("leaves an unlimited vendor's request untouched", async () => {
    const { model, seen } = recording("openai");
    await model.generate({ ...request("a"), maxOutputTokens: 4096 });
    await model.generate(request("b"));
    expect(seen).toEqual([4096, undefined]);
  });
});

describe("createModel", () => {
  it("caps each model at 20 calls by default, with a fresh budget per createModel()", async () => {
    const [fake] = liveModelMatrix({ env: {}, table: [FAKE] });
    const model = fake!.createModel();
    expect(model.id).toBe("fake:m");
    for (let call = 1; call <= 20; call += 1) await model.generate(request(String(call)));
    await expect(model.generate(request("21"))).rejects.toThrow('Live call budget: "live-matrix fake" may make at most 20 model call(s); refusing call 21.');
    expect(model.calls).toBe(20);
    const fresh = fake!.createModel({ maxCalls: 1, label: "one test" });
    await fresh.generate(request("1"));
    await expect(fresh.generate(request("2"))).rejects.toThrow('Live call budget: "one test" may make at most 1 model call(s); refusing call 2.');
    const [capped] = liveModelMatrix({ env: {}, table: [FAKE], maxCalls: 2 });
    const two = capped!.createModel();
    await two.generate(request("1"));
    await two.generate(request("2"));
    await expect(two.generate(request("3"))).rejects.toThrow(/at most 2 model call\(s\); refusing call 3\./);
  });

  it("refuses to build a vendor that is not available, with the reason", () => {
    const openai = byVendor(liveModelMatrix({ env: {} })).get("openai")!;
    expect(() => openai.createModel()).toThrow("liveModelMatrix: openai is not available: OPENAI_API_KEY missing.");
  });

  it("builds the real provider through the router, with the matrix's fetch, behind the cap", async () => {
    const { urls, fetch } = recordingFetch();
    const openai = byVendor(liveModelMatrix({ env: { OPENAI_API_KEY: "placeholder" }, fetch })).get("openai")!;
    const model = openai.createModel();
    expect(model.id).toBe("openai:gpt-4o-mini");
    expect(model.stream).toBeUndefined();
    await expect(model.generate(request("hi"))).rejects.toThrow(/418/);
    expect(urls).toEqual(["https://api.openai.com/v1/responses"]);
    expect(model.calls).toBe(1);

    const ollama = recordingFetch();
    const local = byVendor(liveModelMatrix({ env: { OMEGA_TEST_OLLAMA_URL: "http://box:7/" }, fetch: ollama.fetch })).get("ollama")!.createModel();
    expect(local.id).toBe("ollama/qwen2.5:0.5b");
    await expect(local.generate(request("hi"))).rejects.toThrow(/418/);
    expect(ollama.urls).toEqual(["http://box:7/api/chat"]);
  });
});

describe("probeLiveModelMatrix", () => {
  it("finds a local Ollama that has the model, with no variable set", async () => {
    const { urls, fetch } = ollamaTags(["llama3.2:1b", "qwen2.5:0.5b"]);
    const ollama = byVendor(await probeLiveModelMatrix({ env: {}, fetch })).get("ollama");
    expect(ollama).toMatchObject({ available: true, envKeys: [], title: "ollama (ollama/qwen2.5:0.5b)" });
    expect(urls).toEqual(["http://127.0.0.1:11434/api/tags"]);
    const latest = ollamaTags(["qwen2.5:3b:latest"]);
    const named = byVendor(await probeLiveModelMatrix({ env: { OMEGA_LIVE_MODEL_OLLAMA: "qwen2.5:3b", OMEGA_TEST_OLLAMA_URL: "http://box:7" }, fetch: latest.fetch }));
    expect(named.get("ollama")).toMatchObject({ available: true, envKeys: ["OMEGA_TEST_OLLAMA_URL"] });
    expect(latest.urls).toEqual(["http://box:7/api/tags"]);
  });

  it("says why Ollama is skipped: not answering, an error status, or the model not pulled", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;
    expect(byVendor(await probeLiveModelMatrix({ env: {}, fetch: down })).get("ollama")?.reason).toBe("no Ollama answered at http://127.0.0.1:11434");
    const notFound = ollamaTags([], 404);
    expect(byVendor(await probeLiveModelMatrix({ env: {}, fetch: notFound.fetch })).get("ollama")?.reason).toBe(
      "no Ollama answered at http://127.0.0.1:11434 (GET /api/tags returned 404)"
    );
    const other = ollamaTags(["llama3.2:1b"]);
    expect(byVendor(await probeLiveModelMatrix({ env: { OMEGA_TEST_OLLAMA_URL: "http://box:7" }, fetch: other.fetch })).get("ollama")).toMatchObject({
      available: false,
      envKeys: ["OMEGA_TEST_OLLAMA_URL"],
      reason: "Ollama at http://box:7 has no qwen2.5:0.5b (ollama pull qwen2.5:0.5b)"
    });
  });

  it("probes only selected vendors, and leaves the others to their variables", async () => {
    const matrix = byVendor(await probeLiveModelMatrix({ env: { OMEGA_LIVE_VENDORS: "openai", OPENAI_API_KEY: "k" }, fetch: noNetwork }));
    expect(matrix.get("ollama")?.reason).toBe("not in OMEGA_LIVE_VENDORS");
    expect(matrix.get("openai")?.available).toBe(true);
  });
});
