import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type StructuredResponsesOptions
} from "./index.js";

// OpenAI's other hosted tools on the Responses API: file_search (vector_store_ids, max_num_results, filters,
// ranking_options), code_interpreter (container) and image_generation (size, quality, background, output_format,
// partial_images). Each turn that uses one holds a `<tool>_call` output item that goes back as the API returned it.

const FILE_CALL = { type: "file_search_call", id: "fs_1", status: "completed", queries: ["omega"], results: null };
const CODE_CALL = { type: "code_interpreter_call", id: "ci_1", status: "completed", container_id: "cntr_1", code: "print(1)", outputs: [] };
const IMAGE_CALL = { type: "image_generation_call", id: "ig_1", status: "completed", result: "aGVsbG8=" };
const MESSAGE = {
  type: "message", id: "msg_1", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "Done.", annotations: [] }]
};

function request(messages?: Message[]): ModelRequest {
  return {
    agent: { id: "hosted", name: "Hosted", instructions: "Answer.", model: "test" },
    messages: messages ?? [{ role: "user", content: "Go." }],
    modalities: ["text"]
  };
}

function responses(options: unknown = {}, output: Record<string, unknown>[] = [FILE_CALL, MESSAGE]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      id: "resp_1", object: "response", model: "test", status: "completed", output,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
    });
  });
  const provider = new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://fixture.invalid/v1", fetch, ...(options as Partial<StructuredResponsesOptions>)
  });
  return { provider, bodies };
}

const hosted = (hostedTools: unknown) => ({ hostedTools });
const assistantOf = (response: ModelResponse): Message => ({
  role: "assistant", content: response.content, ...(response.metadata !== undefined ? { metadata: response.metadata } : {})
} as Message);

describe("OpenAI Responses hosted tools: file_search, code_interpreter, image_generation", () => {
  it("sends the file_search entry with the fields as the API names them", async () => {
    const { provider, bodies } = responses(hosted({
      fileSearch: {
        vectorStoreIds: ["vs_1", "vs_2"], maxNumResults: 5,
        filters: { type: "eq", key: "team", value: "core" },
        rankingOptions: { ranker: "auto", scoreThreshold: 0.4 }
      }
    }));
    await provider.generate(request());
    expect(bodies[0]!.tools).toEqual([{
      type: "file_search", vector_store_ids: ["vs_1", "vs_2"], max_num_results: 5,
      filters: { type: "eq", key: "team", value: "core" }, ranking_options: { ranker: "auto", score_threshold: 0.4 }
    }]);
  });

  it("sends a bare file_search entry with only the store ids", async () => {
    const { provider, bodies } = responses(hosted({ fileSearch: { vectorStoreIds: ["vs_1"] } }));
    await provider.generate(request());
    expect(bodies[0]!.tools).toEqual([{ type: "file_search", vector_store_ids: ["vs_1"] }]);
  });

  it("sends code_interpreter with an automatic container, or a named one", async () => {
    const auto = responses(hosted({ codeInterpreter: true }));
    await auto.provider.generate(request());
    expect(auto.bodies[0]!.tools).toEqual([{ type: "code_interpreter", container: { type: "auto" } }]);
    const files = responses(hosted({ codeInterpreter: { fileIds: ["file_1"] } }));
    await files.provider.generate(request());
    expect(files.bodies[0]!.tools).toEqual([{ type: "code_interpreter", container: { type: "auto", file_ids: ["file_1"] } }]);
    const named = responses(hosted({ codeInterpreter: { container: "cntr_9" } }));
    await named.provider.generate(request());
    expect(named.bodies[0]!.tools).toEqual([{ type: "code_interpreter", container: "cntr_9" }]);
  });

  it("sends image_generation bare, or with its options as the API names them", async () => {
    const bare = responses(hosted({ imageGeneration: true }));
    await bare.provider.generate(request());
    expect(bare.bodies[0]!.tools).toEqual([{ type: "image_generation" }]);
    const full = responses(hosted({
      imageGeneration: { size: "1024x1536", quality: "high", background: "transparent", outputFormat: "webp", partialImages: 2 }
    }));
    await full.provider.generate(request());
    expect(full.bodies[0]!.tools).toEqual([{
      type: "image_generation", size: "1024x1536", quality: "high", background: "transparent", output_format: "webp", partial_images: 2
    }]);
  });

  it("sends all four hosted tools in a fixed order after the function tools", async () => {
    const { provider, bodies } = responses(hosted({
      imageGeneration: true, codeInterpreter: true, fileSearch: { vectorStoreIds: ["vs_1"] }, webSearch: true
    }));
    await provider.generate({ ...request(), tools: [{ name: "lookup", description: "Look up.", inputSchema: { type: "object" } }] } as ModelRequest);
    expect((bodies[0]!.tools as { type: string }[]).map((tool) => tool.type)).toEqual([
      "function", "web_search", "file_search", "code_interpreter", "image_generation"
    ]);
  });

  it("rejects a value it cannot send, naming the option", () => {
    const build = (hostedTools: unknown) => () => responses(hosted(hostedTools));
    expect(build({ fileSearch: { vectorStoreIds: [] } })).toThrow(/fileSearch.vectorStoreIds/);
    expect(build({ fileSearch: {} })).toThrow(/fileSearch.vectorStoreIds/);
    expect(build({ fileSearch: { vectorStoreIds: ["vs_1", ""] } })).toThrow(/fileSearch.vectorStoreIds/);
    expect(build({ fileSearch: { vectorStoreIds: ["vs_1"], maxNumResults: 0 } })).toThrow(/maxNumResults/);
    expect(build({ fileSearch: { vectorStoreIds: ["vs_1"], maxNumResults: 51 } })).toThrow(/maxNumResults/);
    expect(build({ fileSearch: { vectorStoreIds: ["vs_1"], filters: "team" } })).toThrow(/filters/);
    expect(build({ fileSearch: { vectorStoreIds: ["vs_1"], rankingOptions: { scoreThreshold: 2 } } })).toThrow(/scoreThreshold/);
    expect(build({ fileSearch: { vectorStoreIds: ["vs_1"], surprise: 1 } })).toThrow(/surprise/);
    expect(build({ fileSearch: true })).toThrow(/fileSearch/);
    expect(build({ codeInterpreter: "on" })).toThrow(/codeInterpreter/);
    expect(build({ codeInterpreter: { container: "" } })).toThrow(/container/);
    expect(build({ codeInterpreter: { container: "cntr_9", fileIds: ["file_1"] } })).toThrow(/fileIds/);
    expect(build({ codeInterpreter: { fileIds: [3] } })).toThrow(/fileIds/);
    expect(build({ codeInterpreter: { surprise: 1 } })).toThrow(/surprise/);
    expect(build({ imageGeneration: { quality: "ultra" } })).toThrow(/quality/);
    expect(build({ imageGeneration: { background: "red" } })).toThrow(/background/);
    expect(build({ imageGeneration: { outputFormat: "gif" } })).toThrow(/outputFormat/);
    expect(build({ imageGeneration: { partialImages: 4 } })).toThrow(/partialImages/);
    expect(build({ imageGeneration: { size: 1024 } })).toThrow(/size/);
    expect(build({ imageGeneration: { surprise: 1 } })).toThrow(/surprise/);
    expect(build({ shellTool: true })).toThrow(/shellTool/);
  });

  it("(control) with no hosted option the body has no tools", async () => {
    const { provider, bodies } = responses();
    await provider.generate(request());
    expect(bodies[0]).not.toHaveProperty("tools");
  });

  for (const [name, call, key] of [
    ["file_search", FILE_CALL, { fileSearch: { vectorStoreIds: ["vs_1"] } }],
    ["code_interpreter", CODE_CALL, { codeInterpreter: true }],
    ["image_generation", IMAGE_CALL, { imageGeneration: true }]
  ] as const) {
    describe(name, () => {
      it("sends the kept turn back as the API returned it, call item included", async () => {
        const { provider, bodies } = responses(hosted(key), [call, MESSAGE]);
        const first = await provider.generate(request());
        await provider.generate(request([{ role: "user", content: "Go." }, assistantOf(first), { role: "user", content: "Again." }]));
        const input = bodies[1]!.input as Record<string, unknown>[];
        expect(input).toContainEqual(call);
        expect(input).toContainEqual(MESSAGE);
      });

      it("(control) rebuilds the turn from its text when the next request does not send the tool", async () => {
        const { provider } = responses(hosted(key), [call, MESSAGE]);
        const first = await provider.generate(request());
        const plain = responses();
        await plain.provider.generate(request([{ role: "user", content: "Go." }, assistantOf(first), { role: "user", content: "Again." }]));
        expect(JSON.stringify(plain.bodies[0]!.input)).not.toContain(String(call.type));
        expect(JSON.stringify(plain.bodies[0]!.input)).toContain("Done.");
      });
    });
  }

  it("reports a call count per hosted tool, never the results", async () => {
    const { provider } = responses(
      hosted({ fileSearch: { vectorStoreIds: ["vs_1"] }, codeInterpreter: true, imageGeneration: true }),
      [FILE_CALL, FILE_CALL, CODE_CALL, IMAGE_CALL, MESSAGE]
    );
    const response = await provider.generate(request());
    expect(response.metadata).toMatchObject({
      openaiHostedTools: { fileSearch: { calls: 2 }, codeInterpreter: { calls: 1 }, imageGeneration: { calls: 1 } }
    });
    expect(JSON.stringify(response.metadata?.openaiHostedTools)).not.toContain("aGVsbG8=");
    expect(response.metadata?.openaiHostedTools).not.toHaveProperty("webSearch");
  });

  it("(control) a turn that used no hosted tool keeps no hosted-tool metadata", async () => {
    const { provider } = responses(hosted({ fileSearch: { vectorStoreIds: ["vs_1"] } }), [MESSAGE]);
    const response = await provider.generate(request());
    expect(response.metadata).toBeUndefined();
  });

  it("a hard spend budget refuses each hosted tool", () => {
    for (const hostedTools of [{ fileSearch: { vectorStoreIds: ["vs_1"] } }, { codeInterpreter: true }, { imageGeneration: true }]) {
      const { provider } = responses(hosted(hostedTools));
      expect(() => (provider as ModelProvider).hardBudget!.estimateInputTokens(request())).toThrow(/Hard budgets cannot price OpenAI's hosted tools/);
    }
  });

  it("a Chat Completions provider throws for a Responses-only hosted tool instead of dropping it", () => {
    for (const hostedTools of [{ fileSearch: { vectorStoreIds: ["vs_1"] } }, { codeInterpreter: true }, { imageGeneration: true }]) {
      expect(() => new ChatCompletionsCompatibleProvider({
        id: "chat", model: "test", baseUrl: "https://fixture.invalid/v1", ...({ hostedTools } as object)
      })).toThrow(/hostedTools/);
    }
  });
});
