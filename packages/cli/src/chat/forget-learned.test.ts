/**
 * "Remember that ..." in the line chat is kept as something learned, not as a fact. A `/forget` finds it all the same, and the
 * next question does not get it any more.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { withChatUserMemory } from "./chat-user-memory.js";
import {
  forgetUserFactsReport,
  restoreForgottenRecords,
  type MemoryProjectScope,
} from "./memory-operator.js";

const PROJECT = "learned";
let root: string;
let file: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-forget-learned-"));
  file = path.join(root, "memory.json");
  await mkdir(path.join(root, "home"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** One message in a line chat of its own; what the model is given for it. */
async function ask(text: string, session: string): Promise<string> {
  const requests: ModelRequest[] = [];
  const quiet = { write: () => true };
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async (request) => {
      if (request.agent.id === CHAT_AGENT_ID) requests.push(request);
      return { content: "Noted." };
    },
  };
  await chatCommand(
    ["--no-tui", "--model", "fixture", "--project", PROJECT, "--session", session, text],
    {
      stdout: quiet,
      stderr: quiet,
      provider,
      memory: new FileMemoryStore(file),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: root,
    } as unknown as Parameters<typeof chatCommand>[1],
  );
  return JSON.stringify(requests.map(({ messages }) => messages));
}

it("erases what the line chat learned from a sentence, and brings it back on an undo", async () => {
  const question = "What is the name of my landlord?";
  const store = withChatUserMemory(new FileMemoryStore(file), undefined);
  const chat: MemoryProjectScope = {
    projectId: PROJECT,
    sessionId: "third",
    agentId: CHAT_AGENT_ID,
  };
  await ask("Remember that my landlord is Mr Okafor", "first");
  expect(await ask(question, "second")).toContain("Okafor");
  const report = await forgetUserFactsReport(store, "Okafor", chat);
  expect(report.failed).toEqual([]);
  expect(report.erased.length).toBeGreaterThan(0);
  expect(report.erased.every(({ verified }) => verified)).toBe(true);
  expect(JSON.stringify(await new FileMemoryStore(file).list())).not.toContain("Okafor");
  expect(await ask(question, "fourth")).not.toContain("Okafor");
  await restoreForgottenRecords(store, report.snapshots!, chat);
  expect(await ask(question, "fifth")).toContain("Okafor");
}, 60_000);
