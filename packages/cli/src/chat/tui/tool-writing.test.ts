import type { ModelProvider, ModelRequest, ModelStreamEvent } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createToolWritingReader, hearToolWriting } from "./tool-writing.js";
import type { TuiToolWriting } from "./types.js";

const PAGE = '<p class="row">\n\tcafé — 日本語 🚀 \\ "end"\u0007</p>\n'.repeat(40);
const pieces = (text: string, size: number): string[] =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) =>
    text.slice(i * size, (i + 1) * size),
  );
const readAll = (name: string, args: unknown, size: number, ascii = false): TuiToolWriting => {
  const json = JSON.stringify(args);
  // Some providers send every sign beyond ASCII as \uXXXX.
  const text = ascii
    ? json.replace(/[^ -~]/gu, (sign) =>
        sign
          .split("")
          .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
          .join(""),
      )
    : json;
  const read = createToolWritingReader();
  return pieces(text, size)
    .map((argumentsDelta, index) =>
      read({ index: 0, ...(index === 0 ? { name } : {}), argumentsDelta }),
    )
    .at(-1)!;
};

describe("what the model writes while it writes a call", () => {
  it.each([1, 2, 3, 7, 64, 100_000])(
    "counts the characters of the file, in pieces of %i",
    (size) => {
      const args = { path: "site/index.html", content: PAGE };
      const chars = [...PAGE].length;
      expect(readAll("file_write", args, size)).toMatchObject({ file: "site/index.html", chars });
      expect(readAll("file_write", args, size, true)).toMatchObject({
        file: "site/index.html",
        chars,
      });
    },
  );

  it("names the file as soon as it is there, and only that of a tool that writes", () => {
    const read = createToolWritingReader();
    const say = (argumentsDelta: string, name?: string) =>
      read({ index: 0, argumentsDelta, ...(name === undefined ? {} : { name }) });
    expect(say('{"content":"ab', "file_write")).toEqual({ id: 1, name: "file_write", chars: 2 });
    expect(say('c","path":"src/ind')).toEqual({ id: 1, name: "file_write", chars: 3 });
    expect(say('ex.html"')).toEqual({
      id: 1,
      name: "file_write",
      chars: 3,
      file: "src/index.html",
    });
    expect(readAll("shell", { command: "ls", path: "secret.txt" }, 5)).toEqual({
      id: 1,
      name: "shell",
      chars: 2,
    });
  });

  it("reads what stands inside of lists and objects as text, not as the file", () => {
    const args = {
      path: "a.ts",
      edits: [{ path: "no.ts", oldString: "one" }, { newString: "three" }, "x", 12, null],
    };
    expect(readAll("edit_file", args, 3)).toMatchObject({ file: "a.ts", chars: 5 + 3 + 5 + 1 });
  });

  it("begins anew with the next call of the same answer", () => {
    const read = createToolWritingReader();
    const first = read({
      index: 0,
      name: "file_write",
      argumentsDelta: '{"path":"a.ts","content":"abc',
    });
    const second = read({ index: 1, name: "shell", argumentsDelta: '{"command":"npm test"}' });
    expect(first).toMatchObject({ file: "a.ts", chars: 3 });
    expect(second).toEqual({ id: first.id + 1, name: "shell", chars: 8 });
  });

  it("hears the requests of the chat itself and changes nothing on their way", async () => {
    const events: ModelStreamEvent[] = [
      { kind: "model.stream.started" },
      { kind: "model.stream.reasoning", content: "hm" },
      {
        kind: "model.stream.tool_call_delta",
        toolCallDelta: {
          index: 0,
          name: "file_write",
          argumentsDelta: '{"path":"a.ts","content":"ab',
        },
      },
      { kind: "model.stream.completed", response: { content: "" } },
    ];
    let closed = 0;
    const leaf: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: async () => ({ content: "" }),
      async *stream() {
        try {
          yield* events;
        } finally {
          closed += 1;
        }
      },
    };
    const heard: (TuiToolWriting | undefined | "alive")[] = [];
    hearToolWriting(leaf, {
      listens: (request) => request.agent.id === "chat",
      writes: (writing) => heard.push(writing),
      alive: () => heard.push("alive"),
    });
    const ask = async (id: string, most = 9): Promise<ModelStreamEvent[]> => {
      const got: ModelStreamEvent[] = [];
      for await (const event of leaf.stream!({ agent: { id } } as ModelRequest)) {
        got.push(event);
        if (got.length === most) break;
      }
      return got;
    };
    expect(await ask("a helper")).toEqual(events);
    expect(heard).toEqual([]);
    expect(await ask("chat")).toEqual(events);
    expect(heard).toEqual([
      undefined,
      "alive",
      "alive",
      expect.objectContaining({ name: "file_write", file: "a.ts", chars: 2 }),
      "alive",
    ]);
    expect(await ask("chat", 1)).toEqual(events.slice(0, 1));
    expect(closed).toBe(3);
  });
});
