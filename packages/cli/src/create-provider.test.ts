import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { withProviderId } from "./cli-model-providers.js";
import { createProvider } from "./index.js";

/**
 * `createProvider` is the CLI's model-provider factory (used by `omega serve` and the code-worker
 * chat path the Terminal-Bench bridge drives). It historically only spoke `echo` and OpenAI-compatible
 * `chat-completions`; these tests cover the NEW native `anthropic` kind (Anthropic's /v1/messages is
 * not OpenAI-compatible, so it needs its own provider) plus the unchanged existing kinds.
 */
describe("createProvider (CLI model-provider factory)", () => {
  it("defaults to the echo provider when no --provider is given", () => {
    const setup = createProvider([], {});
    expect(setup.id).toBe("echo");
    expect(setup.provider.supports).toContain("text");
  });

  it("builds an OpenAI-compatible chat-completions provider from --base-url/--model/--api-key-env", () => {
    const setup = createProvider(
      ["--provider", "chat-completions", "--provider-id", "gw", "--base-url", "https://api.example/v1", "--model", "gpt-4o-mini", "--api-key-env", "TEST_KEY"],
      { TEST_KEY: "sk-test" }
    );
    expect(setup.id).toBe("gw");
    expect(setup.provider.id).toBe("gw");
  });

  it("builds a NATIVE anthropic provider (id from --provider-id, key from --api-key-env)", () => {
    const setup = createProvider(
      ["--provider", "anthropic", "--provider-id", "omega-tb", "--model", "claude-sonnet-4-6", "--api-key-env", "TEST_ANTHROPIC_KEY"],
      { TEST_ANTHROPIC_KEY: "sk-ant-test" }
    );
    expect(setup.id).toBe("omega-tb");
    expect(setup.provider.id).toBe("omega-tb");
    expect(setup.provider.supports).toContain("text"); // Anthropic provider advertises text+image+file
  });

  it("defaults the anthropic provider id and key env when omitted", () => {
    const setup = createProvider(["--provider", "anthropic", "--model", "claude-sonnet-4-6"], { ANTHROPIC_API_KEY: "sk-ant-test" });
    expect(setup.id).toBe("omega-anthropic");
  });

  it("fails closed when the anthropic key env is unset", () => {
    expect(() => createProvider(["--provider", "anthropic", "--model", "claude-sonnet-4-6"], {})).toThrow(/Missing ANTHROPIC_API_KEY/);
  });

  it("requires a model for the anthropic provider", () => {
    expect(() => createProvider(["--provider", "anthropic", "--api-key-env", "K"], { K: "sk" })).toThrow(/Missing --model/);
  });

  it("rejects an unsupported provider kind", () => {
    expect(() => createProvider(["--provider", "nope"], {})).toThrow(/Unsupported provider/);
  });

  // doc:524: the one-shot commands (`omega worker`, `eval`, ...) took echo, chat-completions and
  // anthropic only, so a worker could not serve Vertex AI or any other vendor `omega chat` reaches.
  // A made-up key: building the provider reads it but signs nothing and calls nothing.
  const fakeKey = JSON.stringify({ client_email: "worker@example.iam.gserviceaccount.com", private_key: "not-a-real-key", project_id: "key-project" });

  it("builds a Vertex provider from a service account, without a network call", () => {
    const setup = createProvider(["--provider", "vertex", "--model", "gemini-3.5-flash"], { OMEGA_VERTEX_SA: fakeKey });
    expect(setup.id).toBe(setup.provider.id);
    expect(setup.id).toContain("gemini-3.5-flash");
    const renamed = createProvider(["--provider", "vertex", "--provider-id", "desk-model", "--project", "p1"], { GOOGLE_APPLICATION_CREDENTIALS: fakeKey });
    expect(renamed.id).toBe("desk-model");
    expect(renamed.provider.id).toBe("desk-model");
    expect(typeof renamed.provider.generate).toBe("function");
  });

  it.each(["creds-only", "creds-first", "blank-creds", "blank-creds-and-sa"])("--provider vertex resolves %s from a fake key file", (credentialCase) => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-provider-vertex-"));
    try {
      const file = path.join(dir, "sa.json");
      writeFileSync(file, fakeKey);
      const env = {
        "creds-only": { OMEGA_VERTEX_CREDS: file },
        "creds-first": { OMEGA_VERTEX_CREDS: file, OMEGA_VERTEX_SA: "/no/such/sa.json" },
        "blank-creds": { OMEGA_VERTEX_CREDS: " \t ", OMEGA_VERTEX_SA: file },
        "blank-creds-and-sa": { OMEGA_VERTEX_CREDS: " ", OMEGA_VERTEX_SA: " \t ", GOOGLE_APPLICATION_CREDENTIALS: file }
      }[credentialCase]!;
      expect(createProvider(["--provider", "vertex"], env).id).toBe("vertex:gemini-3.5-flash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps --service-account ahead of the env chain and does not try another account for invalid OMEGA_VERTEX_CREDS", () => {
    const env = { OMEGA_VERTEX_CREDS: "/no/such/creds.json", OMEGA_VERTEX_SA: fakeKey };
    expect(() => createProvider(["--provider", "vertex"], env)).toThrow(/no file exists/);
    expect(createProvider(["--provider", "vertex", "--service-account", fakeKey], env).id).toBe("vertex:gemini-3.5-flash");
  });

  it("reads a --service-account path relative to the working directory", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-vertex-sa-"));
    try {
      writeFileSync(path.join(dir, "sa.json"), fakeKey);
      const relative = path.relative(process.cwd(), path.join(dir, "sa.json"));
      expect(path.isAbsolute(relative)).toBe(false);
      const setup = createProvider(["--provider", "vertex", "--service-account", relative], {});
      expect(setup.id).toContain("gemini-3.5-flash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --provider-id used to rename through Object.create, so the provider's own methods ran with the
  // renamed object as `this`: a provider class with #private state threw on its first call.
  it("renames a provider with an explicit wrapper that runs the original instance", async () => {
    class PrivateStateProvider implements ModelProvider {
      readonly id = "vendor:model";
      readonly supports = ["text"] as const;
      readonly route = { providerId: "vendor", endpointId: "chat", modelId: "model" };
      #calls = 0;
      async generate(_request: ModelRequest): Promise<ModelResponse> {
        this.#calls += 1;
        return { content: `call ${this.#calls}` } as ModelResponse;
      }
      async *stream(_request: ModelRequest) {
        this.#calls += 1;
        yield { type: "text_delta", text: `stream ${this.#calls}` } as never;
      }
    }
    const inner = new PrivateStateProvider();
    const { id, provider } = withProviderId(inner, "spec-model");
    expect([id, provider.id, inner.id]).toEqual(["spec-model", "spec-model", "vendor:model"]);
    expect(Object.getPrototypeOf(provider)).toBe(Object.prototype);
    expect(provider.route).toEqual(inner.route);
    expect((await provider.generate({ messages: [] } as unknown as ModelRequest)).content).toBe("call 1");
    const events: unknown[] = [];
    for await (const event of provider.stream!({ messages: [] } as unknown as ModelRequest)) events.push(event);
    expect(events).toEqual([{ type: "text_delta", text: "stream 2" }]);
    expect(withProviderId(inner, undefined).provider).toBe(inner);
  });

  it("fails closed when the vertex provider has no service account or no project", () => {
    expect(() => createProvider(["--provider", "vertex"], {})).toThrow(/Missing a service account/);
    expect(() => createProvider(["--provider", "vertex"], {})).toThrow(/OMEGA_VERTEX_CREDS/);
    const noProject = JSON.stringify({ client_email: "a@b.c", private_key: "k" });
    expect(() => createProvider(["--provider", "vertex"], { OMEGA_VERTEX_SA: noProject })).toThrow(/Missing a Google Cloud project/);
  });

  it("builds the API-key vendors omega chat already reaches", () => {
    for (const kind of ["openai", "gemini", "groq", "openrouter", "xai", "deepseek", "mistral"]) {
      const setup = createProvider(["--provider", kind, "--model", "some-model", "--api-key-env", "K"], { K: "test-key" });
      expect(setup.id).toBe(`${kind}:some-model`);
    }
    expect(createProvider(["--provider", "openai", "--model", "m", "--provider-id", "spec-model"], {}).provider.id).toBe("spec-model");
    expect(() => createProvider(["--provider", "groq"], {})).toThrow(/Missing --model/);
    expect(() => createProvider(["--provider", "groq", "--model", "m", "--api-key-env", "UNSET"], {})).toThrow(/Missing UNSET/);
  });
});
