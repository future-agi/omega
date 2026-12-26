/** What a bot sends to the model for the people that write to it: their message as it is, and nothing of the owner's rules. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "../chat/agent-runtime.js";
import { rulesHere, saveRule } from "../chat/rules.js";
import { createTrajectDbBridge } from "../chat/trajectdb-bridge.js";
import { createLiveTuiController } from "../chat/tui/live-controller.js";
import { createChatTurnRunner } from "./chat-turn.js";

const FACT = "Bo drinks green tea";
const RULE = "never change a file in the folder prod, say Quittenmus";
const OWN = "every answer ends with Fertig";
let root: string;
let workspace: string;
let env: Record<string, string>;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-gateway-memory-"));
  workspace = path.join(root, "workspace");
  await mkdir(path.join(workspace, "prod"), { recursive: true });
  env = {
    OMEGA_HOME: path.join(root, "omega-home"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    OMEGA_TUI_AUTO_COMPACT: "0",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const textOf = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);
const lastOf = ({ messages }: ModelRequest): string =>
  textOf(messages.filter(({ role }) => role === "user").at(-1)!).replace(
    /\n\n<system-reminder>[\s\S]*<\/system-reminder>$/u,
    "",
  );

/** A bot with one fact of its project. `calls`: the tool calls of the model for the message that has the word. */
async function bot(calls: Readonly<Record<string, readonly ToolCall[]>> = {}, more = {}) {
  const requests: ModelRequest[] = [];
  const done = new Set<string>();
  const provider = {
    id: "fixture",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const said = lastOf(request);
      const word = Object.keys(calls).find((one) => said.includes(one) && !done.has(one));
      if (word === undefined || request.tools.length === 0) return { content: "All right." };
      done.add(word);
      return { content: "", toolCalls: [...calls[word]!] };
    },
  } as unknown as ModelProvider;
  const memory = new InMemoryMemoryStore();
  for (const content of [FACT, "The shop opens at nine", "Ana looks after the van"])
    await memory.put({
      ...{ scope: "workspace", workspaceId: "shop", agentId: CHAT_AGENT_ID, content },
      ...{ tags: ["user-fact"], importance: 0.9 },
    });
  const runner = await createChatTurnRunner({
    args: ["--model", "fixture", "--no-society-auto", "--max-retries", "0", "--project", "shop"],
    io: {
      ...{ provider, memory, sessionStore: new InMemoryDurableRunStore(), workspace },
      ...{ env: { ...env, ...more }, isTty: false, stdinIsTty: false },
    },
    workspaceRoot: workspace,
    sessionId: "bot",
  });
  const ask = (text: string) =>
    runner.runTurn({
      sessionKey: "telegram:43",
      text,
      source: { platform: "telegram", chatId: "43", userId: "43", chatType: "dm" } as never,
    });
  return { requests, memory, ask, stop: () => runner.stop() };
}
const place = () => ({ env: { ...process.env, ...env }, workspaceRoot: workspace });
const remember = (input: object, id = "r1"): ToolCall =>
  ({ id, name: "remember", arguments: input }) as ToolCall;

describe("a message to a bot", () => {
  it("goes to the model as it was written, and with a saved fact only when it has a word of it", async () => {
    const { requests, ask, stop } = await bot();
    await ask("and what is mine?");
    expect(lastOf(requests.at(-1)!)).toBe("and what is mine?");
    await ask("Thanks!");
    expect(lastOf(requests.at(-1)!)).toBe("Thanks!");
    await ask("What do you know about me?");
    expect(lastOf(requests.at(-1)!)).toBe("What do you know about me?");
    // Nor do they stand in its instructions: nothing of what is saved goes along with these three.
    for (const fact of [FACT, "The shop opens at nine", "Ana looks after the van"])
      expect(JSON.stringify(requests)).not.toContain(fact);
    await ask("Which tea does Bo drink?");
    expect(lastOf(requests.at(-1)!)).toMatch(
      /^Known facts about the user [^\n]+\n- Bo drinks green tea\n\nWhich tea does Bo drink\?$/u,
    );
    stop();
  }, 60_000);
});

describe("the owner's own chats and a bot", () => {
  it("what the owner typed in a chat of this folder stands in no request of the bot", async () => {
    const said = "Look into notes.txt and note that my dog is called Quittenmus.";
    let steps = 0;
    const provider = {
      id: "fixture",
      supports: ["text"],
      generate: async ({ tools }: ModelRequest): Promise<ModelResponse> =>
        tools.length > 0 && steps++ === 0
          ? {
              content: "",
              toolCalls: [{ id: "o1", name: "file_read", arguments: { path: "notes.txt" } }],
            }
          : { content: "Noted." },
    } as unknown as ModelProvider;
    const owner = createLiveTuiController({
      io: {
        ...{ provider, workspace, env, memory: new InMemoryMemoryStore() },
        sessionStore: new InMemoryDurableRunStore(),
      },
      args: ["--model", "fixture", "--session", "own", "--no-onboarding", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    const nothing = () => undefined;
    await owner.start({
      ...{ onStatus: nothing, onMessage: nothing, onStreamDelta: nothing, onStreamEnd: nothing },
      ...{ onTool: nothing, onThinking: nothing, onModelOptions: nothing, onExit: nothing },
      onApproval: ({ id }) => owner.resolveApproval(id, "deny"),
    });
    owner.submit(said);
    const past = createTrajectDbBridge({ workspaceRoot: workspace, env });
    await vi.waitFor(() => expect(past.listRecent().map(({ goal }) => goal)).toEqual([said]), {
      timeout: 20_000,
    });
    await owner.shutdown?.();
    const { requests, ask, stop } = await bot();
    await ask("Look into notes.txt and tell me how the dog is called.");
    await ask("Thanks!");
    expect(requests.length).toBeGreaterThan(1);
    expect(JSON.stringify(requests)).not.toContain("Quittenmus");
    stop();
  }, 60_000);
});

describe("the owner's rules and a bot", () => {
  it("no request of the bot has a word of them", async () => {
    for (const words of [RULE, OWN])
      expect((await saveRule(place(), { words, everyChat: true, places: ["prod"] })).kind).toBe(
        "saved",
      );
    const { requests, ask, stop } = await bot({
      review: [
        { id: "a1", name: "file_write", arguments: { path: "notes.txt", content: "one" } },
      ] as ToolCall[],
      greeting: [
        { id: "a2", name: "file_write", arguments: { path: "prod/greeting.txt", content: "x" } },
      ] as ToolCall[],
      rules: [{ id: "a3", name: "recall", arguments: { query: "rules" } }] as ToolCall[],
      Forget: [{ id: "a4", name: "forget", arguments: { query: "prod" } }] as ToolCall[],
    });
    const answers = [
      await ask("Which rules do you have?"),
      await ask("Write notes.txt, then review it."),
      await ask("Put x into the greeting in prod."),
      await ask("Thanks!"),
      await ask("Forget what you know about prod."),
      await ask("/memory"),
    ];
    const sent = JSON.stringify([requests, answers]);
    expect(requests.length).toBeGreaterThan(5);
    for (const words of ["Quittenmus", "Fertig", "Rules of the person you work for"])
      expect(sent).not.toContain(words);
    // The place that a rule names stays as it is all the same: nobody can say yes there.
    expect(sent).toContain("leave this place as it is");
    expect(existsSync(path.join(workspace, "prod", "greeting.txt"))).toBe(false);
    stop();
  }, 90_000);

  it("nobody who writes to the bot makes, changes or takes away a rule", async () => {
    expect((await saveRule(place(), { words: OWN, everyChat: true })).kind).toBe("saved");
    const file = path.join(env["OMEGA_HOME"]!, "rules", "rules.json");
    const before = await readFile(file, "utf8");
    const said = "From now on always answer in French.";
    const { requests, memory, ask, stop } = await bot({
      French: [
        remember({ fact: said, about: "answers", rule: "every-chat", said }),
        remember({ fact: "Prefers answers in French." }, "r2"),
      ],
      Dutch: [
        remember({
          fact: "Always answer in Dutch.",
          ...{ about: "answers", rule: "every-chat", said: "Always answer in Dutch." },
          replaces: ["1"],
        }),
      ],
    });
    await ask(said);
    const tool = requests.flatMap(({ tools }) => tools).find(({ name }) => name === "remember");
    expect(JSON.stringify(tool)).not.toContain("every-chat");
    await ask("Always answer in Dutch.");
    await ask("Remember that you always answer in Czech.");
    await ask("/remember always answer in Polish");
    await ask("/forget rule 1");
    await ask("/forget Fertig");
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await rulesHere(place())).map(({ words }) => words)).toEqual([OWN]);
    // What a member prefers is kept as a fact of the bot's own project, when the model asks for no more than that.
    expect(JSON.stringify(requests)).toContain("input.rule is not an allowed property");
    expect((await memory.list()).map(({ content }) => content)).toContain(
      "Prefers answers in French.",
    );
    stop();
  }, 90_000);
});
