import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, InMemoryMemoryStore, type MemoryStore, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createWebChatServer } from "../web-command.js";
import { CHAT_AGENT_ID, chatAgent } from "./agent-runtime.js";
import { withRankedRecall } from "./ranked-recall.js";

const isChoice = (request: ModelRequest) => request.agent.id === "omega-memory-selector";
const newModel = () =>
  functionModel({
    id: "m",
    respond: (request) => (isChoice(request) ? "[m1]" : "Here is an answer."),
  });
/** What the model reads when it may answer from the person's notes only. */
const ONLY_FROM_NOTES = "say exactly: not in memory";
const identity = { workspaceId: "w", sessionId: "s" };

const LANDLORD = "who is my landlord?";
const ORDINARY = [
  "write a short text about spring for my newsletter",
  "how do i cook rice?",
  "give me a name for a cat",
  "what is a good gift for a teacher?",
  "explain photosynthesis in simple words",
  "how do i remove a coffee stain?",
  "suggest a book about history",
  "how long do i boil an egg?",
  "translate good morning to spanish",
  "what is a healthy breakfast?",
  "how do i tie a tie?",
  "write a birthday wish for my brother",
  "which city has the most bridges?",
  "why is the sky blue?",
  // Asked again, near something asked before, and about a thing of the person's: still ordinary questions.
  "how do i cook rice?",
  "when does spring start?",
  "how do i clean my shoes?",
  "why is the sky blue?",
];
/** Told in a chat before: what stands in the same chat is read there, and no note says it again. */
const BEFORE = ["my landlord is Mr Okafor and he likes gardens", "my sister lives in Lisbon"];
const CHAT = [...ORDINARY, LANDLORD];

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-ranked-recall-"));
  for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"])
    vi.stubEnv(key, path.join(home, key));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function storeWithNotes(count: number): Promise<MemoryStore> {
  const store = new InMemoryMemoryStore({ graph: true });
  const note = (content: string) =>
    store.put({
      ...identity,
      scope: "session",
      agentId: CHAT_AGENT_ID,
      content,
      tags: ["conversation"],
      importance: 0.3,
    });
  await note("My landlord is Mr Okafor");
  for (let index = 0; index < count; index += 1)
    await note(`note ${index} about my garden and my landlord's house`);
  return store;
}

async function answering(memory: MemoryStore, question: string): Promise<readonly ModelRequest[]> {
  const model = newModel();
  const { spec } = chatAgent("m", []);
  const app = createOmega({ providers: [model], memory, agents: [spec], defaultAgent: spec.id });
  await app.run(question, identity);
  return model.requests;
}

describe("what a chat recalls before a turn", () => {
  it("comes by rank: the runtime's own way, without the request that lets a model choose", async () => {
    const plain = await answering(await storeWithNotes(40), LANDLORD);
    expect(plain.filter(isChoice).length).toBeGreaterThan(0); // the runtime's default, which other programs keep
    const ranked = await answering(withRankedRecall(await storeWithNotes(40)), LANDLORD);
    expect(ranked).toHaveLength(1);
    const text = JSON.stringify(ranked[0]!.messages);
    expect(text).toContain("My landlord is Mr Okafor");
    expect(text).toContain("Memory answer contract"); // a question about the person is still answered from the notes
  });

  it("lets the model choose when the profile says so by name", async () => {
    vi.stubEnv("OMEGA_CHAT_MEMORY_PROFILE", "conversational-model100");
    const requests = await answering(withRankedRecall(await storeWithNotes(40)), LANDLORD);
    expect(requests.filter(isChoice).length).toBeGreaterThan(0);
  });

  it("is the same store in everything else", async () => {
    const inner = await storeWithNotes(2);
    const store = withRankedRecall(inner);
    expect(await store.list()).toEqual(await inner.list());
    const added = await store.put({
      ...identity,
      scope: "session",
      agentId: CHAT_AGENT_ID,
      content: "new",
      tags: [],
      importance: 0.5,
    });
    expect((await inner.list()).map((record) => record.id)).toContain(added.id);
    expect(Object.getOwnPropertyDescriptor(inner, "perSearchSelector")?.value).toBe(true); // the store itself is not changed
  });

  it("costs one request a message in a line chat with a history, and an ordinary question is not tied to the notes", async () => {
    const model = newModel();
    for (const [session, messages, provider] of [
      ["before", BEFORE, newModel()],
      ["s", CHAT, model],
    ] as const) {
      const code = await chatCommand(["--no-tui", "--model", "m", "--session", session], {
        stdout: { write: () => true },
        isTty: false,
        provider,
        workspace: home,
        stdin: (async function* () {
          yield* messages;
          yield "/exit";
        })(),
      });
      expect(code).toBe(0);
    }
    expect(model.requests.filter(isChoice)).toEqual([]);
    expect(model.requests).toHaveLength(CHAT.length);
    const tied = CHAT.filter((_, index) =>
      JSON.stringify(model.requests[index]!.messages).includes(ONLY_FROM_NOTES),
    );
    expect(tied).toEqual([LANDLORD]);
    expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain("Mr Okafor");
  });

  it("costs one request a message in omega web, and an ordinary question is not tied to the notes", async () => {
    const model = newModel();
    const server = await createWebChatServer({
      provider: model,
      toolSelection: "none",
      workspace: home,
      env: {},
    });
    try {
      for (const message of [...BEFORE, ...CHAT]) {
        const response = await fetch(`${server.url}/api/chat`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: server.cookie,
            origin: server.url,
          },
          body: JSON.stringify({ message, sessionId: "s" }),
        });
        expect(response.status).toBe(200);
        await response.text();
      }
    } finally {
      await server.close();
    }
    expect(model.requests.filter(isChoice)).toEqual([]);
    const sent = model.requests.map(({ messages }) => JSON.stringify(messages));
    expect(sent).toHaveLength(BEFORE.length + CHAT.length);
    // Its notes are of this one chat, where the person's words stand: the last question is answered from those.
    expect(sent.filter((request) => request.includes(ONLY_FROM_NOTES))).toEqual([]);
    expect(sent.at(-1)?.split("Mr Okafor")).toHaveLength(2);
  });
});
