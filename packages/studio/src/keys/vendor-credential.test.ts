// The one helper behind Studio's vendor-credential refusal (STUDIO-TRY-OPTOUT-R2-2): which vendor:model ids it refuses,
// on what Core's own route description says a call needs (describeModelRoute's first requiredEnv group, never a copy of
// Core's variable names), and the provider it hands the init companion and the protected loader for a refused id. Node-only: no
// request is made and no credential is read from a file; keys are made-up values built at run time. The helper is read from
// the module namespace, so RED stays collectable before its exports exist.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeModelRoute } from "@omega/core";
import * as oneKey from "./one-key.js";

// Real describeModelRoute unless a test overrides one answer (a local vendor whose route is not in Core's tables by name).
vi.mock("@omega/core", async (original) => {
  const actual = await original<typeof import("@omega/core")>();
  return { ...actual, describeModelRoute: vi.fn(actual.describeModelRoute) };
});

const OWN = ["vendor", "synthetic", "unit"].join("-");
const GATEWAY_KEY = ["sk", "agentcc", "vendor-credential", "synthetic"].join("-");

let globalFetch: ReturnType<typeof unreachableFetch>;
function unreachableFetch() {
  return vi.fn<typeof fetch>(async () => { throw new Error("No request may be made"); });
}

beforeEach(() => {
  globalFetch = unreachableFetch();
  vi.stubGlobal("fetch", globalFetch);
  for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "AGENTCC_API_KEY"]) vi.stubEnv(name, undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("studioVendorCredentialRefusal (the gate off)", () => {
  it.each([
    ["openai:gpt-4o-mini", "OPENAI_API_KEY"],
    ["anthropic:claude-sonnet-4-6", "ANTHROPIC_API_KEY"],
    ["google:gemini-3.5-flash", "GEMINI_API_KEY or GOOGLE_API_KEY"],
    ["gemini:gemini-3.5-flash", "GEMINI_API_KEY or GOOGLE_API_KEY"],
    ["groq:llama-3.3-70b-versatile", "GROQ_API_KEY"],
    ["OpenAI:gpt-4o-mini", "OPENAI_API_KEY"]
  ])("refuses %s, naming %s, when its vendor has no credential", (model, variables) => {
    expect(oneKey.studioVendorCredentialRefusal(model, {}, false)).toBe(`No credential for ${model}: set ${variables}.`);
    expect(oneKey.studioVendorCredentialRefusal(model, { AGENTCC_API_KEY: GATEWAY_KEY }, false)).toBe(`No credential for ${model}: set ${variables}.`);
  });

  it("is satisfied by any one variable of the credential group, and by nothing else", () => {
    expect(oneKey.studioVendorCredentialRefusal("google:gemini-3.5-flash", { GEMINI_API_KEY: OWN }, false)).toBeUndefined();
    expect(oneKey.studioVendorCredentialRefusal("google:gemini-3.5-flash", { GOOGLE_API_KEY: OWN }, false)).toBeUndefined();
    expect(oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", { OPENAI_API_KEY: OWN }, false)).toBeUndefined();
    expect(oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", { GROQ_API_KEY: OWN }, false)).toMatch(/OPENAI_API_KEY/);
    expect(oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", { OPENAI_API_KEY: "" }, false)).toMatch(/OPENAI_API_KEY/);
    expect(oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", { OPENAI_API_KEY: undefined }, false)).toMatch(/OPENAI_API_KEY/);
  });

  it("never carries a credential's value", () => {
    const text = oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", { AGENTCC_API_KEY: GATEWAY_KEY, GROQ_API_KEY: OWN }, false) ?? "";
    expect(text).not.toContain(GATEWAY_KEY);
    expect(text).not.toContain(OWN);
  });

  it("leaves alone what is not a vendor id Core builds directly from a credential", () => {
    for (const model of [
      "futureagi:openai/gpt-4o-mini", "FutureAGI:openai/gpt-4o-mini", "gpt-4o-mini", "", ":x", "openai:", "no-such-vendor:some-model",
      "ollama:llama3.2", "vertex:gemini-3.5-flash", "bedrock:anthropic.claude-3-haiku",
      "watsonx:ibm/granite-3-8b-instruct", "cohere:command-r-plus"
    ]) {
      expect(oneKey.studioVendorCredentialRefusal(model, {}, false), JSON.stringify(model)).toBeUndefined();
    }
  });

  it("with the route on, a gateway key alone satisfies Core's gateway leg and no key at all is still refused", () => {
    expect(oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", { AGENTCC_API_KEY: GATEWAY_KEY }, true)).toBeUndefined();
    expect(oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", {}, true)).toBe("No credential for openai:gpt-4o-mini: set OPENAI_API_KEY.");
    expect(describeModelRoute).toHaveBeenLastCalledWith("openai:gpt-4o-mini", { env: {} });
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("defaults to the gate Studio ships (on)", () => {
    expect(oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", {})).toBe("No credential for openai:gpt-4o-mini: set OPENAI_API_KEY.");
  });

  it("does not refuse a local server (a loopback request URL) for want of an optional key", () => {
    vi.mocked(describeModelRoute).mockReturnValueOnce({
      vendor: "localvendor", model: "m", source: "models.dev", wire: "chat-completions",
      requestUrl: "http://127.0.0.1:1234/v1/chat/completions", requiredEnv: [["LOCALVENDOR_API_KEY"]]
    });
    expect(oneKey.studioVendorCredentialRefusal("localvendor:m", {}, false)).toBeUndefined();
    vi.mocked(describeModelRoute).mockReturnValueOnce({
      vendor: "hostedvendor", model: "m", source: "models.dev", wire: "chat-completions",
      requestUrl: "https://api.hostedvendor.example.test/v1/chat/completions", requiredEnv: [["HOSTEDVENDOR_API_KEY"]]
    });
    expect(oneKey.studioVendorCredentialRefusal("hostedvendor:m", {}, false)).toBe("No credential for hostedvendor:m: set HOSTEDVENDOR_API_KEY.");
  });

  it("gates only the first (credential) group: a later group is a location Core reports itself", () => {
    vi.mocked(describeModelRoute).mockReturnValueOnce({
      vendor: "twogroups", model: "m", source: "omega", wire: "chat-completions",
      requestUrl: "https://twogroups.example.test/v1/chat/completions", requiredEnv: [["TWOGROUPS_API_KEY"], ["TWOGROUPS_ENDPOINT"]]
    });
    expect(oneKey.studioVendorCredentialRefusal("twogroups:m", { TWOGROUPS_API_KEY: OWN }, false)).toBeUndefined();
    vi.mocked(describeModelRoute).mockReturnValueOnce({
      vendor: "twogroups", model: "m", source: "omega", wire: "chat-completions",
      requestUrl: "https://twogroups.example.test/v1/chat/completions", requiredEnv: [["TWOGROUPS_API_KEY"], ["TWOGROUPS_ENDPOINT"]]
    });
    expect(oneKey.studioVendorCredentialRefusal("twogroups:m", { TWOGROUPS_ENDPOINT: "https://x.example.test" }, false)).toBe("No credential for twogroups:m: set TWOGROUPS_API_KEY.");
  });

  it("leaves a native-protocol vendor to Core: its builder reads more credential variables than the description lists", () => {
    vi.mocked(describeModelRoute).mockReturnValueOnce({
      vendor: "watsonx", model: "ibm/granite-3-8b-instruct", source: "native",
      requiredEnv: [["WATSONX_AI_APIKEY"], ["WATSONX_AI_PROJECT_ID"]]
    });
    expect(oneKey.studioVendorCredentialRefusal("watsonx:ibm/granite-3-8b-instruct", { WATSONX_APIKEY: OWN, WATSONX_AI_PROJECT_ID: OWN }, false)).toBeUndefined();
  });

  it("leaves a route with no request URL yet to Core: nothing can be sent, and Core names what is missing", () => {
    vi.mocked(describeModelRoute).mockReturnValueOnce({
      vendor: "urlonly", model: "m", source: "models.dev", wire: "chat-completions", requiredEnv: [["URLONLY_BASE_URL"]]
    });
    expect(oneKey.studioVendorCredentialRefusal("urlonly:m", {}, false)).toBeUndefined();
  });

  it("asks for the leg Studio's own factory call takes (oneKey: false), never the gateway leg Core would infer from a gateway key", () => {
    // Core r16e describes the one-key gateway leg when the option is absent and only a gateway key is set.
    vi.mocked(describeModelRoute).mockImplementationOnce((_spec, options) =>
      (options as { readonly oneKey?: boolean } | undefined)?.oneKey === false
        ? { vendor: "openai", model: "gpt-4o-mini", source: "omega", wire: "responses",
            requestUrl: "https://api.openai.com/v1/responses", requiredEnv: [["OPENAI_API_KEY"]] }
        : { vendor: "openai", model: "openai/gpt-4o-mini", source: "omega", wire: "chat-completions",
            requestUrl: "https://gateway.example.test/v1/chat/completions", requiredEnv: [["AGENTCC_API_KEY"]] });
    expect(oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", { AGENTCC_API_KEY: GATEWAY_KEY }, false))
      .toBe("No credential for openai:gpt-4o-mini: set OPENAI_API_KEY.");
  });

  it("asks Core which variables, with the environment it was given, and never builds a provider", () => {
    const env = { AGENTCC_API_KEY: GATEWAY_KEY };
    oneKey.studioVendorCredentialRefusal("openai:gpt-4o-mini", env, false);
    expect(describeModelRoute).toHaveBeenLastCalledWith("openai:gpt-4o-mini", { env, oneKey: false });
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe("isStudioNoCredentialError", () => {
  it("recognises the refusal by its code, whichever copy of the module raised it", () => {
    expect(oneKey.isStudioNoCredentialError(Object.assign(new Error("x"), { code: "STUDIO_NO_VENDOR_CREDENTIAL" }))).toBe(true);
    expect(oneKey.isStudioNoCredentialError(new Error("x"))).toBe(false);
    expect(oneKey.isStudioNoCredentialError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe(false);
    expect(oneKey.isStudioNoCredentialError({ code: "STUDIO_NO_VENDOR_CREDENTIAL", message: "not an Error" })).toBe(false);
    expect(oneKey.isStudioNoCredentialError(undefined)).toBe(false);
    expect(oneKey.isStudioNoCredentialError("STUDIO_NO_VENDOR_CREDENTIAL")).toBe(false);
  });
});

describe("studioModelProvider (what the init companion and the protected loader register)", () => {
  // The request Try sends a provider (call-try/try-model.ts), so Core's provider takes it as a real call.
  const probe = {
    agent: { id: "probe", name: "Probe", model: "openai:gpt-4o-mini", instructions: "Answer briefly." },
    messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"], signal: AbortSignal.timeout(2_000)
  };

  it("never throws at load for a model with no credential: it registers a provider under the model id that refuses each call", async () => {
    const provider = oneKey.studioModelProvider("openai:gpt-4o-mini");
    expect(provider.id).toBe("openai:gpt-4o-mini");
    const failure = await provider.generate(probe as never).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("No credential for openai:gpt-4o-mini: set OPENAI_API_KEY.");
    expect(oneKey.isStudioNoCredentialError(failure)).toBe(true);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("claims every modality, so no modality check answers before the credential does", () => {
    expect([...oneKey.studioModelProvider("openai:gpt-4o-mini").supports].sort()).toEqual(["audio", "event", "file", "image", "text", "video"]);
  });

  it("registers Core's own provider when the credential is in the environment, built from it and making no request", () => {
    vi.stubEnv("OPENAI_API_KEY", OWN);
    const provider = oneKey.studioModelProvider("openai:gpt-4o-mini");
    expect(provider.id).toBe("openai:gpt-4o-mini");
    expect(globalFetch).not.toHaveBeenCalled();
    // Core's provider reaches the wire; the refusing one never does. Calling it would be a request, so the proof is its failure type.
    return provider.generate(probe as never).then(() => undefined, (error: unknown) => error).then((failure) => {
      expect(oneKey.isStudioNoCredentialError(failure)).toBe(false);
      expect(globalFetch).toHaveBeenCalled();
    });
  });

  it("leaves a model Core cannot build to Core's own error, swallowed at load by the caller as before", () => {
    expect(() => oneKey.studioModelProvider("no-such-vendor:some-model")).toThrow(/Unknown model vendor/);
  });

  it("leaves futureagi: to Core's own refusal (the gate's opt-out cannot apply), as before", () => {
    expect(() => oneKey.studioModelProvider("futureagi:openai/gpt-4o-mini")).toThrow(/futureagi/);
  });
});
