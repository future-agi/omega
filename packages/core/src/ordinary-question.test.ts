import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it } from "vitest";
import { assembleContextPack } from "./contexts.js";
import { asksForAdvice, ORDER_IS_FOR_NOTES_ONLY, whatItTells } from "./ordinary-question.js";
import type { AgentSpec, MemoryPolicy } from "./types.js";

const id = { workspaceId: "w", sessionId: "s" };
const MEMORY: MemoryPolicy = {
  enabled: true,
  scopes: ["session", "workspace"],
  topK: 8,
  writeUserMessages: true,
  writeAssistantMessages: true,
  tags: ["conversation"],
};

/** A chat so far: what the person typed, what Omega answered. The runtime notes both with their role. */
const SAID: readonly (readonly [person: string, omega: string])[] = [
  ["my landlord is Mr Okafor and he likes gardens", "Noted: your landlord is Mr Okafor."],
  ["the staging server is called heron", "Got it, the staging server is heron."],
  ["we ship the shop on Thursdays", "Understood."],
  ["Tomas is allergic to peanuts. What can i cook for him?", "Rice with vegetables is safe."],
  ["why is the sky blue?", "Air scatters blue light more than red light."],
  ["how do i cook rice?", "Two parts water, one part rice, 12 minutes."],
  ["what is a good gift for a teacher?", "A plant or a book."],
  ["write a short text about spring for my newsletter", "Spring is here, the days grow longer."],
  [
    "compare postgres and mysql for a small shop: speed, cost, backup",
    "Postgres has more features.",
  ],
  ["what is a healthy breakfast?", "Oats with fruit."],
];

async function chat(): Promise<InMemoryMemoryStore> {
  const memory = new InMemoryMemoryStore({ graph: true });
  const note = (content: string, turnRole: string) =>
    memory.put({
      ...id,
      scope: "session",
      agentId: "chat",
      content,
      tags: ["conversation"],
      importance: 0.3,
      metadata: { runId: "r", turnRole },
    });
  for (const [person, omega] of SAID) {
    await note(person, "user");
    await note(omega, "assistant");
  }
  return memory;
}

async function order(
  memory: InMemoryMemoryStore,
  question: string,
  policy = MEMORY,
): Promise<string> {
  const agent: AgentSpec = {
    id: "chat",
    name: "Chat",
    model: "m",
    instructions: "Help.",
    memory: policy,
  };
  const context = { runId: "r2", traceId: "t", sessionId: "s", agent };
  const pack = await assembleContextPack({
    agent,
    input: { input: question, ...id },
    context,
    memory,
  });
  return pack.answerPolicy ?? "";
}

const ORDER = "Memory answer contract";

describe("an ordinary question in a chat with a history", () => {
  it("is not tied to the notes: asked before, near something asked before, or about a thing of the person's", async () => {
    const memory = await chat();
    for (const question of [
      "why is the sky blue?",
      "how do i cook rice?",
      "what is a good gift for a teacher?",
      "what is a healthy breakfast?",
      "how long do i cook rice in a pot?",
      "when does spring start?",
      "what is the difference between postgres and mysql?",
      "is breakfast important?",
      "how do i clean my shoes?",
      "why is my phone so slow?",
      "what should i cook for my friends?",
      "how do we split a bill?",
      "can i freeze my bread?",
      "why does my code not compile?",
    ])
      expect(await order(memory, question), question).not.toContain(ORDER);
  });

  it("answers from the notes what the person told, and says openly what they never told", async () => {
    const memory = await chat();
    for (const question of [
      "who is my landlord?",
      "what is the name of the staging server?",
      "when do we ship the shop?",
      "which server is called heron?",
      "what is Tomas allergic to?",
      "do you remember my landlord?",
      "can you tell me who my landlord is?",
      "what is my sister's name?",
      "where do i live and what is my address?",
      "when is my birthday?",
      "what did i tell you about my car?",
    ]) {
      const text = await order(memory, question);
      expect(text, question).toContain(ORDER);
      expect(text, question).toContain("say exactly: not in memory");
      expect(text, question).toContain(ORDER_IS_FOR_NOTES_ONLY);
    }
  });

  it("changes nothing for whoever switched the contract on, or keeps another kind of memory", async () => {
    const memory = await chat();
    const on = { ...MEMORY, retrieval: { answerFromRecalledEvidence: true } };
    const { tags: _tags, ...knowledge } = MEMORY;
    for (const policy of [on, knowledge])
      for (const question of ["why is the sky blue?", "how do i clean my shoes?"]) {
        const text = await order(memory, question, policy);
        expect(text, question).toContain(ORDER);
        expect(text, question).not.toContain(ORDER_IS_FOR_NOTES_ONLY);
      }
  });
});

describe("what a note tells", () => {
  it("nothing when it only asks or requests, each sentence on its own", () => {
    for (const text of [
      "why is the sky blue?",
      "how do i cook rice",
      "whats the difference between let and const?",
      "write a short text about spring",
      "please explain photosynthesis",
      "can you give me a name for a cat",
      "ok, and how long do i boil an egg?",
      "Suggest a book. Which one is short?",
    ])
      expect(whatItTells(text), text).toBe("");
    expect(whatItTells("Tomas is allergic to peanuts. What can i cook for him?")).toBe(
      "Tomas is allergic to peanuts.",
    );
    expect(whatItTells("What about the server? It is now called heron.")).toBe(
      "It is now called heron.",
    );
    for (const text of [
      "my landlord is Mr Okafor",
      "use tabs, not spaces",
      "remember that i work at night",
      "Do not deploy on Fridays.",
      "Will owns payments.",
      "What a mess, the build is red",
    ])
      expect(whatItTells(text), text).toBe(text);
  });
});

describe("a question for advice", () => {
  it("is one for know-how, not one for a fact about the person", () => {
    for (const text of [
      "how do i clean my shoes?",
      "so why is my phone slow?",
      "can i freeze my bread?",
      "what should we cook?",
      "what's wrong with my code?",
    ])
      expect(asksForAdvice(text), text).toBe(true);
    for (const text of [
      "who is my landlord?",
      "how old is my dog?",
      "how many servers do we have?",
      "why did we choose postgres?",
      "how do i like my coffee?",
      "how do we usually ship?",
      "can you tell me who my landlord is?",
      "could you remind me of my address?",
      "how do you remember my name?",
    ])
      expect(asksForAdvice(text), text).toBe(false);
  });
});
