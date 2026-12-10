// The LangGraph wire's `messages` stream for a model that calls tools. The expected frames are LangGraph's own: a scripted set
// of model pieces (AIMessageChunk with tool_call_chunks, a whole AIMessage with tool_calls, a ToolMessage, a subgraph's pieces)
// goes through langchain-core and langgraph-api's `messages` stream rules, serialised the way langgraph-api serialises
// (`model_dump`); langgraph-wire-messages.fixture.json holds that output together with the Studio piece the bridge child sends
// for each message. The fixture is regenerated with langgraph-wire-messages-oracle.py. With LANGGRAPH_STATELESS_VENV set (a
// venv with langgraph and langchain-core) the same script runs live and must equal the fixture. Fixture frames only: no model,
// provider or network.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createLangGraphFrameTranslator } from "./mounts/langgraph/translate.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
interface Scenario {
  readonly name: string;
  readonly ns: readonly string[];
  readonly input: readonly Record<string, unknown>[];
  readonly pieces: readonly Record<string, unknown>[];
  readonly expected: readonly [string, unknown][];
  readonly tuple: readonly unknown[];
}
const FIXTURE = (JSON.parse(readFileSync(path.join(HERE, "langgraph-wire-messages.fixture.json"), "utf8")) as { scenarios: Scenario[] }).scenarios;

/** SSE text to [event, data] frames. */
function framesOf(text: string): [string, unknown][] {
  return text.split("\n\n").filter((block) => block.trim() !== "").map((block) => {
    const lines = block.split("\n");
    const event = lines.find((line) => line.startsWith("event: "))!.slice("event: ".length);
    const data = lines.find((line) => line.startsWith("data: "))!.slice("data: ".length);
    return [event, JSON.parse(data)];
  });
}
/** The frames the mount sends for one scenario's pieces under `stream_mode: messages`. */
function served(scenario: Scenario): [string, unknown][] {
  const translate = createLangGraphFrameTranslator();
  return scenario.pieces.flatMap((piece, index) =>
    framesOf(translate("messages", JSON.stringify({ mode: "messages", ns: scenario.ns, data: piece }), String(index + 1))));
}
/** The oracle's names carry a subgraph's namespace the way the wire does: `<event>|<ns>`. */
const named = (scenario: Scenario): [string, unknown][] =>
  scenario.expected.map(([event, data]) => [scenario.ns.length === 0 ? event : `${event}|${scenario.ns.join("|")}`, data]);

describe("messages frames carry what LangGraph sends for tool calls", () => {
  for (const scenario of FIXTURE) {
    it(`stream_mode messages: ${scenario.name} equals LangGraph's frames`, () => {
      expect(served(scenario)).toEqual(named(scenario));
    });
  }

  it("a streamed tool call reaches the client as tool_call_chunks and the tool_calls parsed from them so far", () => {
    const frames = served(FIXTURE[0]!).filter(([event]) => event === "messages/partial");
    const last = (frames.at(-1)![1] as Record<string, unknown>[])[0]!;
    expect(last.type).toBe("AIMessageChunk");
    expect(last.tool_call_chunks).toEqual([{ name: "lookup", args: "{\"q\": \"Ab\"}", id: "c1", index: 0, type: "tool_call_chunk" }]);
    expect(last.tool_calls).toEqual([{ name: "lookup", args: { q: "Ab" }, id: "c1", type: "tool_call" }]);
    expect(last.usage_metadata).toEqual({ input_tokens: 3, output_tokens: 4, total_tokens: 7 });
  });

  it("an argument that is not complete JSON yet is parsed as far as it goes", () => {
    const [first] = served(FIXTURE[1]!).filter(([event]) => event === "messages/partial");
    expect((first![1] as Record<string, unknown>[])[0]!.tool_calls).toEqual([
      { name: "a", args: { x: 1 }, id: "c1", type: "tool_call" }, { name: "b", args: {}, id: "c2", type: "tool_call" }
    ]);
  });

  it("arguments that are not a JSON object are invalid tool calls, as LangGraph reports them", () => {
    const [first] = served(FIXTURE[2]!).filter(([event]) => event === "messages/partial");
    const message = (first![1] as Record<string, unknown>[])[0]!;
    expect(message.tool_calls).toEqual([]);
    expect(message.invalid_tool_calls).toEqual([
      { name: "a", args: "[1, 2", id: "c1", error: null, type: "invalid_tool_call" }, { name: "b", args: "nope", id: "c2", error: null, type: "invalid_tool_call" }
    ]);
  });

  it("only allowlisted fields are carried: an unknown field on the bridge's message never reaches the client", () => {
    const translate = createLangGraphFrameTranslator();
    const piece = { text: "x", message: { type: "AIMessageChunk", id: "m9", additional_kwargs: {}, tool_call_chunks: [], secret_field: "LEAK-9", lc_kwargs: { k: 1 } }, metadata: { langgraph_node: "n" }, nodeId: "n" };
    const text = translate("messages", JSON.stringify({ mode: "messages", ns: [], data: piece }), "1");
    expect(text).toContain("event: messages/partial");
    expect(text).not.toContain("LEAK-9");
    expect(text).not.toContain("lc_kwargs");
  });

  it("the error frame and the end frame stay fixed texts", () => {
    const translate = createLangGraphFrameTranslator();
    const text = translate("studio.error", JSON.stringify({ error: "tool_call secret args" }), undefined);
    expect(text).toContain("\"message\":\"The run stream failed.\"");
    expect(text).not.toContain("secret");
  });
});

describe("messages-tuple frames carry the native pair", () => {
  for (const scenario of FIXTURE) {
    it(`stream_mode messages-tuple: ${scenario.name} equals LangGraph's pairs, in a subgraph too`, () => {
      const translate = createLangGraphFrameTranslator();
      const out = scenario.tuple.flatMap((pair, index) =>
        framesOf(translate("messages-tuple", JSON.stringify({ mode: "messages-tuple", ns: scenario.ns, data: pair }), String(index + 1))));
      expect(out).toEqual(scenario.tuple.map((pair) => [scenario.ns.length === 0 ? "messages" : `messages|${scenario.ns.join("|")}`, pair]));
    });
  }
});

const venv = process.env.LANGGRAPH_STATELESS_VENV;
describe("the recorded LangGraph frames are LangGraph's today", () => {
  it("langgraph-wire-messages-oracle.py reproduces the fixture", () => {
    expect(process.env.OMEGA_CLOUD_PROCESS_TESTS, "NOT_RUN: OMEGA_CLOUD_PROCESS_TESTS=1 and LANGGRAPH_STATELESS_VENV (a venv with langgraph) are required; absence is NOT_RUN, never a skip").toBe("1");
    expect(Boolean(venv), "NOT_RUN: LANGGRAPH_STATELESS_VENV").toBe(true);
    const run = spawnSync(path.join(venv!, "bin", "python"), [path.join(HERE, "langgraph-wire-messages-oracle.py")], {
      input: JSON.stringify(FIXTURE.map((scenario) => ({ ns: scenario.ns, pieces: scenario.input }))), encoding: "utf8"
    });
    expect(run.status, run.stderr).toBe(0);
    const live = (JSON.parse(run.stdout) as { scenarios: Scenario[] }).scenarios;
    expect(live.map((scenario) => ({ pieces: scenario.pieces, expected: scenario.expected, tuple: scenario.tuple })))
      .toEqual(FIXTURE.map((scenario) => ({ pieces: scenario.pieces, expected: scenario.expected, tuple: scenario.tuple })));
  });
});
