// The Command editor on a LangGraph resume: the DECISION panel's answer form for a bridge (LangGraph) entry's
// interrupt() also builds the native Command's goto (node names) and update (an object). With either set, the answer
// goes as ONE resume of the run with that Command (the route that takes one); with neither, as today's resolve. Send
// targets and key-value pairs show only where the entry advertises them. Other entries show no Command editor. Real
// panel hooks on the Node lifecycle host; the interrupt list, the decision request and the resume are stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioGraphDocument, StudioInterrupt, StudioInterruptResolveRequest, StudioResumeRequest } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { StudioClientError } from "@omega/studio-protocol/client";
import { gedge, gnode, graphDoc } from "../graph/map-test-runs.js";
import type { RunModel } from "../run/run-model.js";
import { COMMAND_INPUT_FIELD, COMMAND_INPUT_SEND_PAIRS, SEND_INPUT, SEND_NODE } from "./command-input.js";
import { DecisionPanel } from "./DecisionPanel.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending, known: {}, record: () => undefined }) }));
vi.mock("../run/PanelFrame.js", () => ({ PanelFrame: ({ children }: { children: unknown }) => createElement("aside", {}, children as never) }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  listInterrupts: () => Promise.resolve({ interrupts: [], pending: 0, lastEventId: null }),
  resolveInterrupt: (_api: StudioClient, id: string, request: StudioInterruptResolveRequest) => {
    sent.push({ id, request });
    return new Promise(() => undefined);
  }
}));

let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let pending: StudioInterrupt[], sent: Array<{ id: string; request: StudioInterruptResolveRequest }>, host: ActionHost | undefined;
let resumed: Array<{ runId: string; request: StudioResumeRequest; options: unknown }>;

let resumeOutcome: () => Promise<unknown>, shownGraph: StudioGraphDocument | undefined;

beforeEach(() => {
  sent = []; resumed = []; resumeOutcome = () => new Promise(() => undefined);
  const api = { resume: (runId: string, request: StudioResumeRequest, options: unknown) => {
    resumed.push({ runId, request, options });
    return resumeOutcome();
  } } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

const wait: StudioInterrupt = {
  id: "run-a:wait:cp", runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "a", label: null,
  key: "cp", checkpointId: "cp", reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "ok?" }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};
const langGraph: StudioGraphDocument = {
  ...graphDoc([gnode("__start__", "input"), gnode("a", "node"), gnode("b", "node"), gnode("__end__", "output")],
    [gedge("__start__", "a"), gedge("a", "b"), gedge("b", "__end__")]),
  kind: "bridge"
};
const advertised = { ...langGraph, [COMMAND_INPUT_FIELD]: COMMAND_INPUT_SEND_PAIRS } as StudioGraphDocument;
const workflow = graphDoc([gnode("a", "agent"), gnode("b", "agent")], [gedge("a", "b")]);

function mount(graph: StudioGraphDocument | undefined, readOnly = false): ActionHost {
  pending = [wait]; shownGraph = graph;
  host = new ActionHost(() => createElement(DecisionPanel, { selection: { kind: "decision" }, entryId: "graph", graph: shownGraph, runId: "run-a",
    run: { runId: "run-a", status: "waiting", nodes: {}, checkpoints: [], view: undefined } as unknown as RunModel, stepIndex: undefined,
    tab: undefined, selectTab: () => undefined, readOnly, onRun: () => undefined, runNote: undefined, close: () => undefined }));
  return host;
}
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));
const edit = (id: string, value: string, index = 0) => {
  const control = controls(host!.tree, id)[index];
  if (control?.props.onChange === undefined) throw new Error(`Missing editable ${id}`);
  control.props.onChange({ target: { value, checked: false } }); host!.render();
};
const submit = () => {
  const form = controls(host!.tree, "wait-form")[0] as unknown as { props: { onSubmit: (event: { preventDefault(): void }) => void } };
  form.props.onSubmit({ preventDefault: () => undefined }); host!.render();
};

describe("the Command editor on a LangGraph resume", () => {
  it("a goto and an update send ONE resume request with command {resume, goto, update} and no resolve", () => {
    mount(langGraph);
    expect(html()).toContain('data-testid="command-editor"');
    click(host!, "command-goto-add");
    edit("command-goto-node", "b");
    edit("command-update-object", '{ "note": "n" }');
    edit("answer-raw", '"yes"');
    submit();
    expect(sent).toEqual([]);
    expect(resumed).toEqual([{ runId: "run-a", request: { checkpointId: "cp", command: { resume: "yes", goto: ["b"], update: { note: "n" } } },
      options: { background: true } }]);
  });

  it("with no goto or update, the answer is today's resolve", () => {
    mount(langGraph);
    edit("answer-raw", '"yes"');
    submit();
    expect(resumed).toEqual([]);
    expect(sent).toEqual([{ id: wait.id, request: { decision: "answer", answer: "yes" } }]);
  });

  it("Send and pairs rows are absent without the capability", () => {
    mount(langGraph);
    click(host!, "command-goto-add");
    const markup = html();
    expect(markup).toContain('data-testid="command-goto-node"');
    expect(markup).not.toContain('data-testid="command-goto-kind"');
    expect(markup).not.toContain("Send to a node with input");
    expect(markup).not.toContain('data-testid="command-update-mode"');
    expect(markup).not.toContain("Key-value pairs");
  });

  it("with the capability, a Send and key-value pairs go in the Command as built", () => {
    mount(advertised);
    click(host!, "command-goto-add");
    edit("command-goto-kind", "send");
    edit("command-goto-node", "b");
    edit("command-goto-arg", '{ "topic": "x" }');
    click(host!, "command-update-mode");
    click(host!, "command-update-add");
    click(host!, "command-update-add");
    edit("command-update-key", "messages", 0);
    edit("command-update-value", '"first"', 0);
    edit("command-update-key", "messages", 1);
    edit("command-update-value", '"second"', 1);
    edit("answer-raw", "1");
    submit();
    expect(sent).toEqual([]);
    expect(resumed.map((item) => item.request)).toEqual([{ checkpointId: "cp", command: {
      resume: 1, goto: [{ [SEND_NODE]: "b", [SEND_INPUT]: { topic: "x" } }], update: [["messages", "first"], ["messages", "second"]]
    } }]);
  });

  it("an invalid JSON arg shows one plain line and sends nothing", () => {
    mount(advertised);
    click(host!, "command-goto-add");
    edit("command-goto-kind", "send");
    edit("command-goto-node", "b");
    edit("command-goto-arg", "{ topic: x");
    edit("answer-raw", '"yes"');
    submit();
    expect(sent).toEqual([]);
    expect(resumed).toEqual([]);
    const markup = html();
    expect(markup.match(/data-testid="command-problem"/g)).toHaveLength(1);
    expect(markup).toMatch(/data-testid="command-problem"[^>]*>The input sent to b is not valid JSON\.<\/p>/);
    expect(markup).not.toContain("disabled");
  });

  it("a LangGraph entry whose graph is not described offers update but no goto", () => {
    mount({ ...graphDoc([gnode("agent", "agent")], []), kind: "bridge" });
    expect(html()).toContain('data-testid="command-update-object"');
    expect(html()).not.toContain('data-testid="command-goto-add"');
  });

  it("a Command problem from an earlier send is gone when the answer itself is refused", () => {
    mount(langGraph);
    edit("command-update-object", "[1]");
    edit("answer-raw", '"yes"');
    submit();
    expect(html()).toContain('data-testid="command-problem"');
    edit("answer-raw", "{ not json");
    submit();
    expect(sent).toEqual([]);
    expect(resumed).toEqual([]);
    expect(html()).not.toContain('data-testid="command-problem"');
    expect(html()).toContain("The answer is not valid JSON.");
  });

  it("non-LangGraph entries show no Command editor", () => {
    mount(workflow);
    expect(html()).toContain('data-testid="wait-form"');
    expect(html()).not.toContain('data-testid="command-editor"');
    host!.unmount();
    mount(undefined);
    expect(html()).not.toContain('data-testid="command-editor"');
  });

  it("offers no Command editor where the panel cannot act", () => {
    mount(langGraph, true);
    expect(html()).not.toContain('data-testid="command-editor"');
  });

  it("after a Command resume is taken, the wait offers no second Send answer", async () => {
    resumeOutcome = () => Promise.resolve({});
    mount(langGraph);
    edit("command-update-object", '{ "note": "n" }');
    edit("answer-raw", '"yes"');
    submit();
    await host!.settle();
    expect(resumed).toHaveLength(1);
    expect(html()).not.toContain('data-testid="decision-answer"');
    expect(html()).toContain('data-testid="decision-sent"');
  });

  it("a refused Command resume says why, and the answer can be sent again", async () => {
    resumeOutcome = () => Promise.reject(new Error("Resume requires the current waiting checkpoint"));
    mount(langGraph);
    edit("command-update-object", '{ "note": "n" }');
    edit("answer-raw", '"yes"');
    submit();
    await host!.settle();
    expect(html()).toContain('data-testid="decision-error"');
    expect(html()).toContain("Resume requires the current waiting checkpoint");
    submit();
    expect(resumed).toHaveLength(2);
  });

  it("a draft's Send and pairs rows are not sent once the entry stops advertising them", () => {
    mount(advertised);
    click(host!, "command-goto-add");
    edit("command-goto-kind", "send");
    edit("command-goto-node", "b");
    edit("command-goto-arg", '{ "topic": "x" }');
    click(host!, "command-update-mode");
    click(host!, "command-update-add");
    edit("command-update-key", "note");
    edit("command-update-value", '"n"');
    shownGraph = langGraph;
    host!.render();
    edit("answer-raw", '"yes"');
    submit();
    expect(resumed.map((item) => item.request)).toEqual([{ checkpointId: "cp", command: { resume: "yes", goto: ["b"] } }]);
  });

  it("Send and pair rows show only with commandInput: \"send-pairs-v1\"", () => {
    mount({ ...langGraph, commandInput: "send-pairs-v2" } as unknown as StudioGraphDocument);
    click(host!, "command-goto-add");
    expect(html()).not.toContain('data-testid="command-goto-kind"');
    expect(html()).not.toContain('data-testid="command-update-mode"');
    host!.unmount();
    mount({ ...langGraph, commandInput: "send-pairs-v1" } as StudioGraphDocument);
    click(host!, "command-goto-add");
    expect(html()).toContain('data-testid="command-goto-kind"');
    expect(html()).toContain('data-testid="command-update-mode"');
  });

  it("a Send to __end__ or __start__ is not offered", () => {
    mount(advertised);
    click(host!, "command-goto-add");
    edit("command-goto-kind", "send");
    const options = renderToStaticMarkup(createElement("div", {}, controls(host!.tree, "command-goto-node")[0]!));
    expect(options).toContain('value="a"');
    expect(options).toContain('value="b"');
    expect(options).not.toContain("__end__");
    expect(options).not.toContain("__start__");
  });

  it("a server invalid_resume_command shows its words, and nothing else is sent", async () => {
    const words = "update repeats steps, which is not a reducer channel; nothing was written";
    resumeOutcome = () => Promise.reject(new StudioClientError(409, "invalid_resume_command", words));
    mount(advertised);
    click(host!, "command-update-mode");
    click(host!, "command-update-add");
    click(host!, "command-update-add");
    edit("command-update-key", "steps", 0);
    edit("command-update-value", '["a"]', 0);
    edit("command-update-key", "steps", 1);
    edit("command-update-value", '["b"]', 1);
    edit("answer-raw", '"yes"');
    submit();
    await host!.settle();
    expect(resumed.map((item) => item.request)).toEqual([{ checkpointId: "cp", command: { resume: "yes", update: [["steps", ["a"]], ["steps", ["b"]]] } }]);
    expect(sent).toEqual([]);
    expect(html()).toContain(words);
  });
});
