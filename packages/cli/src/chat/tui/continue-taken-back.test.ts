/**
 * Full screen: `/continue` runs the turn again that Esc stopped. When a command took that turn out of the chat, or
 * another session is open, there is nothing to continue.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

let root = "";
const open: ChatTuiController[] = [];
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-continue-"));
  mkdirSync(path.join(root, "ws"));
  for (const name of ["HOME", "OMEGA_HOME"]) vi.stubEnv(name, path.join(root, name));
});
afterEach(async () => {
  for (const controller of open.splice(0)) await controller.shutdown?.();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const PARCELS = "send the parcels";
/** Long enough that `/compact` finds something to save. */
const NOTED = `Noted. ${"The depot opens at nine. ".repeat(200)}`;

/** A chat with one answered turn and "send the parcels" stopped by Esc after `answer`; then `command` ran. */
async function afterCommand(answer: string, command: string) {
  const asked: string[] = [];
  const texts: string[] = [];
  const provider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "Parcels were asked for." }),
    async *stream({ messages, signal }: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const last = messages.filter(({ role }) => role === "user").at(-1)?.content;
      asked.push(typeof last === "string" ? last : JSON.stringify(last));
      if (asked.at(-1)!.startsWith("Summarize the conversation")) {
        yield { kind: "model.stream.completed", response: { content: "Parcels were asked for." } };
        return;
      }
      if (asked.at(-1)!.includes(PARCELS)) {
        if (answer !== "") yield { kind: "model.stream.delta", content: answer };
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return;
      }
      yield { kind: "model.stream.completed", response: { content: NOTED } };
    },
  } as unknown as ModelProvider;
  const sessionStore = new InMemoryDurableRunStore();
  const start = async (session: string): Promise<ChatTuiController> => {
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: path.join(root, "ws"),
      },
      args: ["--model", "fixture", "--session", session, "--brain-dir", path.join(root, "brain")],
      workspaceRoot: path.join(root, "ws"),
    });
    open.push(controller);
    const ignore = (): void => {};
    await controller.start({
      onMessage: ({ text }) => texts.push(text),
      onStreamDelta: ignore,
      onStreamEnd: ignore,
      onTool: ignore,
      onThinking: ignore,
      onStatus: ({ settledTurn }) => settledTurn === true && texts.push("(settled)"),
      onApproval: ignore,
      onModelOptions: ignore,
      onSocietyTree: ignore,
      onExit: ignore,
    } as TuiEventHandlers);
    controller.setWorkflowMode?.("direct");
    return controller;
  };
  const ask = async (controller: ChatTuiController, line: string): Promise<void> => {
    controller.submit(line);
    await vi.waitFor(() => expect(texts).toContain("(settled)"), { timeout: 20_000 });
    texts.length = 0;
  };
  const other = await start("other");
  await ask(other, "another talk");
  await other.shutdown?.();
  const controller = await start("s1");
  await ask(controller, "hello there");
  controller.submit(PARCELS);
  await vi.waitFor(() => expect(asked.at(-1)).toContain(PARCELS), { timeout: 20_000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  controller.interrupt();
  await vi.waitFor(() => expect(texts.join("\n")).toContain("/continue"), { timeout: 20_000 });
  expect(controller.hasInterruptedTurn?.()).toBe(true);
  texts.length = 0;
  asked.length = 0;
  controller.dispatchSlash?.(command);
  await vi.waitFor(() => expect(texts.length).toBeGreaterThan(0), { timeout: 20_000 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { controller, asked, receipt: texts.join("\n") };
}

describe.each([
  ["with half an answer", "The north parcel"],
  ["before any answer", ""],
])("full screen: a turn stopped %s", (_, answer) => {
  it.each([
    ["/rewind 1", /Rewound 1 turn/u],
    ["/resume other", /is open again/u],
    ["/checkpoint-fresh", /fresh/iu],
    ["/delete confirm", /delete/iu],
  ])(
    "%s takes it away: /continue does not run it again",
    async (command, receipt) => {
      const chat = await afterCommand(answer, command);
      expect(chat.receipt).toMatch(receipt);
      expect(chat.controller.hasInterruptedTurn?.()).toBe(false);
      expect(chat.controller.resumeInterrupted?.()).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(chat.asked).toEqual([]);
    },
    60_000,
  );

  it.each([
    ["/context", /counted roughly: /u],
    ["/resume s1", /is loaded again/u],
    ["/fork f1", /f1/u],
    ["/compact --keep 0", /Compacted|folded/iu],
  ])(
    "%s leaves it in the chat: /continue runs it again",
    async (command, receipt) => {
      const chat = await afterCommand(answer, command);
      expect(chat.receipt).toMatch(receipt);
      expect(chat.controller.resumeInterrupted?.()).toBe(true);
      await vi.waitFor(() => expect(chat.asked.at(-1)).toContain(PARCELS), { timeout: 20_000 });
    },
    60_000,
  );
});
