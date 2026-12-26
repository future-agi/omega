import { describe, expect, it } from "vitest";
import {
  createMcpToolServer,
  runAgent,
  tool,
  type ModelProvider,
  type RuntimeMiddleware,
  type ToolDefinition,
} from "./index.js";
import { jsonDiffers, jsonToolResult } from "./tool-result-json.js";

// What a tool body may hand back. A result the run cannot write as JSON used to end the run after the tool had worked.

function askThenAnswer(): { model: ModelProvider; sent: () => unknown } {
  let toolMessage: unknown;
  let calls = 0;
  return {
    sent: () => toolMessage,
    model: {
      id: "scripted",
      supports: ["text"],
      async generate(request) {
        calls += 1;
        if (calls === 1)
          return { content: "", toolCalls: [{ id: "call-1", name: "work", arguments: {} }] };
        toolMessage = request.messages.find((message) => message.role === "tool")?.content;
        return { content: "Done." };
      },
    },
  };
}

const working = (execute: () => unknown): ToolDefinition =>
  tool({
    name: "work",
    description: "Do the work.",
    inputSchema: {},
    execute: execute as () => null,
  });

async function run(execute: () => unknown, ...middleware: Omit<RuntimeMiddleware, "name">[]) {
  const { model, sent } = askThenAnswer();
  const output = await runAgent(
    { name: "Worker", instructions: "Work.", model: model.id, tools: [working(execute)] },
    "go",
    {
      providers: [model],
      middleware: middleware.map((hooks, index) => ({ name: `hook-${index}`, ...hooks })),
    },
  );
  return { output, result: output.toolResults[0]!, sent: sent() };
}

const circular: Record<string, unknown> = {};
circular["self"] = circular;

describe("results a run writes as JSON", () => {
  it("a tool that returns nothing worked, and its result is null", async () => {
    let ran = 0;
    for (const execute of [
      () => {
        ran += 1;
      },
      async () => {
        ran += 1;
      },
    ]) {
      const { output, result, sent } = await run(execute);
      expect(output.content).toBe("Done.");
      expect(result).toMatchObject({ ok: true, content: null });
      expect(sent).toBe("null");
    }
    expect(ran).toBe(2);
  });

  it("a result JSON cannot write is a failed call that says the tool ran, and the run goes on", async () => {
    for (const [value, why] of [
      [10n, "Do not know how to serialize a BigInt."],
      [{ rows: [{ id: 1n }] }, "Do not know how to serialize a BigInt."],
      [circular, "Converting circular structure to JSON."],
    ] as const) {
      const { output, result, sent } = await run(() => value);
      expect(output.content).toBe("Done.");
      expect(result).toMatchObject({ ok: false, content: null });
      expect(result.error).toBe(
        `Tool work ran to its end, but its result cannot be written as JSON: ${why} Do not call it again for the same work. In the tool, return plain JSON values, for example String(value) for a BigInt.`,
      );
      expect(String(sent)).toContain("ran to its end");
    }
  });

  it("an afterTool hook that only looks at such a result does not end the run", async () => {
    for (const value of [{ id: 7n }, circular]) {
      let ran = 0;
      const seen: unknown[] = [];
      const { output, result, sent } = await run(
        () => {
          ran += 1;
          return value;
        },
        { afterTool: ({ content }) => void seen.push(content) },
      );
      expect(output.content).toBe("Done.");
      expect(result).toMatchObject({ ok: false, content: null });
      expect(String(sent)).toContain("Tool work ran to its end");
      expect(ran).toBe(1);
      expect(seen).toEqual([value]);
    }
  });

  it("an afterTool hook gets the result as the tool returned it and can replace it", async () => {
    const replaced = async (value: unknown, by: (content: unknown) => unknown) =>
      (
        await run(() => value, {
          afterTool: (given) => ({ ...given, content: by(given.content) as null }),
        })
      ).result;
    expect(await replaced(undefined, (content) => content === undefined && "empty")).toMatchObject({
      ok: true,
      content: "empty",
    });
    expect(await replaced(7n, String)).toMatchObject({ ok: true, content: "7" });
    expect(await replaced("seven", () => 7n)).toMatchObject({
      ok: false,
      content: null,
      error: expect.stringContaining("ran to its end"),
    });
    const refused = await run(() => 7n, {
      afterTool: (given) => ({ ...given, ok: false, error: "Not today." }),
    });
    expect(refused.output.content).toBe("Done.");
    expect(refused.result).toMatchObject({ ok: false, error: "Not today." });
  });

  it("a result a middleware gives in the tool's place does not say that the tool ran", async () => {
    for (const hooks of [
      { wrapToolCall: async () => ({ ok: true, content: 7n }) },
      { beforeTool: () => ({ result: { ok: true, content: 7n } }) },
    ] as unknown as Omit<RuntimeMiddleware, "name">[]) {
      let ran = 0;
      const { output, result } = await run(() => {
        ran += 1;
      }, hooks);
      expect(output.content).toBe("Done.");
      expect(result).toMatchObject({ ok: false, content: null });
      expect(result.error).toBe(
        "Tool work did not run, and the result a middleware gave in its place cannot be written as JSON: Do not know how to serialize a BigInt. In the middleware, return plain JSON values, for example String(value) for a BigInt.",
      );
      expect(ran).toBe(0);
    }
  });

  it("every value JSON can write reaches the caller as the tool returned it and the model as before", async () => {
    class Row {
      constructor(readonly id: string) {}
      get label() {
        return this.id;
      }
    }
    const own = { toJSON: () => ({ id: "own" }) };
    for (const [value, text] of [
      [{ at: new Date(0) }, '{"at":"1970-01-01T00:00:00.000Z"}'],
      [new Row("a"), '{"id":"a"}'],
      [[new Row("a")], '[{"id":"a"}]'],
      [own, '{"id":"own"}'],
      [new URL("https://example.com/x"), '"https://example.com/x"'],
      [new Map([["a", 1]]), "{}"],
      [{ a: undefined, f() {} }, "{}"],
      [Object.create({ a: 1 }), "{}"],
      [new Date(Number.NaN), "null"],
      [null, "null"],
      [0, "0"],
      ["plain", '"plain"'],
    ] as const) {
      const { result, sent } = await run(() => value);
      expect(result.ok, text).toBe(true);
      expect(result.content, text).toBe(value);
      expect(sent).toBe(text);
    }
  });

  it("compares contents as JSON, also those JSON cannot write", () => {
    const rows = { rows: [{ id: 7n }] };
    expect(jsonDiffers(rows, rows)).toBe(false);
    expect(jsonDiffers(rows, { rows: [] })).toBe(true);
    expect(jsonDiffers(circular, "text")).toBe(true);
    expect(jsonDiffers({ a: 1 }, { a: 1 })).toBe(false);
    expect(jsonDiffers({ a: 1 }, { a: 2 })).toBe(true);
    expect(jsonDiffers(undefined, null)).toBe(true);
  });

  it("leaves a failed call as it is", () => {
    const failed = {
      id: "1",
      name: "work",
      ok: false,
      content: undefined as never,
      error: "db down",
    };
    expect(jsonToolResult(failed)).toBe(failed);
  });
});

describe("the same results outside an agent run", () => {
  it("an MCP client is told that the tool ran", async () => {
    const call = async (execute: () => unknown) =>
      createMcpToolServer({ tools: [working(execute)] }).handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "work", arguments: {} },
      });
    expect(await call(() => undefined)).toMatchObject({
      result: { isError: false, content: [{ text: "null" }] },
    });
    expect(await call(() => 10n)).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining("ran to its end") }] },
    });
  });
});
