// The app every context-manager example runs: a reader agent that reads a report one page per tool
// call. `contextEvents` turns the run's context.* trace events into one line each.
import {
  agent,
  createOmega,
  createProviderFromModel,
  InMemoryTraceSink,
  tool,
  type RuntimeContextManager,
  type ToolDefinition
} from "@omega/core";

export const readPage = tool({
  name: "read_page",
  description: "Read one page of the report.",
  inputSchema: { page: "number" },
  execute: ({ page }: { page: number }) => {
    if (page < 1 || page > 4) throw new Error(`The report has no page ${page}.`);
    return { page, text: `Page ${page}: ${"revenue, costs and notes ".repeat(8)}` };
  }
});

export function readerApp(
  contextManager: RuntimeContextManager,
  extraTools: ToolDefinition[] = []
) {
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    trace,
    contextManager,
    agents: [
      agent({
        name: "Reader",
        instructions: "Read the report page by page, then summarise it.",
        model: "openai:gpt-4o-mini",
        tools: [readPage, ...extraTools]
      })
    ]
  });
  return { app, trace };
}

/** One line per context-manager decision of the run, in order. */
export function contextEvents(trace: InMemoryTraceSink): string[] {
  const lines: string[] = [];
  for (const { kind, data } of trace.events) {
    const turn = `turn ${data.turn}`;
    if (kind === "context.reviewed") {
      const fok = data.fokSource === "proxy" ? "" : ` (confidence from ${data.fokSource})`;
      lines.push(`${turn}: ${data.action}${fok}`);
    }
    if (kind === "context.compacted") {
      lines.push(`${turn}: compacted ${data.messagesBefore} messages into ${data.messagesAfter}`);
    }
    if (kind === "context.fresh_start") lines.push(`${turn}: fresh start ${data.attempt}`);
    if (kind === "context.escalated") lines.push(`${turn}: escalated`);
    if (kind === "context.consolidated") {
      lines.push(`${turn}: consolidated ${data.episodes} episodes`);
    }
  }
  return lines;
}
