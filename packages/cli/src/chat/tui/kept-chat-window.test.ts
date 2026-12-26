/** What was allowed in a chat, in the full screen: a person who opens it has it again, a chat without a person has not, /delete ends it. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { ChatSessionStoreV2 } from "../session-store-v2.js";
import {
  leaveKeptAnswers,
  openKeptAnswers,
  SessionToolApprovals,
} from "../session-tool-approvals.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController } from "./types.js";

let home = "";
let shop = "";
let env: NodeJS.ProcessEnv = {};
let live: ChatTuiController | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-kept-window-"));
  shop = path.join(home, "shop");
  mkdirSync(shop);
  env = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, "omega") };
  recordDirectoryTrustDecision({ workspaceRoot: shop, decision: "trusted", sessionId: "t", env });
});
afterEach(async () => {
  await live?.shutdown?.();
  rmSync(home, { recursive: true, force: true });
});

const provider = {
  id: "fixture",
  supports: ["text"],
  generate: async () => ({ content: "done" }),
  async *stream() {
    yield { kind: "model.stream.delta", content: "done" };
    yield { kind: "model.stream.completed", response: { content: "done" } };
  },
} as unknown as ModelProvider;

/** Opens the chat "a" and gives what stands in it. */
async function open(headless = false): Promise<{
  readonly said: () => string;
  readonly submit: (text: string) => void;
  readonly allowed: () => number | undefined;
}> {
  await live?.shutdown?.();
  const said: string[] = [];
  let count: number | undefined;
  const nothing = (): void => {};
  live = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: shop, env },
    args: ["--model", "fixture", "--no-society-auto", "--session", "a"],
    workspaceRoot: shop,
    headless,
  });
  await live.start({
    onMessage: (message) => void said.push(JSON.stringify(message)),
    onStreamDelta: nothing,
    onStreamEnd: (...ended: unknown[]) => void said.push(JSON.stringify(ended)),
    onTool: nothing,
    onThinking: nothing,
    onStatus: ({ allowedInChat }) => {
      count = allowedInChat ?? count;
    },
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  });
  return {
    said: () => said.join("\n"),
    submit: (text) => live!.submit(text),
    allowed: () => count,
  };
}

const folder = (): string => path.join(env["OMEGA_HOME"]!, "chat-answers");
const files = (): readonly string[] => (existsSync(folder()) ? readdirSync(folder()) : []);
const HELD = { trustedFolder: true, fenced: true };
const ROW = "Still allowed in this chat: npm test";

/** One turn in the chat, and then a yes to npm test in it. */
async function allowed(): Promise<void> {
  const first = await open();
  first.submit("go");
  await vi.waitFor(() => expect(first.said()).toContain("done"), { timeout: 20_000 });
  await live?.shutdown?.();
  live = undefined;
  const store = new ChatSessionStoreV2(path.join(shop, ".omega/chat-sessions.json"), {
    notify: () => undefined,
  });
  const record = (await store.findBySessionId("a"))!;
  const answers = new SessionToolApprovals();
  openKeptAnswers(answers, {
    store,
    recordId: record.id,
    workspaceRoot: shop,
    env,
    mode: "default",
  });
  answers.familiesOnCard(
    [{ name: "npm test", place: shop, ranIn: shop, print: "a".repeat(64) }],
    HELD,
  )();
  leaveKeptAnswers(answers);
  expect(files()).toEqual([expect.stringMatching(/\.json$/u)]);
}

it("what is allowed stands beside the level as soon as the chat is open, before anything is typed", async () => {
  await allowed();
  const again = await open();
  expect(again.said()).toContain(ROW);
  expect(again.allowed()).toBe(1);
}, 60_000);

it("a chat that nobody sits at takes nothing along and leaves the file as it is", async () => {
  await allowed();
  const place = path.join(folder(), files()[0]!);
  const before = readFileSync(place, "utf8");
  const headless = await open(true);
  expect(headless.said()).not.toContain("Still allowed");
  expect(files()).toEqual([path.basename(place)]);
  expect(readFileSync(place, "utf8")).toBe(before);
}, 90_000);

it("/delete ends it for this window and the next one, and leaves no file", async () => {
  await allowed();
  const again = await open();
  expect(again.said()).toContain(ROW);
  expect(files()).toEqual([expect.stringMatching(/\.open$/u)]);
  live?.dispatchSlash?.("/delete confirm");
  await vi.waitFor(() => expect(files(), again.said().slice(-900)).toEqual([]), {
    timeout: 20_000,
  });
  expect((await open()).said()).not.toContain("Still allowed");
  expect(files()).toEqual([]);
}, 90_000);
