// The Command editor reached from the story: the decision card of an open wait on a bridge (LangGraph) entry offers
// the Command (goto and update) beside its answer, as the DECISION panel does; with either set the answer goes as ONE
// resume of the run with that Command, never as a resolve, and with neither as today's resolve. A wait on any other
// entry shows no editor. The Command has an argument of its own, so it cannot be passed as a tool call's edits (a type
// test). Real card hooks on the Node lifecycle host; the decision request and the resume are stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioGraphDocument, StudioInterrupt, StudioInterruptResolveRequest, StudioResumeRequest } from "@omega/studio-protocol/client";
import type { JsonRecord } from "../calls/tool-decision.js";
import { gedge, gnode, graphDoc } from "../graph/map-test-runs.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import type { LangGraphCommandInput } from "./command-input.js";
import { DecisionCard } from "./DecisionCard.js";
import type { DecideState } from "./useDecide.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: () => undefined }) }));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  resolveInterrupt: (_api: StudioClient, id: string, request: StudioInterruptResolveRequest) => {
    sent.push({ id, request });
    return new Promise(() => undefined);
  }
}));

let connection: {
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let sent: Array<{ id: string; request: StudioInterruptResolveRequest }>, resumed: Array<{ runId: string; request: StudioResumeRequest }>;
let host: ActionHost | undefined;

let resumeOutcome: () => Promise<unknown>, shownGraph: StudioGraphDocument | undefined;

beforeEach(() => {
  sent = []; resumed = []; resumeOutcome = () => new Promise(() => undefined);
  const api = { resume: (runId: string, request: StudioResumeRequest) => {
    resumed.push({ runId, request });
    return resumeOutcome();
  } } as unknown as StudioClient;
  connection = { api, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

const wait: StudioInterrupt = {
  id: "run-a:wait:cp", runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "a", label: null,
  key: "langgraph:cp", checkpointId: "cp", reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "ok?" }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null, resolution: null
};
const langGraph: StudioGraphDocument = {
  ...graphDoc([gnode("__start__", "input"), gnode("a", "node"), gnode("b", "node"), gnode("__end__", "output")],
    [gedge("__start__", "a"), gedge("a", "b"), gedge("b", "__end__")]),
  kind: "bridge"
};
const workflow = graphDoc([gnode("a", "agent"), gnode("b", "agent")], [gedge("a", "b")]);

function mount(graph: StudioGraphDocument | undefined): void {
  host = new ActionHost(() => createElement(DecisionCard, { interrupt: wait, asker: "Ask", view: undefined, title: (nodeId: string) => nodeId,
    onDecided: () => undefined, onSelectNode: () => undefined, canOpenRecord: false, graph, mayTakeFocus: () => false }));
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

describe("the Command editor on the story's decision card", () => {
  it("the story card of an open wait on a bridge entry shows the Command editor", () => {
    mount(langGraph);
    expect(html()).toContain('data-testid="command-editor"');
    expect(html()).toContain('data-testid="command-goto-add"');
  });

  it("a goto and an update send ONE resume request with command {resume, goto, update} and no resolve", () => {
    mount(langGraph);
    click(host!, "command-goto-add");
    edit("command-goto-node", "b");
    edit("command-update-object", '{ "note": "n" }');
    edit("answer-raw", '"yes"');
    submit();
    expect(sent).toEqual([]);
    expect(resumed).toEqual([{ runId: "run-a", request: { checkpointId: "cp", command: { resume: "yes", goto: ["b"], update: { note: "n" } } } }]);
  });

  it("with no goto or update, the card's answer is today's resolve", () => {
    mount(langGraph);
    edit("answer-raw", '"yes"');
    submit();
    expect(resumed).toEqual([]);
    expect(sent).toEqual([{ id: wait.id, request: { decision: "answer", answer: "yes" } }]);
  });

  it("a wait on a non-bridge entry shows no Command editor", () => {
    mount(workflow);
    expect(html()).toContain('data-testid="wait-form"');
    expect(html()).not.toContain('data-testid="command-editor"');
    host!.unmount();
    mount(undefined);
    expect(html()).not.toContain('data-testid="command-editor"');
  });

  it("passing the Command as tool edits does not compile", () => {
    const command: LangGraphCommandInput = { goto: ["a"] };
    const asEdits = (_edits?: JsonRecord) => undefined;
    // @ts-expect-error a LangGraph Command is never a tool call's edits
    asEdits(command);
    const decide: DecideState["decide"] = () => undefined;
    // @ts-expect-error a LangGraph Command is never a tool call's edits
    decide("answer", "", "yes", command);
    expect(command).toEqual({ goto: ["a"] });
  });

  it("after a Command resume is taken, the card offers no second Send answer and never reads as decided elsewhere", async () => {
    resumeOutcome = () => Promise.resolve({});
    mount(langGraph);
    edit("command-update-object", '{ "note": "n" }');
    edit("answer-raw", '"yes"');
    submit();
    await host!.settle();
    expect(html()).not.toContain('data-testid="decision-answer"');
    expect(html()).toContain('data-testid="decision-sent"');
  });

  it("a refused Command resume says why on the card, and the answer can be sent again", async () => {
    resumeOutcome = () => Promise.reject(new Error("Resume requires the current waiting checkpoint"));
    mount(langGraph);
    edit("command-update-object", '{ "note": "n" }');
    edit("answer-raw", '"yes"');
    submit();
    await host!.settle();
    expect(html()).toContain('data-testid="decision-error"');
    submit();
    expect(resumed).toHaveLength(2);
  });
});
