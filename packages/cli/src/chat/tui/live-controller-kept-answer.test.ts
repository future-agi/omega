/** In the full screen a text that the person has read does not vanish when the agent goes on after it by itself. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiMessage, TuiStatus } from "./types.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-kept-answer-"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "test",
    env: process.env,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** One message: a file is written, then the model answers with `replies`; one that ends in "…" was cut at the length limit. */
async function rowsOf(
  replies: readonly string[],
  next?: { readonly message: string; asked?: ModelRequest },
  heard: string[] = [],
): Promise<readonly string[]> {
  const left = [...replies];
  let hasWritten = false;
  const answer = (
    request: ModelRequest,
  ): { content: string; raw?: object; toolCalls?: object[] } => {
    if (JSON.stringify(request.messages.at(-1)?.content ?? "").includes("VERDICT:"))
      return { content: "VERDICT: CORRECT" };
    if (!hasWritten) {
      hasWritten = true;
      const file = { path: "add.js", content: "exports.add = (a, b) => a + b;\n" };
      return { content: "", toolCalls: [{ id: "c1", name: "file_write", arguments: file }] };
    }
    if (next !== undefined && JSON.stringify(request.messages).includes(next.message))
      next.asked ??= request;
    // Memory can stand behind it.
    heard.push(
      request.messages
        .slice(-3)
        .map(({ content }) => String(content))
        .join("\n"),
    );
    const text = left.shift() ?? "Nothing is left.";
    const finish_reason = text.endsWith("…") ? "length" : "stop";
    return { content: text.replace(/…$/u, ""), raw: { finish_reason } };
  };
  const provider = {
    id: "fixture",
    supports: ["text"],
    generate: async (request: ModelRequest) => answer(request),
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const response = answer(request);
      for (const content of response.content.split(/(?= )/u))
        if (content !== "") yield { kind: "model.stream.delta", content } as ModelStreamEvent;
      yield { kind: "model.stream.completed", response } as ModelStreamEvent;
    },
  } as unknown as ModelProvider;
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: root,
      env: process.env,
    },
    args: ["--model", "fixture", "--dangerously-allow-all-tools", "--no-learning"],
    workspaceRoot: root,
  });
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const nothing = (): void => undefined;
  try {
    await controller.start({
      onMessage: (message) => messages.push(message),
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onStatus: (patch) => status.push(patch),
      onApproval: nothing,
      onModelOptions: nothing,
      onExit: nothing,
    });
    const answered = (turns: number): Promise<void> =>
      vi.waitFor(
        () => {
          expect(messages.filter(({ id }) => id.startsWith("a-final-"))).toHaveLength(turns);
          expect(status.filter(({ busy }) => busy !== undefined).at(-1)?.busy).toBe(false);
        },
        { timeout: 30_000, interval: 50 },
      );
    controller.submit("write a function add(a, b) in add.js and make sure that it is right");
    await answered(1);
    if (next !== undefined) {
      controller.submit(next.message);
      await answered(2);
    }
  } finally {
    await controller.shutdown?.();
  }
  // The rows of the answer, each with what its id begins with.
  return messages.flatMap(({ id, text }) => {
    const kind = /^(?:went-on|refused-answer|stream-withdrawn|a-final)(?=-)/u.exec(id);
    return kind === null ? [] : [`${kind[0]}: ${text}`];
  });
}

const CUT = "Omega went on: the answer had reached the length limit of the model.";

it("an answer that was cut at the length limit stays, with why below it, and the model goes on where it stopped", async () => {
  const heard: string[] = [];
  expect(await rowsOf(["Row 1, Row 2, Ro…", "w 3."], undefined, heard)).toEqual([
    "refused-answer: Row 1, Row 2, Ro",
    `went-on: ${CUT}`,
    "a-final: w 3.",
  ]);
  expect(heard.at(-1)).toMatch(/on the screen up to there\. Go on exactly where it stopped/u);
}, 60_000);

it("the model of the next message knows the cut answer that stands on the screen", async () => {
  const next: { message: string; asked?: ModelRequest } = { message: "What was row 2 above?" };
  await rowsOf(["Row 1, Row 2, Ro…", "In short: 300 rows.", "It was Row 2."], next);
  const said = (next.asked?.messages ?? [])
    .filter(({ role, content }) => role === "assistant" && content !== "")
    .map(({ content }) => String(content));
  expect(said).toEqual([
    "Row 1, Row 2, Ro\n\n[this answer was cut off at the length limit of the model. Omega went on after it]",
    "In short: 300 rows.",
  ]);
}, 60_000);

it("the same cut answer again is not kept a second time", async () => {
  const rows = await rowsOf(["Row 1, Row 2, Ro…", "Row 1, Row 2, Ro…", "In short: 300 rows."]);
  expect(rows).toEqual([
    "refused-answer: Row 1, Row 2, Ro",
    `went-on: ${CUT}`,
    "stream-withdrawn: ",
    "a-final: In short: 300 rows.",
  ]);
}, 60_000);
