// The trace of one conversation: the refund that waits for a manager. Every agent run records its
// events into the org's trace sink; here an in-memory sink, in production an OTLP exporter.
import { InMemoryTraceSink, type TraceEvent } from "@omega/core";
import { join } from "node:path";
import { loadHandbook } from "./memory.ts";
import { createDesk, createSupportOrg } from "./org.ts";
import { openRefundDesk } from "./refunds.ts";
import type { ScenarioOptions } from "./scenario.ts";

const LEFT_OUT = /^(model\.stream\.|run\.checkpointed$|agent\.contract\.evaluated$)/;

const PLURAL: Readonly<Record<string, string>> = { memory: "memories" };
const count = (n: unknown, noun: string) =>
  `${String(n)} ${n === 1 ? noun : (PLURAL[noun] ?? `${noun}s`)}`;

/** One line per event: the agent, the kind, and what the event says. */
function describe(event: TraceEvent, agentOf: Map<string, string>): string {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const agentId = agentOf.get(event.runId) ?? "";
  const detail: Record<string, () => string> = {
    "run.started": () => `session ${String(data.sessionId)}`,
    "memory.recalled": () =>
      `${count(data.count, "record")} from ${(data.scopes as string[]).join(" and ")}`,
    "model.requested": () => `turn ${String(data.turn)}, ${count(data.toolCount, "tool")} offered`,
    "model.responded": () => (data.hasToolCalls ? "tool calls" : "an answer"),
    "tool.started": () => String(data.name),
    "tool.finished": () => `${String(data.name)} ${data.ok ? "ok" : "refused"}`,
    "tool.approval.requested": () => `${String(data.toolName)}, risk ${String(data.risk)}`,
    "tool.approval.resolved": () =>
      data.approved ? "approved" : `refused: ${String(data.reason).split(" It is queued")[0]}`,
    "memory.written": () => `${String(data.scope)} scope, owner ${String(data.ownerId)}`,
    "run.finished": () =>
      `${count(data.toolResults, "tool result")}, ${count(data.memoriesWritten, "memory")} written`
  };
  return `${agentId.padEnd(8)} ${event.kind.padEnd(24)} ${detail[event.kind]?.() ?? ""}`.trimEnd();
}

export async function main(options: ScenarioOptions) {
  const memory = await options.openMemory();
  await loadHandbook(memory);
  const trace = new InMemoryTraceSink(); // (1)
  const refunds = openRefundDesk(join(options.dir, "refund-requests.json"));
  const org = createSupportOrg({ provider: options.provider, memory, refunds, trace });
  const desk = createDesk(org, join(options.dir, "conversations.json"));
  await desk.reply("chat-2", "ada", "Please refund order A-1043. I changed my mind.");

  const agentOf = new Map<string, string>();
  for (const event of trace.events) {
    if (event.kind === "run.started") agentOf.set(event.runId, String(event.data?.agentId));
  }
  const shown = trace.events.filter((event) => !LEFT_OUT.test(event.kind));
  const lines = shown.map((event) => describe(event, agentOf));
  for (const line of lines) console.log(line);
  return { events: trace.events, lines };
}
