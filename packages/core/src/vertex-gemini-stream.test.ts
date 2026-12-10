import { describe, it, expect } from "vitest";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createVertexGeminiStreamingProvider, type VertexGeminiStreamingProviderOptions } from "./vertex-gemini-stream.js";
import type { ModelRequest, ModelStreamEvent } from "./types.js";

const sa = { client_email: "svc@proj.iam.gserviceaccount.com", private_key: "unused-with-tokenSource", token_uri: "https://oauth2.test/token" };

/** A fetch double: streaming returns an SSE body of the given native chunks; generate returns a single JSON. */
function makeFetch(opts: {
  readonly captured: { url?: string; body?: string; signal?: AbortSignal };
  readonly sseChunks?: readonly object[];
  readonly generateJson?: object;
}): typeof fetch {
  const encoder = new TextEncoder();
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const urlText = String(url);
    opts.captured.url = urlText;
    opts.captured.body = String(init?.body ?? "");
    if (init?.signal) opts.captured.signal = init.signal;
    if (urlText.includes(":streamGenerateContent")) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of opts.sseChunks ?? []) {
            // Real Vertex wire uses "data: <json>\r\n\r\n" — exercise CRLF normalization.
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\r\n\r\n`));
          }
          controller.close();
        }
      });
      return { ok: true, body };
    }
    return { ok: true, json: async () => opts.generateJson ?? {} };
  }) as unknown as typeof fetch;
}

function baseRequest(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "a", name: "a", instructions: "sys", model: "vertex:gemini-3.5-flash", tools: [] },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
    ...extra
  } as ModelRequest;
}

async function collect(iter: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("vertex-gemini-stream — native streaming provider", () => {
  it("keeps the compat provider id so it is a transparent swap-in", () => {
    const provider = createVertexGeminiStreamingProvider({ serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok" });
    expect(provider.id).toBe("vertex:gemini-3.5-flash");
    expect(provider.supports).toContain("text");
    expect(provider.honorsMaxOutputTokens).toBe(true);
  });

  it("streams incremental text deltas in order and reports usage on completion", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, sseChunks: [
        { candidates: [{ content: { role: "model", parts: [{ text: "Hello," }] } }] },
        { candidates: [{ content: { role: "model", parts: [{ text: " world" }] } }] },
        { candidates: [{ content: { role: "model", parts: [{ text: "!", thoughtSignature: "sig-final" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 } }
      ] })
    });
    const events = await collect(provider.stream!(baseRequest()));
    const deltas = events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content);
    expect(deltas).toEqual(["Hello,", " world", "!"]);
    expect(captured.url).toContain(":streamGenerateContent?alt=sse");
    const completed = events.find((e) => e.kind === "model.stream.completed");
    expect(completed?.response?.content).toBe("Hello, world!");
    expect(completed?.response?.usage).toEqual({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  });

  it("captures a function call's thoughtSignature into providerMetadata.google.thought_signature", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, sseChunks: [
        { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "/x" } }, thoughtSignature: "sig-abc" }] }, finishReason: "STOP" }] }
      ] })
    });
    const events = await collect(provider.stream!(baseRequest({ tools: [{ name: "read_file", description: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }] })));
    const toolCallEvent = events.find((e) => e.kind === "model.stream.tool_call");
    expect(toolCallEvent?.toolCall?.name).toBe("read_file");
    expect(toolCallEvent?.toolCall?.arguments).toEqual({ path: "/x" });
    expect(toolCallEvent?.toolCall?.providerMetadata).toEqual({ google: { thought_signature: "sig-abc" } });
  });

  it("gives every function call a distinct id across turns when Gemini sends none (red-team: all were call_0)", async () => {
    const ids: string[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      const captured: { url?: string; body?: string } = {};
      const provider = createVertexGeminiStreamingProvider({
        serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
        fetch: makeFetch({ captured, sseChunks: [
          { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "shell", args: { command: `echo ${turn}` } } }] }, finishReason: "STOP" }] }
        ] })
      });
      const events = await collect(provider.stream!(baseRequest({ tools: [{ name: "shell", description: "sh", inputSchema: { type: "object", properties: {} } }] })));
      ids.push(String(events.find((e) => e.kind === "model.stream.tool_call")?.toolCall?.id));
    }
    expect(new Set(ids).size).toBe(3);
  });

  it.each([
    ["auto", "AUTO"],
    ["none", "NONE"],
    ["required", "ANY"]
  ] as const)("maps toolChoice %s to Gemini function-calling mode %s and retains declarations", async (toolChoice, mode) => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa,
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok",
      fetch: makeFetch({
        captured,
        sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }]
      })
    });

    await collect(provider.stream!(baseRequest({
      toolChoice,
      messages: [
        { role: "user", content: "read the file" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "/x" } }]
        },
        { role: "tool", name: "read_file", toolCallId: "c1", content: "contents" }
      ],
      tools: [{
        name: "read_file",
        description: "read",
        inputSchema: { type: "object", properties: { path: { type: "string" } } }
      }]
    })));

    const body = JSON.parse(captured.body ?? "{}");
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode } });
    expect(body.tools).toEqual([{
      functionDeclarations: [{
        name: "read_file",
        description: "read",
        parameters: { type: "object", properties: { path: { type: "string" } } }
      }]
    }]);
    expect(body.contents[1].parts[0].functionCall).toEqual({
      name: "read_file",
      args: { path: "/x" }
    });
    expect(body.contents[2].parts[0].functionResponse).toEqual({
      name: "read_file",
      response: { result: "contents" }
    });
  });

  it.each(["generate", "stream"] as const)(
    "projects const-bound tool schemas onto the supported Gemini subset for %s",
    async (method) => {
      const captured: { url?: string; body?: string } = {};
      const provider = createVertexGeminiStreamingProvider({
        serviceAccount: sa,
        project: "p",
        location: "global",
        model: "gemini-3.5-flash",
        tokenSource: async () => "tok",
        fetch: makeFetch({
          captured,
          generateJson: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] },
          sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }]
        })
      });
      const request = baseRequest({
        tools: [{
          name: "submit_candidate_resolution",
          description: "submit",
          inputSchema: {
            type: "object",
            properties: {
              const: { type: "string", const: "literal-const-argument" },
              generationToken: { type: "string", const: "opaque-generation" },
              enabled: { type: "boolean", const: true },
              expectedPeriodCount: { type: "integer", const: 12 },
              receipt: {
                type: "object",
                properties: {
                  protocol: { type: "string", const: "omega-candidate-resolution/v1" }
                },
                additionalProperties: false
              }
            },
            required: ["const", "generationToken", "enabled", "expectedPeriodCount", "receipt"],
            additionalProperties: false
          }
        }]
      });

      if (method === "generate") {
        await provider.generate(request);
      } else {
        await collect(provider.stream!(request));
      }

      const body = JSON.parse(captured.body ?? "{}");
      const parameters = body.tools[0].functionDeclarations[0].parameters;
      expect(parameters).toEqual({
        type: "object",
        properties: {
          const: { type: "string", enum: ["literal-const-argument"] },
          generationToken: { type: "string", enum: ["opaque-generation"] },
          enabled: { type: "boolean" },
          expectedPeriodCount: { type: "integer" },
          receipt: {
            type: "object",
            properties: {
              protocol: { type: "string", enum: ["omega-candidate-resolution/v1"] }
            }
          }
        },
        required: ["const", "generationToken", "enabled", "expectedPeriodCount", "receipt"]
      });
    }
  );

  it("serializes toolChoice through generate() as well as stream()", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa,
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok",
      fetch: makeFetch({
        captured,
        generateJson: { candidates: [{ content: { role: "model", parts: [{ text: "final" }] } }] }
      })
    });

    await provider.generate(baseRequest({
      toolChoice: "none",
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }]
    }));

    const body = JSON.parse(captured.body ?? "{}");
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE" } });
    expect(body.tools[0].functionDeclarations[0].name).toBe("read_file");
  });

  it("projects URL-backed tool media to a bounded placeholder on direct generate", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa,
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok",
      fetch: makeFetch({
        captured,
        generateJson: { candidates: [{ content: { role: "model", parts: [{ text: "safe" }] } }] }
      })
    });

    await provider.generate(baseRequest({
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "media-call", name: "capture", arguments: {} }] },
        {
          role: "tool",
          name: "capture",
          toolCallId: "media-call",
          content: [
            { type: "text", text: "{\"captured\":true}" },
            { type: "image", url: "data:image/png;base64,VERTEX_URL_SECRET", mimeType: "image/png" }
          ]
        }
      ]
    }));

    const body = JSON.parse(captured.body ?? "{}");
    expect(body.contents[1].parts[0].functionResponse).toEqual({
      name: "capture",
      response: { result: "{\"captured\":true}\n[image:image/png omitted: unsupported transport]" }
    });
    expect(captured.body).not.toContain("VERTEX_URL_SECRET");
  });

  it.each(["auto", "none"] as const)(
    "omits Gemini tool configuration for toolChoice %s when no tools are declared",
    async (toolChoice) => {
      const captured: { url?: string; body?: string } = {};
      const provider = createVertexGeminiStreamingProvider({
        serviceAccount: sa,
        project: "p",
        location: "global",
        model: "gemini-3.5-flash",
        tokenSource: async () => "tok",
        fetch: makeFetch({
          captured,
          generateJson: { candidates: [{ content: { role: "model", parts: [{ text: "final" }] } }] }
        })
      });

      await provider.generate(baseRequest({ toolChoice }));

      const body = JSON.parse(captured.body ?? "{}");
      expect(body).not.toHaveProperty("tools");
      expect(body).not.toHaveProperty("toolConfig");
    }
  );

  it.each(["generate", "stream"] as const)(
    "rejects required tool choice without declarations before auth or %s fetch",
    async (method) => {
      let tokenCalls = 0;
      let fetchCalls = 0;
      const provider = createVertexGeminiStreamingProvider({
        serviceAccount: sa,
        project: "p",
        location: "global",
        model: "gemini-3.5-flash",
        tokenSource: async () => {
          tokenCalls += 1;
          return "tok";
        },
        fetch: (async () => {
          fetchCalls += 1;
          return new Response("{}", { status: 200 });
        }) as typeof fetch
      });
      const request = baseRequest({ toolChoice: "required" });

      const operation = method === "generate"
        ? provider.generate(request)
        : collect(provider.stream!(request));
      await expect(operation).rejects.toThrow(
        'cannot honor toolChoice "required" without at least one declared tool'
      );
      expect(tokenCalls).toBe(0);
      expect(fetchCalls).toBe(0);
    }
  );

  it("rejects an unknown runtime tool choice instead of silently using Gemini defaults", async () => {
    let tokenCalls = 0;
    let fetchCalls = 0;
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa,
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => {
        tokenCalls += 1;
        return "tok";
      },
      fetch: (async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch
    });

    await expect(provider.generate(baseRequest({
      toolChoice: "validated" as ModelRequest["toolChoice"],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }]
    }))).rejects.toThrow('does not support toolChoice "validated"');
    expect(tokenCalls).toBe(0);
    expect(fetchCalls).toBe(0);
  });

  /**
   * WB-EE5-001. This is the provider the EE daemon actually builds for `--backend vertex`
   * (`daemon.ts` calls `createVertexGeminiStreamingProvider`, not the OpenAI-compat factory), so this is
   * the wire the fix has to reach.
   *
   * `reasoningEffort: ""` is the runtime's vendor-neutral "do not think on THIS request", sent on the
   * final-response retry whose only job is to WRITE the answer inside `maxOutputTokens`. It used to fall
   * through to `undefined`, which emits no `thinkingConfig` — and an absent `thinkingConfig` is not "no
   * thinking", it is "think at the default budget", out of the same allowance the answer needs. Measured:
   * 980 of 1,024 output tokens, no visible content, twice, then a failed run.
   */
  async function thinkingConfigFor(
    providerEffort: string | undefined,
    requestEffort: string | undefined
  ): Promise<unknown> {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      ...(providerEffort !== undefined ? { reasoningEffort: providerEffort } : {}),
      fetch: makeFetch({ captured, sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }] })
    });
    await collect(provider.stream!(baseRequest({
      messages: [{ role: "user", content: "name one launch check, in five words." }],
      ...(requestEffort !== undefined ? { reasoningEffort: requestEffort } : {})
    })));
    return (JSON.parse(captured.body ?? "{}").generationConfig ?? {}).thinkingConfig;
  }

  it("turns thinking OFF for a request that asks for none, even when the provider defaults to high", async () => {
    expect(await thinkingConfigFor("high", "")).toEqual({ thinkingBudget: 0 });
  });

  it("leaves a named request effort mapping to a thinking level, unchanged", async () => {
    expect(await thinkingConfigFor("high", "low")).toEqual({ thinkingLevel: "LOW" });
  });

  it("sends a Gemini 2.x model a thinkingBudget, never the thinkingLevel it rejects with HTTP 400", async () => {
    // Measured live: vertex gemini-2.5-flash answered "thinking_level is not supported by this model" on
    // every request because the default "high" level was sent as thinkingConfig.thinkingLevel.
    for (const [effort, budget] of [["high", -1], ["medium", 8192], ["low", 1024], ["", 0]] as const) {
      const captured: { body?: string } = {};
      const provider = createVertexGeminiStreamingProvider({
        serviceAccount: sa, project: "p", location: "global", model: "gemini-2.5-flash", tokenSource: async () => "tok", reasoningEffort: effort,
        fetch: makeFetch({ captured, sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }] })
      });
      await collect(provider.stream!(baseRequest({ messages: [{ role: "user", content: "hi" }] })));
      expect(JSON.parse(captured.body ?? "{}").generationConfig.thinkingConfig).toEqual({ thinkingBudget: budget });
    }
  });

  it("leaves a request that says nothing on the provider's own configured level", async () => {
    expect(await thinkingConfigFor("high", undefined)).toEqual({ thinkingLevel: "HIGH" });
  });

  it("keeps the provider's own default thinking when neither side asks for anything", async () => {
    // The default is FULL thinking, which is the point: turning it off has to be asked for explicitly,
    // and before this fix asking was the one thing that did not work.
    expect(await thinkingConfigFor(undefined, undefined)).toEqual({ thinkingLevel: "HIGH" });
  });

  it("turns thinking OFF for every request when the provider is built with reasoningEffort \"\"", async () => {
    // Same meaning as createVertexGeminiProvider's construction-time "" (thinking_budget 0): an empty
    // effort is "no thinking", never "think at the default budget".
    expect(await thinkingConfigFor("", undefined)).toEqual({ thinkingBudget: 0 });
    expect(await thinkingConfigFor("", "")).toEqual({ thinkingBudget: 0 });
  });

  it("lets a named request effort override a provider built with reasoningEffort \"\"", async () => {
    expect(await thinkingConfigFor("", "low")).toEqual({ thinkingLevel: "LOW" });
  });

  it("maps system/user/assistant-tool-call/tool messages into native contents and replays thoughtSignatures", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok", reasoningEffort: "high",
      fetch: makeFetch({ captured, sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }] })
    });
    await collect(provider.stream!(baseRequest({
      temperature: 0.5,
      messages: [
        { role: "system", content: "be terse" },
        { role: "user", content: "read the file" },
        { role: "assistant", content: "", toolCalls: [
          { id: "c1", name: "read_file", arguments: { path: "/x" }, providerMetadata: { google: { thought_signature: "captured-sig" } } },
          { id: "c2", name: "read_file", arguments: { path: "/y" } } // no signature -> fallback sentinel
        ] },
        { role: "tool", name: "read_file", toolCallId: "c1", content: "file-x-contents" },
        { role: "tool", name: "read_file", toolCallId: "c2", content: "file-y-contents" }
      ],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }]
    })));
    const body = JSON.parse(captured.body ?? "{}");
    expect(body.systemInstruction).toEqual({ parts: [{ text: "be terse" }] });
    expect(body.generationConfig).toEqual({ temperature: 0.5, thinkingConfig: { thinkingLevel: "HIGH" } });
    expect(body.tools[0].functionDeclarations[0].name).toBe("read_file");
    // contents: [user, model(2 functionCalls), user(2 functionResponses merged)]
    expect(body.contents[0]).toEqual({ role: "user", parts: [{ text: "read the file" }] });
    const modelParts = body.contents[1].parts;
    expect(body.contents[1].role).toBe("model");
    expect(modelParts[0].functionCall).toEqual({ name: "read_file", args: { path: "/x" } });
    expect(modelParts[0].thoughtSignature).toBe("captured-sig");
    expect(modelParts[1].thoughtSignature).toBe("skip_thought_signature_validator");
    // parallel tool results merged into ONE user content with two functionResponse parts
    expect(body.contents[2].role).toBe("user");
    expect(body.contents[2].parts).toEqual([
      { functionResponse: { name: "read_file", response: { result: "file-x-contents" } } },
      { functionResponse: { name: "read_file", response: { result: "file-y-contents" } } }
    ]);
  });

  it("keeps only the leading system messages in systemInstruction; a later one stays in place, so the prefix is stable", async () => {
    const bodies: string[] = [];
    const send = async (tail: ModelRequest["messages"]) => {
      const captured: { url?: string; body?: string } = {};
      const provider = createVertexGeminiStreamingProvider({
        serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
        fetch: makeFetch({ captured, sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }] })
      });
      await collect(provider.stream!(baseRequest({
        messages: [
          { role: "system", content: "be terse" },
          { role: "developer", content: "use tools" },
          { role: "user", content: "read the file" },
          { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "/x" } }] },
          { role: "tool", name: "read_file", toolCallId: "c1", content: "file-x-contents" },
          ...tail
        ],
        tools: [{ name: "read_file", description: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }]
      })));
      bodies.push(captured.body ?? "{}");
      return JSON.parse(captured.body ?? "{}");
    };

    // A per-turn hint after the function responses is a user turn of its own; the function responses stay alone.
    const hinted = await send([{ role: "system", content: "[HINT] read_file is reliable" }]);
    expect(hinted.systemInstruction).toEqual({ parts: [{ text: "be terse\n\nuse tools" }] });
    expect(hinted.contents).toHaveLength(4);
    expect(hinted.contents[2]).toEqual({
      role: "user",
      parts: [{ functionResponse: { name: "read_file", response: { result: "file-x-contents" } } }]
    });
    expect(hinted.contents[3]).toEqual({ role: "user", parts: [{ text: "[HINT] read_file is reliable" }] });
    // Two turns whose hints differ share everything before the hint: same systemInstruction, same history,
    // the latest function responses included.
    const other = await send([{ role: "system", content: "[HINT] something else" }]);
    expect(other.systemInstruction).toEqual(hinted.systemInstruction);
    expect(other.contents.slice(0, 3)).toEqual(hinted.contents.slice(0, 3));
    // After a model turn, a late system message opens a user turn of its own.
    const afterModel = await send([
      { role: "assistant", content: "done reading" },
      { role: "system", content: "[FINAL RESPONSE REQUIRED] answer now" }
    ]);
    expect(afterModel.contents.at(-1)).toEqual({ role: "user", parts: [{ text: "[FINAL RESPONSE REQUIRED] answer now" }] });
    expect(afterModel.systemInstruction).toEqual(hinted.systemInstruction);
  });

  it("never puts a late system message in a turn of function responses, which newer Vertex models refuse with a 400", async () => {
    const send = async (messages: ModelRequest["messages"]) => {
      const captured: { url?: string; body?: string } = {};
      const provider = createVertexGeminiStreamingProvider({
        serviceAccount: sa, project: "p", location: "global", model: "gemini-3.8-flash", tokenSource: async () => "tok",
        fetch: makeFetch({ captured, sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }] })
      });
      await collect(provider.stream!(baseRequest({
        messages,
        tools: [
          { name: "read_file", description: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
          { name: "write_file", description: "write", inputSchema: { type: "object", properties: { path: { type: "string" } } } }
        ]
      })));
      const body = JSON.parse(captured.body ?? "{}") as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
      // gemini-3.6+ and Gemini 4 refuse a turn with text after its function responses (400 "Requests ending with
      // a model turn are not supported"); the mapping keeps a turn of function responses free of anything else.
      const mixed = body.contents.filter((content) =>
        content.parts.some((part) => "functionResponse" in part) && !content.parts.every((part) => "functionResponse" in part));
      expect(mixed).toEqual([]);
      return body;
    };
    const response = (name: string, result: string) => ({ functionResponse: { name, response: { result } } });

    // Two hints after two parallel tool results: both responses stay in one turn, both hints follow in one turn, in order.
    const parallel = await send([
      { role: "system", content: "be terse" },
      { role: "user", content: "read both files" },
      { role: "assistant", content: "", toolCalls: [
        { id: "c1", name: "read_file", arguments: { path: "/x" } },
        { id: "c2", name: "read_file", arguments: { path: "/y" } }
      ] },
      { role: "tool", name: "read_file", toolCallId: "c1", content: "file-x-contents" },
      { role: "tool", name: "read_file", toolCallId: "c2", content: "file-y-contents" },
      { role: "system", content: "[HINT] read_file is reliable" },
      { role: "system", content: "[BUDGET] 2 turns left" }
    ]);
    expect(parallel.contents).toHaveLength(4);
    expect(parallel.contents[2]).toEqual({ role: "user", parts: [response("read_file", "file-x-contents"), response("read_file", "file-y-contents")] });
    expect(parallel.contents[3]).toEqual({ role: "user", parts: [{ text: "[HINT] read_file is reliable" }, { text: "[BUDGET] 2 turns left" }] });

    // A persisted note (the approval-rejection instruction) keeps a turn of its own in the history, between the
    // rejected call's response and the next model turn; the closing hint does the same at the end.
    const history = await send([
      { role: "system", content: "be terse" },
      { role: "user", content: "write the file" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "write_file", arguments: { path: "/x" } }] },
      { role: "tool", name: "write_file", toolCallId: "c1", content: "rejected by the approver" },
      { role: "system", content: "[REJECTED] do not retry the rejected call" },
      { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "read_file", arguments: { path: "/x" } }] },
      { role: "tool", name: "read_file", toolCallId: "c2", content: "file-x-contents" },
      { role: "system", content: "[FINAL RESPONSE REQUIRED] answer now" }
    ]);
    expect(history.contents.map((content) => content.role)).toEqual(["user", "model", "user", "user", "model", "user", "user"]);
    expect(history.contents[2]).toEqual({ role: "user", parts: [response("write_file", "rejected by the approver")] });
    expect(history.contents[3]).toEqual({ role: "user", parts: [{ text: "[REJECTED] do not retry the rejected call" }] });
    expect(history.contents[5]).toEqual({ role: "user", parts: [response("read_file", "file-x-contents")] });
    expect(history.contents[6]).toEqual({ role: "user", parts: [{ text: "[FINAL RESPONSE REQUIRED] answer now" }] });
  });

  it("omits the skip sentinel when thoughtSignatureFallback is off", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok", thoughtSignatureFallback: false,
      fetch: makeFetch({ captured, sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }] })
    });
    await collect(provider.stream!(baseRequest({
      messages: [{ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: {} }] }],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }]
    })));
    const body = JSON.parse(captured.body ?? "{}");
    expect(body.contents[0].parts[0].functionCall).toBeDefined();
    expect(body.contents[0].parts[0].thoughtSignature).toBeUndefined();
  });

  it("generate() hits :generateContent and returns assembled content + tool calls", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, generateJson: {
        candidates: [{ content: { role: "model", parts: [{ text: "final answer" }, { functionCall: { name: "read_file", args: { path: "/z" } }, thoughtSignature: "g-sig" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 6, totalTokenCount: 10 }
      } })
    });
    const res = await provider.generate(baseRequest({ tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }] }));
    expect(captured.url).toContain(":generateContent");
    expect(captured.url).not.toContain(":streamGenerateContent");
    expect(res.content).toBe("final answer");
    expect(res.toolCalls?.[0]?.name).toBe("read_file");
    expect(res.toolCalls?.[0]?.providerMetadata).toEqual({ google: { thought_signature: "g-sig" } });
    expect(res.usage).toEqual({ inputTokens: 4, outputTokens: 6, totalTokens: 10 });
  });

  // REGRESSION: `thoughtsTokenCount` used to be dropped. Because Gemini counts thinking INSIDE
  // totalTokenCount but OUTSIDE candidatesTokenCount, the surviving components under-summed the total
  // and every downstream accounting inspector read a thinking response as a broken usage report.
  it("carries native thoughtsTokenCount so a thinking response's components reconcile to the total", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, sseChunks: [
        { candidates: [{ content: { role: "model", parts: [{ text: "thought through it" }] } }] },
        {
          candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }],
          // Verbatim shape of a real Vertex Gemini 3.x thinking turn.
          usageMetadata: {
            promptTokenCount: 1200,
            candidatesTokenCount: 300,
            thoughtsTokenCount: 450,
            totalTokenCount: 1950,
            promptTokensDetails: [{ modality: "TEXT", tokenCount: 1200 }]
          }
        }
      ] })
    });
    const events = await collect(provider.stream!(baseRequest()));
    const usage = events.find((e) => e.kind === "model.stream.completed")?.response?.usage;
    expect(usage).toEqual({ inputTokens: 1200, outputTokens: 300, reasoningTokens: 450, totalTokens: 1950 });
    // The whole point: the three components now sum to the provider's own total.
    expect((usage!.inputTokens ?? 0) + (usage!.outputTokens ?? 0) + (usage!.reasoningTokens ?? 0))
      .toBe(usage!.totalTokens);
  });

  it("carries thoughtsTokenCount on the non-streaming generate() path too", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, generateJson: {
        candidates: [{ content: { role: "model", parts: [{ text: "final answer" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6, thoughtsTokenCount: 14, totalTokenCount: 60 }
      } })
    });
    const res = await provider.generate(baseRequest());
    expect(res.usage).toEqual({ inputTokens: 40, outputTokens: 6, reasoningTokens: 14, totalTokens: 60 });
  });

  it("reports cachedContentTokenCount as cacheReadInputTokens, a breakdown inside inputTokens, on both paths", async () => {
    const metadata = { promptTokenCount: 40_000, cachedContentTokenCount: 31_000, candidatesTokenCount: 6, totalTokenCount: 40_006 };
    const captured: { url?: string; body?: string } = {};
    const generating = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, generateJson: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: metadata } })
    });
    expect((await generating.generate(baseRequest())).usage).toEqual({ inputTokens: 40_000, cacheReadInputTokens: 31_000, outputTokens: 6, totalTokens: 40_006 });

    const streaming = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: metadata }] })
    });
    const events = await collect(streaming.stream!(baseRequest()));
    const completed = events.find((event) => event.kind === "model.stream.completed") as { response: { usage?: unknown } } | undefined;
    expect(completed?.response.usage).toEqual({ inputTokens: 40_000, cacheReadInputTokens: 31_000, outputTokens: 6, totalTokens: 40_006 });

    // A cache miss reports 0 or nothing; neither becomes a field.
    const missed = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, generateJson: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { ...metadata, cachedContentTokenCount: 0 } } })
    });
    expect((await missed.generate(baseRequest())).usage).not.toHaveProperty("cacheReadInputTokens");
  });

  it("omits reasoningTokens entirely when the turn used no thinking", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, generateJson: {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 6, totalTokenCount: 10 }
      } })
    });
    const res = await provider.generate(baseRequest());
    expect(res.usage).toEqual({ inputTokens: 4, outputTokens: 6, totalTokens: 10 });
    expect(res.usage).not.toHaveProperty("reasoningTokens");
  });

  it("does not coerce a malformed thoughtsTokenCount into the usage report", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured, generateJson: {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 6, thoughtsTokenCount: "450", totalTokenCount: 10 }
      } })
    });
    const res = await provider.generate(baseRequest());
    expect(res.usage).toEqual({ inputTokens: 4, outputTokens: 6, totalTokens: 10 });
  });

  it("does not coerce string or Boolean native usage counters", async () => {
    const captured: { url?: string; body?: string } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa,
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok",
      fetch: makeFetch({
        captured,
        generateJson: {
          candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: "4", candidatesTokenCount: true, totalTokenCount: "10" }
        }
      })
    });

    const response = await provider.generate(baseRequest());
    expect(response.content).toBe("ok");
    expect(response.usage).toBeUndefined();
  });

  it("serializes a hard maxOutputTokens bound into the native generationConfig", async () => {
    const captured: { url?: string; body?: string; signal?: AbortSignal } = {};
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa,
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok",
      fetch: makeFetch({ captured, generateJson: { candidates: [{ content: { parts: [{ text: "ok" }] } }] } })
    });
    await provider.generate(baseRequest({ maxOutputTokens: 321 }));
    expect(JSON.parse(captured.body ?? "{}").generationConfig.maxOutputTokens).toBe(321);
  });

  it("rejects an invalid declared output cap before auth or fetch", async () => {
    let tokenCalls = 0;
    let fetchCalls = 0;
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa,
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => {
        tokenCalls += 1;
        return "tok";
      },
      fetch: (async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch
    });
    await expect(provider.generate(baseRequest({ maxOutputTokens: 0 }))).rejects.toThrow("positive safe integer");
    expect(tokenCalls).toBe(0);
    expect(fetchCalls).toBe(0);
  });

  it("threads the task AbortSignal into and aborts an in-flight streaming fetch", async () => {
    const captured: { signal?: AbortSignal } = {};
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.signal) captured.signal = init.signal;
      markStarted?.();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      });
    }) as typeof fetch;
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa,
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok",
      fetch: fetchImpl
    });
    const controller = new AbortController();
    const collecting = collect(provider.stream!(baseRequest({ signal: controller.signal })));
    await started;
    const reason = new Error("per-task deadline elapsed");
    controller.abort(reason);
    await expect(collecting).rejects.toBe(reason);
    expect(captured.signal).toBe(controller.signal);
  });

  it("routes thinking-summary parts (thought: true) to reasoning events, never visible content", async () => {
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured: {}, sseChunks: [
        { candidates: [{ content: { role: "model", parts: [{ text: "thinking...", thought: true }] } }] },
        { candidates: [{ content: { role: "model", parts: [{ text: "visible" }] }, finishReason: "STOP" }] }
      ] })
    });
    const events = await collect(provider.stream!(baseRequest()));
    const deltas = events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content);
    const reasoning = events.filter((e) => e.kind === "model.stream.reasoning").map((e) => e.content);
    expect(deltas).toEqual(["visible"]);            // thinking text never leaks into the answer
    expect(reasoning).toEqual(["thinking..."]);     // …it rides the reasoning channel instead
  });

  // BLOCKER 3 (TUI release readiness): SAFETY / PROHIBITED_CONTENT / BLOCKLIST mean the response
  // content was withheld outright — "the content that was blocked is not returned" per Google's
  // docs — a distinct shape from a plain completed STOP, never inferred from `content`.
  it.each(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY"])(
    "maps finishReason %s to a content_blocked decline (stream)",
    async (finishReason) => {
      const provider = createVertexGeminiStreamingProvider({
        serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
        fetch: makeFetch({ captured: {}, sseChunks: [
          { candidates: [{ content: { role: "model", parts: [] }, finishReason }] }
        ] })
      });
      const completed = (await collect(provider.stream!(baseRequest())))
        .find((e) => e.kind === "model.stream.completed");
      expect(completed?.response?.decline).toEqual({ kind: "content_blocked", providerReason: finishReason });
      expect(completed?.response?.content).toBe("");
    }
  );

  it("maps a blocked finishReason to a content_blocked decline (generate)", async () => {
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured: {}, generateJson: {
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "PROHIBITED_CONTENT" }]
      } })
    });
    const res = await provider.generate(baseRequest());
    expect(res.decline).toEqual({ kind: "content_blocked", providerReason: "PROHIBITED_CONTENT" });
  });

  it("does not set decline for an ordinary STOP finish reason", async () => {
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: makeFetch({ captured: {}, sseChunks: [
        { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }
      ] })
    });
    const completed = (await collect(provider.stream!(baseRequest())))
      .find((e) => e.kind === "model.stream.completed");
    expect(completed?.response?.decline).toBeUndefined();
  });
});

// W-022 (the F-115 twin): `tokenSource` alone authenticates the streaming provider too (the constructor
// never touches the service account when it is set), so the options type must accept it without a
// `serviceAccount`, and a configuration with neither must fail with a message that names both.
describe("createVertexGeminiStreamingProvider credential options", () => {
  const srcDir = dirname(fileURLToPath(import.meta.url));

  /** Type-check an in-memory fixture next to vertex-gemini-stream.ts with the package's own compiler options. */
  function typeCheckFixture(source: string): string[] {
    const configPath = join(srcDir, "..", "tsconfig.json");
    const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, dirname(configPath));
    const options = { ...parsed.options, noEmit: true, declaration: false, declarationMap: false, sourceMap: false };
    const fixturePath = join(srcDir, "vertex-gemini-stream.type-fixture.ts");
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    const readFile = host.readFile.bind(host);
    host.getSourceFile = (fileName, languageVersion, ...rest) =>
      fileName === fixturePath ? ts.createSourceFile(fileName, source, languageVersion, true) : getSourceFile(fileName, languageVersion, ...rest);
    host.fileExists = (fileName) => fileName === fixturePath || fileExists(fileName);
    host.readFile = (fileName) => (fileName === fixturePath ? source : readFile(fileName));
    const program = ts.createProgram([fixturePath], options, host);
    return ts.getPreEmitDiagnostics(program, program.getSourceFile(fixturePath))
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  }

  // This compiles the provider's dependency graph, rather than exercising a five-second runtime operation.
  it("type-checks a tokenSource-only configuration, and still rejects one with neither credential", () => {
    const diagnostics = typeCheckFixture(`
      import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
      createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok" });
      createVertexGeminiStreamingProvider({
        project: "p",
        location: "global",
        model: "gemini-3.5-flash",
        serviceAccount: { client_email: "svc@p.iam.gserviceaccount.com", private_key: "k" }
      });
      // @ts-expect-error a streaming provider needs a serviceAccount or a tokenSource
      createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash" });
    `);
    expect(diagnostics).toEqual([]);
  }, 20_000);

  it("streams with tokenSource alone", async () => {
    const captured: { url?: string; body?: string } = {};
    let authorization: string | undefined;
    const fetchDouble = makeFetch({ captured, sseChunks: [{ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }] });
    const provider = createVertexGeminiStreamingProvider({
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "tok-from-source",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
        return fetchDouble(url, init);
      }) as typeof fetch
    });
    const events = await collect(provider.stream!(baseRequest()));
    expect(events.find((event) => event.kind === "model.stream.completed")?.response?.content).toBe("ok");
    expect(authorization).toBe("Bearer tok-from-source");
  });

  it("fails with a clear error when neither serviceAccount nor tokenSource is supplied", () => {
    const neither = { project: "p", location: "global", model: "gemini-3.5-flash" } as unknown as VertexGeminiStreamingProviderOptions;
    expect(() => createVertexGeminiStreamingProvider(neither)).toThrow(
      "createVertexGeminiStreamingProvider needs a serviceAccount or a tokenSource to authenticate with Vertex."
    );
  });
});
