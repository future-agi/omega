// A walk a person can read: the trip planner is told up front which agents it can ask, asks the archive a slow question, is refused by
// payroll's settings, gets the travel desk's answer meanwhile, collects the archive's answer later, and stops at its limit of asks.
// The transcript shows each ask as a person sees it, with the link to the asked agent's own run and trace. Run it with
//   pnpm --filter @omega/core exec vitest run src/ask-agent-walk.test.ts
// and the transcript prints between the WALK markers. Deterministic: in-process models, tools and memory; the agents are invented.
// The scripted models wait 0.1 s per call to stand in for model latency, and the archive's search tool takes 1.7 s.
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import {
  ASK_AGENT_RESULT_TOOL_NAME,
  ASK_AGENT_TOOL_NAME,
  agent,
  createOmega,
  defineTool,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";
import { askResultLines, askTraceLines } from "./ask-agent-trace.js";
import { InMemoryTraceSink } from "./tracing.js";

const textOf = (content: Message["content"]): string => typeof content === "string" ? content : JSON.stringify(content);
const toolTurns = (request: ModelRequest): JsonObject[] =>
  request.messages.filter((message) => message.role === "tool").map((message) => JSON.parse(textOf(message.content)) as JsonObject);
const call = (id: string, name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The scripted reply of step 6. It stands in for a model's words, written from the answers and the nextStep fields the
 * model read; the walk asserts that each fact in it appears in a tool result the model read.
 */
const SCRIPTED_REPLY = [
  "Nothing is booked: I need the travel week and Rowan Vale's travel allowance.",
  "What I found:",
  "- Outbound: Rowan Vale's usual train is the 7:40 from Porto to Lisbon, aisle seat (from Travel Desk).",
  "- Hotel: Hotel Aurora, where Rowan Vale stayed on the last Lisbon trip: 3 nights, Tuesday 12 to Friday 15 May 2026 (from Archive Search).",
  "Still open:",
  "- Travel allowance: I'm not allowed to ask Payroll. Tell me the allowance, or ask Dana Okafor (Finance) to let me ask Payroll.",
  "- Return train: Travel Desk has no note of one, and I couldn't get May's return train from Archive Search this time. I'll look it up when you reply.",
  "Next: tell me the week and the allowance. Shall I keep last time's 3 nights, Tuesday to Friday? Then I'll book the 7:40 train, the return train and Hotel Aurora if the total fits the allowance; if it doesn't, I'll check with you before booking anything."
].join("\n");

/** r2's target block, as printed. Tokens: <id8> a short id, <trace> a trace id, <tmp> the trace file, <t> a measured time. */
const EXPECTED_BLOCK: readonly string[] = [
  "You -> Trip Planner: Book Rowan Vale's usual Lisbon trip. Ask Payroll for Rowan's travel allowance and keep the trip within it.",
  "  Trip Planner can ask Travel Desk and Archive Search for help with this request. Each answers from its own memory and tools.",
  "  Up to 2 asks per request; an ask that is refused or not sent doesn't count. Trip Planner waits up to 1.0 s for each answer; a slower answer stays open for Trip Planner to collect, and each agent has up to 10 min from the ask to answer.",
  "  Payroll doesn't take Trip Planner's asks: its settings don't list Trip Planner. Dana Okafor (Finance) manages Payroll's settings.",
  "Trip Planner asked Archive Search: \"Find Rowan Vale's past Lisbon trips.\"",
  "  Archive Search was still working when Trip Planner stopped waiting, 1.0 s after the ask. The ask stayed open for Trip Planner to collect.",
  "  If Trip Planner replies before collecting it, Archive Search keeps working, and Trip Planner can collect the answer in a later request of this session.",
  "  Detail: ask <id8>; asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.",
  "Trip Planner tried to ask Payroll: \"What is Rowan Vale's travel allowance?\"",
  "  Refused by Payroll's settings, as noted at the start, so Payroll didn't run or see the question.",
  "  To allow it, Dana Okafor (Finance) can add Trip Planner to Payroll's settings.",
  "  Detail: ask <id8>; ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner).",
  "Trip Planner asked Travel Desk: \"Which seat and trains does Rowan Vale take to and from Lisbon?\"",
  "  Travel Desk answered <t> s after the ask: \"An aisle seat on the 7:40 train from Porto to Lisbon. I have no note of a return train.\"",
  "  Detail: Travel Desk's run <id8>; ask <id8>; asks sent for this request: 2 of 2.",
  "Trip Planner collected Archive Search's answer to \"Find Rowan Vale's past Lisbon trips.\"",
  "  Archive Search answered <t> s after the ask (Trip Planner came back for it <t> s after the ask and waited <t> s): \"Rowan Vale's last Lisbon trip was Tuesday 12 to Friday 15 May 2026: 3 nights at Hotel Aurora.\"",
  "  Detail: Archive Search's run <id8>; ask <id8>.",
  "Trip Planner tried to ask Archive Search: \"Which train did Rowan Vale take back from Lisbon on 15 May 2026?\"",
  "  Not sent: Trip Planner had already sent both of its 2 asks for this request, so Archive Search didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.",
  "  Sam Ito (Platform) manages this app's ask settings and can raise the limit.",
  "  Detail: ask <id8>; ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun.",
  "Trip Planner -> You (scripted reply, not model output): Nothing is booked: I need the travel week and Rowan Vale's travel allowance.",
  "  What I found:",
  "  - Outbound: Rowan Vale's usual train is the 7:40 from Porto to Lisbon, aisle seat (from Travel Desk).",
  "  - Hotel: Hotel Aurora, where Rowan Vale stayed on the last Lisbon trip: 3 nights, Tuesday 12 to Friday 15 May 2026 (from Archive Search).",
  "  Still open:",
  "  - Travel allowance: I'm not allowed to ask Payroll. Tell me the allowance, or ask Dana Okafor (Finance) to let me ask Payroll.",
  "  - Return train: Travel Desk has no note of one, and I couldn't get May's return train from Archive Search this time. I'll look it up when you reply.",
  "  Next: tell me the week and the allowance. Shall I keep last time's 3 nights, Tuesday to Friday? Then I'll book the 7:40 train, the return train and Hotel Aurora if the total fits the allowance; if it doesn't, I'll check with you before booking anything.",
  "",
  "Trace of request <id8> (Trip Planner's run). Times are seconds after the request started.",
  "  Request: \"Book Rowan Vale's usual Lisbon trip. Ask Payroll for Rowan's travel allowance and keep the trip within it.\"",
  "  Could ask: Travel Desk, Archive Search; up to 2 asks per request; waits up to 1.0 s for each answer. Couldn't ask: Payroll (its settings).",
  "  4 tries: 2 answered, 1 refused by Payroll's settings, 1 not sent (limit); asks sent: 2 of 2.",
  "  Open Trip Planner's run: omega trace get <trace> --trace-file <tmp>",
  "  1. Answered later (see 1b). At <t> s Trip Planner asked Archive Search: \"Find Rowan Vale's past Lisbon trips.\"",
  "     At <t> s Trip Planner stopped waiting; Archive Search kept working and the ask stayed open.",
  "     Detail: ask <id8>; asks sent for this request: 1 of 2.",
  "  2. Refused by Payroll's settings. At <t> s Trip Planner tried to ask Payroll: \"What is Rowan Vale's travel allowance?\"",
  "     Payroll's settings don't list Trip Planner, so Payroll didn't run or see the question.",
  "     Fix: Dana Okafor (Finance) can add Trip Planner to Payroll's settings.",
  "     Detail: ask <id8>; ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner).",
  "  3. Answered. At <t> s Trip Planner asked Travel Desk: \"Which seat and trains does Rowan Vale take to and from Lisbon?\"",
  "     Travel Desk answered at <t> s, in Travel Desk's run <id8>.",
  "     Answer: \"An aisle seat on the 7:40 train from Porto to Lisbon. I have no note of a return train.\"",
  "     Open Travel Desk's run: omega trace get <trace> --trace-file <tmp>",
  "     Detail: ask <id8>; asks sent for this request: 2 of 2.",
  "  1b. Collected. At <t> s Trip Planner came back for the answer to ask 1; Archive Search answered at <t> s, in Archive Search's run <id8>. The collect waited <t> s.",
  "     Answer: \"Rowan Vale's last Lisbon trip was Tuesday 12 to Friday 15 May 2026: 3 nights at Hotel Aurora.\"",
  "     Open Archive Search's run: omega trace get <trace> --trace-file <tmp>",
  "     Detail: ask <id8>.",
  "  4. Not sent (this app's limit). At <t> s Trip Planner tried to ask Archive Search: \"Which train did Rowan Vale take back from Lisbon on 15 May 2026?\"",
  "     This app allows 2 asks per request and Trip Planner had already sent both, so Archive Search didn't see the question.",
  "     Fix: Sam Ito (Platform) can raise the limit in this app's ask settings.",
  "     Detail: ask <id8>; ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun.",
  "  Outcome: at <t> s Trip Planner replied (first line): \"Nothing is booked: I need the travel week and Rowan Vale's travel allowance.\"",
];
/** A line of the target block as a regular expression; the tokens match what a real run prints, the rest is exact. */
const linePattern = (line: string, traceFile: string): RegExp => new RegExp("^" + escapeRegExp(line)
  .replaceAll("<id8>", "[0-9a-f]{8}").replaceAll("<trace>", "trace_[0-9a-f-]{36}").replaceAll("<tmp>", escapeRegExp(traceFile)).replaceAll("<t>", "\\d+\\.\\d") + "$");

it("walk: asking agents, a refusal, a slow answer collected later and the limit, as a person reads them", async () => {
  const memory = new InMemoryMemoryStore();
  await memory.put({ scope: "agent", agentId: "travel-desk", orgId: "walk-org", workspaceId: "walk-workspace", kind: "semantic",
    content: "Rowan Vale takes an aisle seat on the 7:40 train from Porto to Lisbon. No return train is on file.", tags: [], importance: 0.9 });
  const trace = new InMemoryTraceSink();
  const searchArchive = defineTool({
    name: "search_archive", description: "Search the travel archive.", inputSchema: { type: "object", properties: {} },
    execute: async () => { await sleep(1_700); return "Lisbon: Tuesday 12 to Friday 15 May 2026, 3 nights, Hotel Aurora."; }
  });
  const model: ModelProvider = {
    id: "walk-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      await sleep(100); // stands in for model latency
      const turns = toolTurns(request);
      switch (request.agent.id) {
        case "trip-planner":
          if (turns.length === 0) return call("ask-archive", ASK_AGENT_TOOL_NAME, { agent: "archive-search", request: "Find Rowan Vale's past Lisbon trips." });
          if (turns.length === 1) return call("ask-payroll", ASK_AGENT_TOOL_NAME, { agent: "payroll", request: "What is Rowan Vale's travel allowance?" });
          if (turns.length === 2) return call("ask-desk", ASK_AGENT_TOOL_NAME, { agent: "travel-desk", request: "Which seat and trains does Rowan Vale take to and from Lisbon?" });
          if (turns.length === 3) return call("collect-archive", ASK_AGENT_RESULT_TOOL_NAME, { askId: String(turns[0]!.askId), timeoutMs: 5_000 });
          if (turns.length === 4) return call("ask-archive-again", ASK_AGENT_TOOL_NAME, { agent: "archive-search", request: "Which train did Rowan Vale take back from Lisbon on 15 May 2026?" });
          return { content: SCRIPTED_REPLY };
        case "travel-desk": {
          const notes = request.messages.map((message) => textOf(message.content)).join("\n");
          return { content: notes.includes("7:40 train from Porto") ? "An aisle seat on the 7:40 train from Porto to Lisbon. I have no note of a return train." : "I have no notes on Rowan Vale." };
        }
        case "archive-search":
          return turns.length === 0 ? call("search-1", "search_archive", {}) : { content: "Rowan Vale's last Lisbon trip was Tuesday 12 to Friday 15 May 2026: 3 nights at Hotel Aurora." };
        default:
          return { content: "ok" };
      }
    }
  };
  const recall = { enabled: true, scopes: ["agent" as const], topK: 3 };
  const app = createOmega({
    providers: [model], memory, trace, autoTracing: false, askAgents: { timeoutMs: 1_000, maxPerRun: 2, contact: "Sam Ito (Platform)" },
    agents: [
      agent({ id: "trip-planner", name: "Trip Planner", instructions: "Plan trips.", model: model.id, memory: recall }),
      agent({ id: "travel-desk", name: "Travel Desk", description: "Knows each traveller's seat and train preferences.", instructions: "Answer from your notes.", model: model.id, memory: recall }),
      agent({ id: "payroll", name: "Payroll", description: "Pay and allowances.", instructions: "Answer pay questions.", model: model.id, askPolicy: { from: ["finance-lead"], contact: "Dana Okafor (Finance)" } }),
      agent({ id: "archive-search", name: "Archive Search", description: "Searches past trips.", instructions: "Search the archive.", model: model.id, tools: [searchArchive] })
    ]
  });

  const request = "Book Rowan Vale's usual Lisbon trip. Ask Payroll for Rowan's travel allowance and keep the trip within it.";
  const output = await app.run("trip-planner", request, { sessionId: "walk-session", orgId: "walk-org", workspaceId: "walk-workspace" });

  // The trace file each "Open" line points at.
  const traceDir = join(tmpdir(), "omega-ask-walk");
  const traceFile = join(traceDir, "trace.json");
  await mkdir(traceDir, { recursive: true });
  await writeFile(traceFile, JSON.stringify(trace.events));

  // What a person sees: the offer, each ask and what came back, the reply, then the trace of the request.
  const offered = trace.events.filter((event) => event.kind === "agent.ask.offered");
  const lines = [`You -> Trip Planner: ${request}`];
  for (const line of String(offered[0]?.data.message ?? "").split("\n")) lines.push(`  ${line}`);
  for (const result of output.toolResults) {
    lines.push(...askResultLines(result.content as JsonObject, trace.events, { collected: result.name === ASK_AGENT_RESULT_TOOL_NAME }));
  }
  // The label marks the reply as a scripted stand-in for a model's words; the trace lines are printed as designed.
  const replyLines = textOf(output.content).split("\n");
  lines.push(`Trip Planner -> You (scripted reply, not model output): ${replyLines[0]}`, ...replyLines.slice(1).map((line) => `  ${line}`));
  lines.push("", ...askTraceLines(trace.events, { runId: output.id, request, reply: textOf(output.content), traceFile }));
  const printed = ["----- WALK: agents asking agents -----", ...lines, "----- END WALK -----"].join("\n");
  console.log(printed);

  // Every printed line is the target block's line.
  const between = printed.slice(printed.indexOf("----- WALK: agents asking agents -----\n") + "----- WALK: agents asking agents -----\n".length, printed.indexOf("\n----- END WALK -----")).split("\n");
  expect(between).toHaveLength(EXPECTED_BLOCK.length);
  EXPECTED_BLOCK.forEach((expected, index) => expect(between[index], `printed line ${index + 1}`).toMatch(linePattern(expected, traceFile)));
  expect(between[22]).toBe("Trip Planner -> You (scripted reply, not model output): Nothing is booked: I need the travel week and Rowan Vale's travel allowance.");

  const results = output.toolResults.map((result) => result.content as JsonObject);
  expect(results.map((value) => value.status)).toEqual(["timed_out", "refused", "done", "done", "not_sent"]);
  expect(results[4]).toMatchObject({ code: "ask_run_limit" });
  expect(String(results[4]!.message)).toBe("Not sent: Trip Planner had already sent both of its 2 asks for this request, so Archive Search didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.\nSam Ito (Platform) manages this app's ask settings and can raise the limit.\nDetail: ask_run_limit; asks sent for this request: 2 of 2; the setting is askAgents.maxPerRun.");
  expect(results[2]).toMatchObject({ agent: { id: "travel-desk" }, answer: "An aisle seat on the 7:40 train from Porto to Lisbon. I have no note of a return train." });
  expect(String(results[1]!.message)).toBe("Payroll's settings refused this ask: they don't list Trip Planner, so Payroll didn't run or see the question.\nDana Okafor (Finance) manages who can ask Payroll and can add Trip Planner.\nDetail: ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner).");
  expect(results[0]).toMatchObject({ status: "timed_out", code: "ask_timeout", agent: { id: "archive-search" } });
  expect(String(results[0]!.message)).toBe("Archive Search was still working when Trip Planner stopped waiting, 1.0 s after the ask. The ask stayed open for Trip Planner to collect.\nIf Trip Planner replies before collecting it, Archive Search keeps working, and Trip Planner can collect the answer in a later request of this session.\nDetail: asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.");
  expect(String(results[2]!.message)).toBe("Travel Desk answered from its own memory and tools.\nDetail: asks sent for this request: 2 of 2.");

  // The model reads each answer with its source and each ask that was not sent or is still open with its next step; the reply draws on those.
  const toolMessages = output.messages.filter((message) => message.role === "tool").map((message) => JSON.parse(textOf(message.content)) as JsonObject);
  expect(toolMessages[2]).toMatchObject({ status: "done", source: "Travel Desk, from its own memory and tools" });
  expect(toolMessages[3]).toMatchObject({ status: "done", source: "Archive Search, from its own memory and tools" });
  expect(toolMessages[2]).not.toHaveProperty("message");
  expect(toolMessages[3]).not.toHaveProperty("message");
  expect(toolMessages[0]).toMatchObject({ status: "timed_out" });
  expect(String(toolMessages[0]!.nextStep)).toContain("ask_agent_result");
  expect(toolMessages[1]).toMatchObject({ status: "refused", code: "ask_refused_by_target", nextStep: "Payroll's settings don't let Trip Planner ask it. Tell the person what is missing and why: they can give you the information, or ask Dana Okafor (Finance) to let Trip Planner ask Payroll." });
  expect(toolMessages[4]).toMatchObject({ status: "not_sent", code: "ask_run_limit", nextStep: "Trip Planner has sent its 2 asks for this request. Tell the person what is still open without mentioning asks or limits, and offer to look it up when they reply. A new request starts with 2 asks." });

  // The scripted reply: each fact in it is in a tool result the model read, and it does not speak of the app's quota.
  const reply = textOf(output.content);
  expect(reply).toBe(SCRIPTED_REPLY);
  const read = toolMessages.map((message) => JSON.stringify(message)).join("\n");
  for (const fact of ["7:40", "Porto", "aisle seat", "Hotel Aurora", "3 nights", "Tuesday 12 to Friday 15 May 2026", "Dana Okafor (Finance)", "no note of a return train"]) {
    // The design's reply says "Travel Desk has no note of one", so that one fact is checked in the tool result only.
    if (fact !== "no note of a return train") expect(reply, `reply has "${fact}"`).toContain(fact);
    expect(read, `a tool result the model read has "${fact}"`).toContain(fact);
  }
  for (const absent of ["limit", "per request", "of 2", "Booked"]) expect(reply).not.toContain(absent);
  for (const present of ["Nothing is booked", "travel week", "allowance"]) expect(reply).toContain(present);

  // The source and the next step are for the model; the result and the trace keep their shape, so nothing says who can act twice.
  expect(results[2]).not.toHaveProperty("source");
  expect(results[1]).not.toHaveProperty("nextStep");
  expect(results[4]).not.toHaveProperty("nextStep");
  const said = [...results.map((value) => String(value.message ?? "")), ...trace.events.map((event) => JSON.stringify(event.data))];
  expect(said.filter((text) => text.includes("Next step") || text.includes("nextStep"))).toEqual([]);

  // The offer is recorded once, before the first ask starts.
  expect(offered).toHaveLength(1);
  const firstStarted = trace.events.findIndex((event) => event.kind === "agent.ask.started");
  expect(trace.events.findIndex((event) => event.kind === "agent.ask.offered")).toBeLessThan(firstStarted);
  expect(offered[0]!.data).toMatchObject({
    peers: [{ id: "travel-desk", name: "Travel Desk" }, { id: "archive-search", name: "Archive Search" }],
    unavailable: [{ id: "payroll", name: "Payroll", contact: "Dana Okafor (Finance)" }],
    maxPerRun: 2, timeoutMs: 1_000, maxRunMs: 600_000, contact: "Sam Ito (Platform)"
  });

  // Asks that were not sent are in the trace too, with their reason.
  const notSent = trace.events.filter((event) => event.kind === "agent.ask.refused" || event.kind === "agent.ask.not_sent");
  expect(notSent.map((event) => [event.kind, event.data.status])).toEqual([["agent.ask.refused", "refused"], ["agent.ask.not_sent", "not_sent"]]);
  expect(notSent.map((event) => [event.data.toAgentId, event.data.code])).toEqual([["payroll", "ask_refused_by_target"], ["archive-search", "ask_run_limit"]]);
  expect(notSent.map((event) => event.data.reason)).toEqual([results[1]!.message, results[4]!.message]);
  // Collected after the travel desk's ask went out: the count says both asks were sent.
  expect(results[3]).toMatchObject({ asks: { sent: 2, limit: 2 } });
  expect(String(results[3]!.message)).toBe("Archive Search answered from its own memory and tools.\nDetail: asks sent for this request: 2 of 2.");
  expect(results[3]).toMatchObject({ askId: results[0]!.askId, answer: "Rowan Vale's last Lisbon trip was Tuesday 12 to Friday 15 May 2026: 3 nights at Hotel Aurora." });
  const received = trace.events.filter((event) => event.kind === "agent.ask.received");
  expect(received.map((event) => event.runId)).toEqual(expect.arrayContaining([results[2]!.runId, results[3]!.runId]));
  expect(received.every((event) => event.data.fromRunId === output.id)).toBe(true);
  const finished = trace.events.filter((event) => event.kind === "agent.ask.finished" && event.data.status === "done");
  expect(finished.find((event) => event.data.askId === results[2]!.askId)).toMatchObject({ runId: output.id, data: { toAgentId: "travel-desk", toRunId: results[2]!.runId } });
  // Each answered ask ran in a trace of its own, so each has an "Open" line that differs from the caller's.
  expect(finished).toHaveLength(2);
  for (const event of finished) {
    expect(String(event.data.toTraceId)).toMatch(/^trace_/);
    expect(event.data.toTraceId).not.toBe(output.traceId);
  }
  expect(textOf(output.content)).toContain("7:40 train");
}, 30_000);
