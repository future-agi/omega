import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { rememberVerifiedUserFact } from "./memory-operator.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";

const SCOPE = { projectId: "fixture-project", sessionId: "fixture-session", agentId: "fixture-chat" };
const FACT = "My contact email is person@example.org";
const STORED = "My contact email is [REDACTED:pii.email]";

function surface(json: boolean) {
  const memory = new InMemoryMemoryStore();
  const output: string[] = [];
  const registry = new ChatSlashRegistry<void>().register(createMemoryTransparencySlashCommand<void>({
    ...SCOPE, memory, json,
    io: { env: {}, color: false, stdout: { write: (text: string) => { output.push(text); return true; } } }
  }));
  return { memory, registry, text: () => output.join("") };
}

describe("MEMORY-001 truthful /remember receipts", () => {
  it("returns the stored fact and masking metadata, not the unmasked request", async () => {
    const memory = new InMemoryMemoryStore();
    const result = await rememberVerifiedUserFact(memory, FACT, SCOPE, "fixture");
    expect(result).toMatchObject({
      ok: true, content: STORED, checkedAgainst: "in-memory",
      masked: { fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("redactPii: false") }
    });
    expect((await memory.list())[0]?.content).toBe(STORED);
  });

  it("prints the retained content, masked kinds and opt-in guidance in line mode", async () => {
    const chat = surface(false);
    expect(await chat.registry.dispatch(`/remember ${FACT}`, undefined)).toBe(true);
    expect(chat.text()).toContain(`remembered: “${STORED}”`);
    expect(chat.text()).not.toContain("person@example.org");
    expect(chat.text()).toContain("memory: masked pii.email");
    expect(chat.text()).toContain("redactPii: false");
    expect((await chat.memory.list())[0]?.content).toBe(STORED);
  });

  it("reports stored content and structured masking information in the JSON receipt", async () => {
    const chat = surface(true);
    await chat.registry.dispatch(`/remember ${FACT}`, undefined);
    const receipt: unknown = JSON.parse(chat.text());
    expect(receipt).toMatchObject({
      command: "remember", ok: true, content: STORED,
      masked: { fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("redactPii: false") }
    });
  });

  it("does not invent masking for an unchanged benign fact", async () => {
    const memory = new InMemoryMemoryStore();
    const result = await rememberVerifiedUserFact(memory, "I prefer ISO dates", SCOPE, "fixture");
    expect(result).toMatchObject({ ok: true, content: "I prefer ISO dates" });
    expect(result).not.toHaveProperty("masked");
  });

  it("does not invent masking when the configured store explicitly retains personal data", async () => {
    const memory = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
    const result = await rememberVerifiedUserFact(memory, FACT, SCOPE, "fixture");
    expect(result).toMatchObject({ ok: true, content: FACT });
    expect(result).not.toHaveProperty("masked");
  });
});
