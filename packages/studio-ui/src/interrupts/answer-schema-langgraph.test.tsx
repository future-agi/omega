// A LangGraph wait's answer form (key `langgraph:...`) is guidance: problems show inline, Send answer still sends, and a
// schema the form cannot build says the graph checks the answer. An answered LangGraph run that fails says the graph
// rejected the answer. An Omega workflow wait keeps r2's behaviour. Real DECISION panel hooks on the Node lifecycle host.
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInterrupt, StudioInterruptResolveRequest } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import type { RunModel } from "../run/run-model.js";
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

beforeEach(() => {
  pending = []; sent = [];
  connection = { api: {} as StudioClient, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
});
afterEach(() => { host?.unmount(); host = undefined; });

const base: StudioInterrupt = {
  id: "run-a:wait:cp", runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "agent", label: null,
  key: "cp", checkpointId: "cp", reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "How should we reply?" }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:00.000Z", expiresAt: null, resolution: null
};
const schema = {
  type: "object", required: ["reply"],
  properties: {
    reply: { type: "string", title: "Reply" },
    tone: { enum: ["calm", "firm"], title: "Tone" },
    retries: { type: "integer", minimum: 1, maximum: 5, title: "Retries" },
    escalate: { type: "boolean", title: "Escalate" }
  }
};
const run = { runId: "run-a", status: "waiting", nodes: {}, checkpoints: [], view: undefined } as unknown as RunModel;

function mount(): ActionHost {
  host = new ActionHost(() => createElement(DecisionPanel, { selection: { kind: "decision" }, entryId: "graph", graph: undefined, runId: "run-a",
    run, stepIndex: undefined, tab: undefined, selectTab: () => undefined, readOnly: false, onRun: () => undefined, runNote: undefined,
    close: () => undefined }));
  return host;
}
type Props = { children?: ReactNode; "data-field"?: string; "data-testid"?: string; type?: string; role?: string;
  onChange?: (event: { target: { value: string; checked: boolean } }) => void; onSubmit?: (event: { preventDefault(): void }) => void };
function find(node: ReactNode, match: (element: ReactElement<Props>) => boolean): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    if (match(child)) found.push(child);
    found.push(...find(child.props.children, match));
  });
  return found;
}
const html = () => renderToStaticMarkup(createElement("div", {}, host!.tree));
const control = (path: string) => {
  const found = find(host!.tree, (element) => element.props["data-field"] === path && (element.type === "input" || element.type === "select"));
  expect(found, `one control for ${path}`).toHaveLength(1);
  return found[0]!;
};
function edit(path: string, value: string, checked = false) { control(path).props.onChange!({ target: { value, checked } }); host!.render(); }
function submit() {
  const form = find(host!.tree, (element) => element.props["data-testid"] === "wait-form")[0];
  form!.props.onSubmit!({ preventDefault: () => undefined }); host!.render();
}
const alerts = () => find(host!.tree, (element) => element.props.role === "alert");

const text = (element: ReactElement) => renderToStaticMarkup(element).replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'");
const words = () => find(host!.tree, (element) => element.props["data-testid"] === "answer-form-unbuilt" || element.props["data-testid"] === "answer-schema-unchecked")
  .map(text);
const langGraph = { key: "langgraph:cp" };
const GRAPH_CHECKS = "The answer form could not be built from this schema; answer in JSON. The graph checks the answer.";
const strict = { type: "object", required: ["reply"], properties: { reply: { type: "string", title: "Reply" } } };

describe("a LangGraph wait's form guides and never blocks", () => {
  it("a LangGraph wait with an answerSchema shows the form and sends an answer that fails the schema (one inline problem, still sent)", () => {
    pending = [{ ...base, ...langGraph, answerSchema: strict }];
    mount();
    expect(html()).toContain('data-testid="wait-form"');
    submit();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.request).toMatchObject({ decision: "answer", answer: {} });
    expect(alerts()).toHaveLength(1);
    expect(html()).toContain("Fill in Reply.");
  });

  it("a LangGraph wait sends raw JSON as typed", () => {
    pending = [{ ...base, ...langGraph, answerSchema: { oneOf: [{ type: "string" }, { type: "number" }] } }];
    mount();
    find(host!.tree, (element) => element.props["data-testid"] === "answer-raw")[0]!.props.onChange!({ target: { value: '{"a":1}', checked: false } });
    host!.render();
    submit();
    expect(sent.map((item) => item.request.answer)).toEqual([{ a: 1 }]);
  });

  it("a LangGraph wait whose schema cannot be built shows the \"graph checks the answer\" wording", () => {
    pending = [{ ...base, ...langGraph, answerSchema: { oneOf: [{ type: "string" }, { type: "number" }] } }];
    mount();
    expect(words()).toEqual([GRAPH_CHECKS]);
    pending = [{ ...base, ...langGraph, answerSchema: { type: "object", properties: { a: { type: "string" } }, dependentSchemas: { a: { required: ["b"] } } } }];
    host!.unmount(); host = undefined;
    mount();
    expect(words()).toEqual([GRAPH_CHECKS]);
    expect(html()).not.toContain("refuses any answer");
    expect(html()).toContain('data-testid="decision-answer"');
  });

  it("an Omega workflow wait still blocks an invalid answer as in r2", () => {
    pending = [{ ...base, answerSchema: strict }];
    mount();
    submit();
    expect(sent).toHaveLength(0);
    expect(html()).toContain("Fill in Reply.");
    pending = [{ ...base, answerSchema: { type: "object", properties: { a: { type: "string" } }, dependentSchemas: { a: { required: ["b"] } } } }];
    host!.unmount(); host = undefined;
    mount();
    expect(words()[0]).toContain("refuses any answer");
  });
});

