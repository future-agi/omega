import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider, ModelResponse, ModelStreamEvent } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncScope } from "../async-scope.js";
import { chatCommand } from "../chat-command.js";
import { useOwnOmegaHome } from "./own-omega-home.test-helper.js";

useOwnOmegaHome();

const provider: ModelProvider = {
  id: "fixture-scopes",
  supports: ["text"],
  generate: async (): Promise<ModelResponse> => ({ content: "done" }),
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "done" };
    yield { kind: "model.stream.completed", response: { content: "done" } };
  },
};

async function* lines(...values: string[]): AsyncIterable<string> {
  yield* values;
}

describe("the scopes of a chat", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives a callback and what it starts its value, and nothing outside it", async () => {
    const scope = new AsyncScope<string>();
    const other = new AsyncScope<string>();
    const seen: unknown[] = [];
    const note = () => seen.push([scope.getStore(), other.getStore()]);
    note();
    await scope.run("a", async () => {
      await Promise.resolve();
      note();
      await other.run("b", async () => {
        await scope.run("c", async () => note());
        await Promise.resolve();
        note();
      });
      note();
    });
    note();
    expect(seen).toEqual([
      [undefined, undefined],
      ["a", undefined],
      ["c", "b"],
      ["a", "b"],
      ["a", undefined],
      [undefined, undefined],
    ]);
  });

  it("keeps two callers that run at once apart", async () => {
    const scope = new AsyncScope<number>();
    const read = (value: number) =>
      scope.run(value, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5 - value));
        return scope.getStore();
      });
    expect(await Promise.all([1, 2, 3].map(read))).toEqual([1, 2, 3]);
  });

  it("leaves no store of its own switched on when a chat ends", async () => {
    // Node switches a store on at its first `run` with a value, for as long as the process lives.
    const on = new Set<unknown>();
    const run = AsyncLocalStorage.prototype.run;
    vi.spyOn(AsyncLocalStorage.prototype, "run").mockImplementation(function (
      this: AsyncLocalStorage<unknown>,
      ...args: Parameters<typeof run>
    ) {
      if (args[0] !== undefined) on.add(this);
      return run.apply(this, args);
    });
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-chat-scopes-"));
    const chat = async () => {
      let out = "";
      const write = (value: string | Uint8Array) => {
        out += String(value);
        return true;
      };
      const code = await chatCommand([], {
        provider,
        workspace,
        isTty: true,
        color: false,
        stdout: { write },
        stdin: lines("hello", "/help", "!echo hi", "hello again", "/exit"),
      });
      expect(code, out).toBe(0);
      expect(out).toContain("done");
    };
    try {
      await chat();
      await chat(); // the second one also reads what the first one kept in the folder
      const shared = on.size;
      expect(shared).toBeGreaterThan(0);
      for (let count = 0; count < 4; count += 1) await chat();
      expect(on.size).toBe(shared);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});
