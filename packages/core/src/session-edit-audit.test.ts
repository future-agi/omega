import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import { InMemoryThreadStore } from "./thread-memory.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider, TraceEvent, TraceSink } from "./types.js";

// A completed session rewind or clear leaves a trace event with the session id, the session's identity and counts.
// No message text reaches the event.
const SECRET = "sk-synthetic-0000-audit-fixture";
const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() { return { content: "noted" }; } };

function app(trace: TraceSink) {
  return createOmega({ threadStore: new InMemoryThreadStore(), trace, providers: [provider],
    agents: [agent({ id: "bot", name: "Bot", model: provider.id, instructions: "Reply.", memory: false, tools: [] })] });
}

describe("session edit audit records", () => {
  it("rewind and clear each record one event with ids and counts and no message text", async () => {
    const trace = new InMemoryTraceSink();
    const session = app(trace).session({ id: "fir", userId: "u-1", orgId: "o-1", workspaceId: "w-1" });
    await session.run(`my key is ${SECRET}`);
    await session.run("second");
    await session.rewind(2);
    await session.clear();
    const events = trace.events.filter((event: TraceEvent) => event.kind === "session.rewound" || event.kind === "session.cleared");
    expect(events.map((event) => [event.kind, event.data])).toEqual([
      ["session.rewound", { sessionId: "fir", userId: "u-1", orgId: "o-1", workspaceId: "w-1", requestedMessages: 2, removedMessages: 2 }],
      ["session.cleared", { sessionId: "fir", userId: "u-1", orgId: "o-1", workspaceId: "w-1" }]
    ]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it("a refused edit records nothing, and a failing trace sink does not fail the edit", async () => {
    const trace = new InMemoryTraceSink();
    const session = app(trace).session({ id: "fir" });
    await expect(session.rewind(0.5)).rejects.toThrow(RangeError);
    expect(trace.events.some((event: TraceEvent) => event.kind.startsWith("session."))).toBe(false);
    const failing: TraceSink = { async record(event: TraceEvent) { if (event.kind.startsWith("session.")) throw new Error("sink down"); } };
    const other = app(failing).session({ id: "alder" });
    await other.run("hello");
    await other.clear();
  });
});
