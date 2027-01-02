// Print the newest run in a trace file, one line per event. The model stream events (one per chunk
// the vendor sent) are left out, so what remains is the shape of the run. A model call whose provider
// turned defaults on gets a line naming them, then one line per default with what it costs and its own
// switch, as `omega contract` spells them. A streamed turn that paused for a remote MCP approval gets a line
// naming the calls approved and that the round was sent non-streamed. A call that returned a reasoning summary
// gets a line under its answer with the summary's length (a trace file keeps lengths, not text). The file is
// the path given, else OMEGA_TRACE_FILE, else .omega/hello-trace.json.
import { FileTraceSink, type TraceEvent } from "@future-agi/omega-core";

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function tools(data: Record<string, unknown>): string {
  if (typeof data.toolCount !== "number") return "tools not recorded";
  const total = data.toolCount;
  const server = typeof data.serverToolCount === "number" ? Math.min(data.serverToolCount, total) : 0;
  return server > 0 ? `${count(total - server, "tool")} + ${count(server, "server tool")}` : count(total, "tool");
}

function defaults(data: Record<string, unknown>): string | undefined {
  const applied = data.appliedDefaults as Record<string, unknown> | undefined;
  if (applied === undefined) return undefined;
  const list = (key: string) => (Array.isArray(applied[key]) ? (applied[key] as string[]) : []);
  const on = [
    ...(list("contextManagement").length > 0 ? ["context management"] : []),
    ...(applied.cacheTtl === "1h" ? ["cache 1 h"] : applied.cacheTtl === "5m" ? ["cache 5 min"] : []),
    ...(list("serverTools").length > 0 ? [`server tools ${list("serverTools").join(" + ")}`] : typeof applied.serverToolsLeftOut === "string" ? ["server tools left out"] : []),
    ...(typeof applied.reasoningSummary === "string" ? [`reasoning summary ${applied.reasoningSummary}`] : []),
    ...(typeof applied.serviceTier === "string" ? [`${applied.serviceTier} tier`] : [])
  ];
  // The effort is a setting, not a default: shown apart, with where it came from (run, agent or provider)
  // and each lower setting it replaced. A trace without a source says it was requested.
  const replaced = (Array.isArray(applied.effortOverrides) ? applied.effortOverrides as { source: string; effort: string }[] : [])
    .map((entry) => `${entry.source} ${entry.effort}`);
  const origin = typeof applied.effortSource === "string"
    ? `${applied.effortSource}${replaced.length > 0 ? `; overrides ${replaced.join(", ")}` : ""}` : "requested";
  const effort = typeof applied.effort === "string" ? `; effort ${applied.effort} (${origin})` : "";
  const off = list("optedOut");
  if (on.length === 0 && off.length === 0) return undefined;
  return [
    `Provider defaults: ${on.length > 0 ? on.join(", ") : "none"}`,
    ...(off.length > 0 ? [`; turned off: ${off.join(", ")}`] : []),
    effort
  ].join("");
}

// One line per default, as `omega contract` prints it: "- <Default>: <value>. <Cost>. Turn off: <switch>". The cost is
// the text the request recorded from the docs' billed-defaults table, the switch the one recorded for how the
// provider was built.
const LABELS: Readonly<Record<string, string>> = {
  serverTools: "Server tools", promptCacheTtl: "Prompt-cache TTL", contextManagement: "Context management",
  reasoningSummary: "Reasoning summary", serviceTier: "Service tier"
};
const ORDER = ["serverTools", "promptCacheTtl", "contextManagement", "reasoningSummary", "serviceTier"];
function perDefault(data: Record<string, unknown>): string[] {
  const applied = data.appliedDefaults as Record<string, unknown> | undefined;
  if (applied === undefined) return [];
  const list = (key: string) => (Array.isArray(applied[key]) ? (applied[key] as string[]) : []);
  const costs = (applied.costs ?? {}) as Record<string, string>;
  const optOut = (applied.optOut ?? {}) as Record<string, string>;
  const values: Record<string, string> = {
    ...(list("serverTools").length > 0 ? { serverTools: list("serverTools").join(", ") } : {}),
    ...(applied.cacheTtl === "1h" ? { promptCacheTtl: "1h" } : {}),
    ...(list("contextManagement").length > 0 ? { contextManagement: list("contextManagement").join(", ") } : {}),
    ...(typeof applied.reasoningSummary === "string" ? { reasoningSummary: applied.reasoningSummary } : {}),
    ...(typeof applied.serviceTier === "string" ? { serviceTier: applied.serviceTier } : {})
  };
  // The defaults the provider turned on itself: the ones the request records a switch for, as `omega contract` lists them.
  const lines = ORDER.filter((name) => values[name] !== undefined && typeof optOut[name] === "string").map((name) => {
    const cost = typeof costs[name] === "string" ? ` ${costs[name]}.` : "";
    const turnOff = typeof optOut[name] === "string" ? ` Turn off: ${optOut[name]}` : "";
    return `- ${LABELS[name]}: ${values[name]}.${cost}${turnOff}`;
  });
  // Why a default is not on this request.
  if (list("serverTools").length === 0 && typeof applied.serverToolsLeftOut === "string") {
    lines.push(`- Server tools: none on this request: ${applied.serverToolsLeftOut}, so the provider leaves out its web search and web fetch.`);
  }
  if (typeof applied.agentOptOutIgnored === "string") {
    lines.push(`Note: the agent's ${applied.agentOptOutIgnored} does not apply to a provider the app registered; turn each default off on the provider, as its line says.`);
  }
  return lines;
}

/** The remote MCP calls a model turn made and how many of them the run's approver denied: counts only. */
function remote(data: Record<string, unknown>): string {
  const calls = typeof data.mcpCalls === "number" ? data.mcpCalls : 0;
  const denied = typeof data.mcpDenials === "number" ? data.mcpDenials : 0;
  if (calls === 0 && denied === 0) return "";
  return [...(calls > 0 ? [count(calls, "remote MCP call")] : []), ...(denied > 0 ? [`${denied} denied`] : [])].join(", ");
}

/** The turns whose stream carried an approval round: the provider marks the events that follow the approval. */
function approvalRoundTurns(events: readonly TraceEvent[]): Set<number> {
  const turns = new Set<number>();
  for (const event of events) {
    const data = event.data as Record<string, unknown>;
    const metadata = data.metadata as Record<string, unknown> | undefined;
    if (event.kind.startsWith("model.stream.") && metadata?.mcpApprovalRound === true && typeof data.turn === "number") turns.add(data.turn);
  }
  return turns;
}

/** One line for a streamed approval round: how many remote MCP calls ran after approval, and how many were denied. */
function approvalRound(data: Record<string, unknown>): string {
  const approved = typeof data.mcpCalls === "number" ? data.mcpCalls : 0;
  const denied = typeof data.mcpDenials === "number" ? data.mcpDenials : 0;
  const parts = [...(approved > 0 || denied === 0 ? [`${count(approved, "call")} approved`] : []), ...(denied > 0 ? [`${denied} denied`] : [])];
  return `approval round: ${parts.join(", ")}, sent non-streamed`;
}

function detail(event: TraceEvent): string {
  const data = event.data as Record<string, unknown>;
  switch (event.kind) {
    case "run.started":
      return `agent ${String(data.agentId)}`;
    case "model.requested":
      return `turn ${String(data.turn)}, ${tools(data)}`;
    case "model.responded":
      return [data.hasToolCalls === true ? "asks for a tool" : "answers", remote(data)].filter((part) => part !== "").join("; ");
    case "tool.started":
      return String(data.name);
    case "tool.finished":
      return `${String(data.name)} ok=${String(data.ok)}`;
    case "tool.approval.requested": {
      // The argument keys, not their values, and why the approval is asked.
      const keys = Array.isArray(data.argumentKeys) ? data.argumentKeys.join(",") : "";
      return `${String(data.toolName)} keys=${keys}: ${String(data.reason)}`;
    }
    case "tool.approval.resolved": {
      const reason = typeof data.reason === "string" && data.reason !== "" ? `: ${data.reason}` : "";
      return `${String(data.toolName)} ${data.approved === true ? "approved" : "denied"}${reason}`;
    }
    case "run.finished":
      return `${String(data.toolResults)} tool result(s)`;
    default:
      return "";
  }
}

// The characters of OpenAI's reasoning summary each call's stream sent, attached to that call's model.responded event.
// The trace records each piece's `content` as `{ type: "text", length }`, so the length is what can be shown. Events are
// read in order and a new model.requested starts a new call, so a re-requested turn is not summed across attempts.
function summaryLengths(events: readonly TraceEvent[]): Map<TraceEvent, number> {
  const pending = new Map<string, number>();
  const lengths = new Map<TraceEvent, number>();
  for (const event of events) {
    const data = event.data as Record<string, unknown>;
    const key = `${event.runId}:${String(data.turn)}`;
    if (event.kind === "model.requested") pending.delete(key);
    else if (event.kind === "model.stream.reasoning") {
      const source = (data.metadata as Record<string, unknown> | undefined)?.source;
      const length = (data.content as Record<string, unknown> | undefined)?.length;
      if (source === "openai.responses.reasoning_summary" && typeof length === "number") pending.set(key, (pending.get(key) ?? 0) + length);
    } else if (event.kind === "model.responded") {
      const total = pending.get(key);
      if (total !== undefined && total > 0) lengths.set(event, total);
      pending.delete(key);
    }
  }
  return lengths;
}

export async function main(path = process.env.OMEGA_TRACE_FILE || ".omega/hello-trace.json") {
  const events = await new FileTraceSink(path).list();
  const newest = events.at(-1)?.traceId;
  if (newest === undefined) {
    console.log(`No run found in ${path}. Set OMEGA_TRACE_FILE=${path} and run an agent first.`);
    return [];
  }
  const all = events.filter((event) => event.traceId === newest);
  const summaries = summaryLengths(all);
  const rounds = approvalRoundTurns(all);
  const run = all.filter((event) => !event.kind.startsWith("model.stream."));
  for (const event of run) {
    const data = event.data as Record<string, unknown>;
    console.log(`${event.kind.padEnd(25)} ${detail(event)}`.trimEnd());
    const line = event.kind === "model.requested" ? defaults(data) : undefined;
    if (line !== undefined) console.log(`${"".padEnd(25)} ${line}`);
    if (event.kind === "model.requested") for (const each of perDefault(data)) console.log(`${"".padEnd(25)} ${each}`);
    if (event.kind === "model.responded" && typeof data.turn === "number" && rounds.has(data.turn)) console.log(`${"".padEnd(25)} ${approvalRound(data)}`);
    const summary = summaries.get(event);
    if (summary !== undefined) {
      console.log(`${"".padEnd(25)} Reasoning summary: ${summary} characters (the trace keeps its length; Studio's model call shows the text)`);
    }
  }
  return run;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
