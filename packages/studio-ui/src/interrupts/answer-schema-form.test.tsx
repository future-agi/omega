// Answering a LangGraph interrupt with a form built from its response schema (`answerSchema`): real DECISION panel hooks
// on the Node lifecycle host; the interrupt list and the resolve request are stubbed. Unit evidence, not a live graph.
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

describe("answering an interrupt from its answer schema", () => {
  it("renders a text field, a select for the enum, a bounded number field and a checkbox, and sends the built object", () => {
    pending = [{ ...base, answerSchema: schema }];
    mount();
    expect(control("/reply").type).toBe("input");
    expect(control("/tone").type).toBe("select");
    expect(control("/retries").type).toBe("input");
    expect(control("/escalate").props.type).toBe("checkbox");
    expect(html()).not.toContain('data-testid="answer-raw"');
    edit("/reply", "We are on it."); edit("/tone", "1"); edit("/retries", "3"); edit("/escalate", "", true);
    submit();
    expect(sent).toEqual([{ id: base.id, request: { decision: "answer", answer: { reply: "We are on it.", tone: "firm", retries: 3, escalate: true } } }]);
  });

  it("shows one plain line for a missing required field and sends nothing", () => {
    pending = [{ ...base, answerSchema: schema }];
    mount();
    edit("/tone", "0");
    submit();
    expect(sent).toEqual([]);
    expect(alerts().map((element) => renderToStaticMarkup(element))).toHaveLength(1);
    expect(html()).toContain("Fill in Reply.");
  });

  it("refuses a number outside the schema's bounds with one plain line and sends nothing", () => {
    pending = [{ ...base, answerSchema: schema }];
    mount();
    edit("/reply", "ok"); edit("/retries", "9");
    submit();
    expect(sent).toEqual([]);
    expect(alerts()).toHaveLength(1);
  });

  it("falls back to the JSON answer box with one line saying the form could not be built for an unsupported schema", () => {
    pending = [{ ...base, answerSchema: { oneOf: [{ type: "string" }, { type: "number" }] } }];
    mount();
    expect(html()).toContain('data-testid="answer-raw"');
    expect(html()).not.toContain('data-testid="answer-mode"');
    expect(html()).toContain('data-testid="answer-form-unbuilt"');
    expect(html()).toContain("The answer form could not be built: the schema uses oneOf. Answer in JSON instead.");
  });

  it("leaves today's JSON answer box unchanged when there is no answer schema", () => {
    for (const item of [base, Object.fromEntries(Object.entries(base).filter(([key]) => key !== "answerSchema")) as unknown as StudioInterrupt]) {
      pending = [item];
      mount();
      expect(html()).toContain('data-testid="answer-raw"');
      expect(html()).not.toContain('data-testid="answer-form-unbuilt"');
      expect(html()).not.toContain('data-testid="answer-mode"');
      host!.unmount(); host = undefined;
    }
  });

  it("reads the answer schema only as the interrupt's own field", () => {
    pending = [Object.assign(Object.create({ answerSchema: schema }) as object, { ...base, answerSchema: undefined }) as unknown as StudioInterrupt];
    delete (pending[0] as { answerSchema?: unknown }).answerSchema;
    mount();
    expect(html()).toContain('data-testid="answer-raw"');
    expect(html()).not.toContain('data-field="/reply"');
    expect(html()).not.toContain('data-testid="answer-form-unbuilt"');
  });
});
