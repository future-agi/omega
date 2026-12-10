import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/memory/stores";
import { memoryAnswerBasis, memoryAnswerContract, memoryRecallEvidenceNote } from "@omega/memory/machinery";
import { agent, runAgent } from "./framework.js";
import { memoryTools } from "./memory-tools.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/** A scripted model: calls `toolName` with `args` on its first turn, then echoes the tool result. */
function scripted(toolName: string, args: Record<string, string>): ModelProvider & { readonly results: string[] } {
  const results: string[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    results,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const tool = [...request.messages].reverse().find((message) => message.role === "tool");
      if (tool === undefined) {
        return { content: "", toolCalls: [{ id: `call_${toolName}`, name: toolName, arguments: args }] };
      }
      const text = typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
      results.push(text);
      return { content: `done: ${text}` };
    }
  } as ModelProvider & { readonly results: string[] };
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function fileStore(): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-memory-tools-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"));
}

describe("memoryTools", () => {
  it("remembers a fact in one session, checked on disk, and finds it in another", async () => {
    const memory = await fileStore();
    const tools = memoryTools({ store: memory });
    expect(tools.map((tool) => tool.name)).toEqual(["memory_remember", "memory_search"]);

    const saver = scripted("memory_remember", { fact: "Ada prefers aisle seats." });
    await runAgent(agent({ name: "Concierge", instructions: "Save facts.", model: "scripted", tools }), "Remember: aisle seats.", {
      providers: [saver],
      memory,
      run: { userId: "ada", sessionId: "monday" }
    });
    expect(saver.results[0]).toContain('"ok":true');
    expect(saver.results[0]).toContain('"checkedAgainst":"disk"');
    const stored = await memory.list();
    expect(stored.find((record) => record.content === "Ada prefers aisle seats.")).toMatchObject({ scope: "user", ownerId: "ada" });

    const finder = scripted("memory_search", { query: "aisle seats" });
    await runAgent(agent({ name: "Concierge", instructions: "Look it up.", model: "scripted", tools }), "Which seats do I prefer?", {
      providers: [finder],
      memory,
      run: { userId: "ada", sessionId: "friday" }
    });
    expect(finder.results[0]).toContain("Ada prefers aisle seats.");
  });

  it("does not show one user's facts to another, and refuses to save without a signed-in user", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({ scope: "user", ownerId: "bob", kind: "preference", content: "Bob prefers window seats.", tags: [], importance: 0.8 });
    const tools = memoryTools({ store: memory, names: { search: "lookup", remember: "save" } });

    const finder = scripted("lookup", { query: "window seats" });
    await runAgent(agent({ name: "Concierge", instructions: "Look it up.", model: "scripted", tools }), "Which seats?", {
      providers: [finder],
      memory,
      run: { userId: "ada", sessionId: "s" }
    });
    expect(finder.results[0]).not.toContain("Bob prefers window seats.");

    const anonymous = scripted("save", { fact: "I like trains." });
    await runAgent(agent({ name: "Concierge", instructions: "Save facts.", model: "scripted", tools }), "Remember trains.", {
      providers: [anonymous],
      memory
    });
    expect(anonymous.results[0]).toContain("No signed-in user: nothing stored.");
    expect((await memory.list()).some((record) => record.content === "I like trains.")).toBe(false);
  });

  it("a fact saved with `replaces` supersedes the old one in search, and only the caller's own facts can be replaced", async () => {
    const memory = new InMemoryMemoryStore();
    const old = await memory.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats on flights.", tags: [], importance: 0.8 });
    const bobs = await memory.put({ scope: "user", ownerId: "bob", content: "Bob prefers aisle seats on flights.", tags: [], importance: 0.8 });
    const tools = memoryTools({ store: memory });
    const run = { userId: "ada", sessionId: "s" };

    const refused = scripted("memory_remember", { fact: "Ada prefers window seats on flights.", replaces: [bobs.id] } as never);
    await runAgent(agent({ name: "C", instructions: "x", model: "scripted", tools }), "Update.", { providers: [refused], memory, run });
    expect(refused.results[0]).toContain("Unknown fact id");
    expect((await memory.list()).some((record) => record.content.includes("window"))).toBe(false);

    const saver = scripted("memory_remember", { fact: "Ada prefers window seats on flights.", replaces: [old.id] } as never);
    await runAgent(agent({ name: "C", instructions: "x", model: "scripted", tools }), "Update.", { providers: [saver], memory, run });
    expect(saver.results[0]).toContain('"replaced"');

    const finder = scripted("memory_search", { query: "which seats on flights" });
    await runAgent(agent({ name: "C", instructions: "x", model: "scripted", tools }), "Seats?", { providers: [finder], memory, run });
    expect(finder.results[0]).toContain("window seats");
    expect(finder.results[0]).not.toContain("aisle seats");
    expect(finder.results[0]).toContain(`"id"`);
  });

  it("DC-05: the same user id in two organizations cannot replace the other organization's fact", async () => {
    const memory = new InMemoryMemoryStore();
    const acme = await memory.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "Ada at Acme prefers aisle seats on flights.", tags: [], importance: 0.8 });
    const tools = memoryTools({ store: memory });
    const globex = { userId: "ada", orgId: "globex", sessionId: "s" };

    const refused = scripted("memory_remember", { fact: "Ada at Globex prefers window seats on flights.", replaces: [acme.id] } as never);
    await runAgent(agent({ name: "C", instructions: "x", model: "scripted", tools }), "Update.", { providers: [refused], memory, run: globex });
    expect(refused.results[0]).toContain("Unknown fact id");
    expect((await memory.list()).some((record) => record.content.includes("Globex"))).toBe(false);

    const own = scripted("memory_remember", { fact: "Ada at Acme prefers window seats on flights.", replaces: [acme.id] } as never);
    await runAgent(agent({ name: "C", instructions: "x", model: "scripted", tools }), "Update.", { providers: [own], memory, run: { userId: "ada", orgId: "acme", sessionId: "s" } });
    expect(own.results[0]).toContain('"replaced"');
  });
});

describe("memoryTools search contract", () => {
  it.each(["omitted", "false", "inherited"] as const)("keeps next's literal descriptions, empty/nonempty recall notes and record bytes when answerFromRecalledEvidence is %s", async (mode) => {
    const memory = new InMemoryMemoryStore();
    const options = { store: memory, ...(mode === "false" ? { answerFromRecalledEvidence: false } : {}) };
    const tools = (() => {
      if (mode !== "inherited") return memoryTools(options);
      const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "answerFromRecalledEvidence");
      try {
        Object.defineProperty(Object.prototype, "answerFromRecalledEvidence", { value: true, configurable: true, writable: true });
        return memoryTools(options);
      } finally {
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, "answerFromRecalledEvidence");
        else Object.defineProperty(Object.prototype, "answerFromRecalledEvidence", descriptor);
      }
    })();
    expect(tools[0].description).toBe(
      "Save a lasting fact about the signed-in user for later conversations. " +
      "If the fact changes or corrects something saved earlier (a preference, a person, a date, a number), " +
      "call memory_search first and pass the old fact's id in `replaces`, so the old fact stops being recalled."
    );
    expect(tools[1].description).toBe(
      "Search what you know about the signed-in user. Each result has an id, usable in memory_remember's `replaces`. " +
      "When `facts` is not empty, those are things you know: answer from them and never say you have no information."
    );
    const concierge = agent({ name: "C", instructions: "x", model: "scripted", tools });
    const run = { userId: "ada", sessionId: "off-byte-control" };
    const miss = scripted("memory_search", { query: "aisle seats" });
    await runAgent(concierge, "Seats?", { providers: [miss], memory, run });
    expect(miss.results[0]).toBe('{"ok":true,"note":"Nothing is stored about this yet.","facts":[],"records":[]}');

    const stored = await memory.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: [], importance: 0.8 });
    const hit = scripted("memory_search", { query: "aisle seats" });
    await runAgent(concierge, "Seats?", { providers: [hit], memory, run });
    // Freeze next's key order as well as its values: no source/assertion metadata may leak into OFF.
    expect(hit.results[0]).toBe(JSON.stringify({
      ok: true,
      note: "These facts were recalled from memory. Answer from them.",
      facts: ["Ada prefers aisle seats."],
      records: [{ id: stored.id, fact: "Ada prefers aisle seats.", written: stored.updatedAt }]
    }));
    expect(await memory.list()).toEqual([stored]);
  });

  it.each(["default", "without-contract"] as const)("uses the new descriptions, recall notes and record basis only with own true (%s)", async (mode) => {
    const memory = new InMemoryMemoryStore();
    const tools = memoryTools({
      store: memory,
      answerFromRecalledEvidence: true,
      ...(mode === "without-contract" ? { answerContract: false as const } : {})
    });
    expect(tools[0].description).toBe(
      "Save a lasting fact about the signed-in user for later conversations. " +
      "If the fact changes or corrects something saved earlier (a preference, a person, a date, a number), " +
      "call memory_search first and pass the old fact's id in `replaces`, so the old fact stops being recalled. " +
      "Do not save your own suggestion or inference as an endorsed user preference without explicit user confirmation."
    );
    expect(tools[1].description).toBe(
      "Search what you know about the signed-in user. Each result has an id, usable in memory_remember's `replaces`. " +
      "Nonempty results are related evidence, not a guarantee that the live question is answered. " +
      "Use the returned note and records' source/assertion basis; empty recall does not mean the store is empty."
    );
    const concierge = agent({ name: "C", instructions: "x", model: "scripted", tools });
    const run = { userId: "ada", sessionId: "on-byte-control" };
    const miss = scripted("memory_search", { query: "aisle seats" });
    await runAgent(concierge, "Seats?", { providers: [miss], memory, run });
    const empty = JSON.parse(miss.results[0]!);
    const emptyNote = "No relevant memories were recalled by this search; this does not mean nothing is stored.";
    expect(empty.note).toContain(emptyNote);
    expect(empty.note).toBe([
      memoryRecallEvidenceNote(false),
      ...(mode === "without-contract" ? [] : [memoryAnswerContract("question-sensitive"), "If the system answer contract specifies an exact missing-fact reply, use its wording."])
    ].join("\n"));
    expect(empty.facts).toEqual([]);
    expect(empty.records).toEqual([]);

    const stored = await memory.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: [], importance: 0.8 });
    const hit = scripted("memory_search", { query: "aisle seats" });
    await runAgent(concierge, "Seats?", { providers: [hit], memory, run });
    const recalled = JSON.parse(hit.results[0]!);
    const hitNote = "Related evidence was recalled; it may not answer the live question.";
    expect(recalled.note).toContain(hitNote);
    expect(recalled.note).toBe([
      memoryRecallEvidenceNote(true),
      ...(mode === "without-contract" ? [] : [memoryAnswerContract("question-sensitive"), "If the system answer contract specifies an exact missing-fact reply, use its wording."])
    ].join("\n"));
    expect(recalled.facts).toEqual(["Ada prefers aisle seats."]);
    expect(JSON.stringify(recalled.records)).toBe(JSON.stringify([
      { id: stored.id, fact: "Ada prefers aisle seats.", ...memoryAnswerBasis(stored) }
    ]));
    expect(await memory.list()).toEqual([stored]);
  });

  it("describes related evidence without equating empty recall with an empty store", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({ scope: "user", ownerId: "ada", content: "Ada eats fish (pescatarian).", tags: [], importance: 0.8 });
    const tools = memoryTools({ store: memory, answerFromRecalledEvidence: true });
    const search = tools.find((t) => t.name === "memory_search")!;
    expect(String(search.description)).toContain("not a guarantee that the live question is answered");
    expect(String(search.description)).not.toContain("never say you have no information");

    const hit = scripted("memory_search", { query: "diet fish" });
    await runAgent(agent({ name: "C", instructions: "x", model: "scripted", tools }), "Diet?", { providers: [hit], memory, run: { userId: "ada", sessionId: "s" } });
    expect(hit.results[0]).toContain("Related evidence was recalled; it may not answer the live question.");
    expect(hit.results[0]).toContain("pescatarian");

    const miss = scripted("memory_search", { query: "favourite colour" });
    await runAgent(agent({ name: "C", instructions: "x", model: "scripted", tools }), "Colour?", { providers: [miss], memory, run: { userId: "ada", sessionId: "s2" } });
    expect(miss.results[0]).toContain("No relevant memories were recalled by this search; this does not mean nothing is stored.");
    expect(miss.results[0]).not.toContain("Nothing is stored about this yet.");
    expect(await memory.list()).toHaveLength(1);
  });
});
