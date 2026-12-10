import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack } from "./contexts.js";
import { agent, runAgent } from "./framework.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, RuntimeContext } from "./types.js";

// Deterministic fixtures only: an in-memory store and a stub model adapter; no live provider.
// The label tells the model whether a shared memory block can be edited, on the default recall profile and on a legacy one.

type Policy = NonNullable<AgentSpec["memory"]>;

const PERSONA = "Ana prefers short answers.";
const NOTES = "Bo keeps the weekly notes.";

async function blocksStore() {
  const memory = new InMemoryMemoryStore();
  const persona = await memory.createBlock({ label: "persona", content: PERSONA, scope: "global", agentIds: ["block-label"], readOnly: true } as never);
  const notes = await memory.createBlock({ label: "notes", content: NOTES, scope: "global", agentIds: ["block-label"], readOnly: false } as never);
  return { memory, persona, notes };
}

const spec = (memory: Policy): AgentSpec => ({ id: "block-label", name: "Block label", instructions: "Answer.", model: "capture", memory });
const policy = (ids: readonly string[], retrieval?: Policy["retrieval"]): Policy => ({
  enabled: true, scopes: ["user"], sharedBlockIds: [...ids], writeUserMessages: false, writeAssistantMessages: false,
  ...(retrieval === undefined ? {} : { retrieval })
});

function capture(): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    id: "capture", supports: ["text"], requests,
    async generate(request: ModelRequest): Promise<ModelResponse> { requests.push(request); return { content: "ok" }; }
  };
}

/** The text the model receives: every message of the first request, in order. */
async function modelText(memory: InMemoryMemoryStore, agentPolicy: Policy): Promise<string> {
  const provider = capture();
  await runAgent(agent(spec(agentPolicy)), "What do you know about Ana?", { providers: [provider], memory, run: { sessionId: "s-label" } });
  return provider.requests[0]!.messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
}

const lineFor = (text: string, content: string): string => text.split("\n").find((line) => line.includes(content)) ?? `<no line carries "${content}">`;

describe("a memory block line tells the model whether the block can be edited", () => {
  it("BLOCK_LABEL_DEFAULT_PROFILE_MODEL_REQUEST_SHOWS_READ_ONLY_AND_EDITABLE", async () => {
    const { memory, persona, notes } = await blocksStore();
    const text = await modelText(memory, policy([persona.id, notes.id])); // no own retrieval policy: RUNTIME_DEFAULT_RECALL applies
    const personaLine = lineFor(text, PERSONA), notesLine = lineFor(text, NOTES);
    expect(personaLine, "the read-only persona block line").toContain("read-only");
    expect(personaLine).not.toContain("editable");
    expect(notesLine, "the writable block line").toContain("editable");
    expect(notesLine).not.toContain("read-only");
  });

  it("BLOCK_LABEL_LEGACY_PROFILE_MODEL_REQUEST_SHOWS_READ_ONLY_AND_EDITABLE", async () => {
    const { memory, persona, notes } = await blocksStore();
    const text = await modelText(memory, policy([persona.id, notes.id], { mode: "hybrid" })); // an own retrieval key replaces the default profile
    expect(lineFor(text, PERSONA)).toContain("read-only");
    expect(lineFor(text, NOTES)).toContain("editable");
    expect(lineFor(text, NOTES)).not.toContain("read-only");
  });

  it("BLOCK_LABEL_SHARED_BLOCKS_CARRY_THE_LABEL_IN_THE_PACK_AND_ITS_RENDERING", async () => {
    const { memory, persona, notes } = await blocksStore();
    const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "s-label", agent: spec(policy([persona.id, notes.id])) };
    for (const retrieval of [undefined, { mode: "hybrid" } as const]) {
      const own = policy([persona.id, notes.id], retrieval);
      const pack = await assembleContextPack({ memory, agent: spec(own), input: { input: "What do you know about Ana?" }, context });
      const reasons = Object.fromEntries(pack.blocks.map((entry) => [entry.block.id, entry.reason]));
      expect(reasons[persona.id], "pack reason of the read-only block").toContain("read-only");
      expect(reasons[notes.id], "pack reason of the writable block").toContain("editable");
      const rendered = renderContextPack(pack);
      expect(lineFor(rendered, PERSONA), `rendered read-only block line (${retrieval === undefined ? "default" : "legacy"})`).toContain("read-only");
      expect(lineFor(rendered, NOTES), `rendered writable block line (${retrieval === undefined ? "default" : "legacy"})`).toContain("editable");
    }
  });

  it("BLOCK_LABEL_ADDS_ONE_WORD_PER_BLOCK_LINE_AND_NO_OTHER_METADATA", async () => {
    const { memory, persona, notes } = await blocksStore();
    const text = await modelText(memory, policy([persona.id, notes.id]));
    for (const [content, label, word] of [[PERSONA, "persona", "read-only"], [NOTES, "notes", "editable"]] as const) {
      const line = lineFor(text, content);
      const id = /\[block:([^\]]+)\]/.exec(line)?.[1] ?? "<no block citation>";
      // Dropping the one label word leaves exactly the prior line: citation, scope/label and content, and nothing else.
      const withoutWord = line.replace(new RegExp(` ?\\(?${word}\\)?`), "").replace(/ {2,}/g, " ");
      expect(withoutWord).toBe(`- [block:${id}] [global/${label}] ${content}`);
      // No id of the owner, namespace, tags, version, agent ids or token estimate enters the prompt through the label.
      expect(line).not.toMatch(/reason=|tags:|v\d+ |agentIds|tokens/);
    }
    expect(text).not.toContain("block-label ["); // the agent id is not added next to a block line
  });
});
