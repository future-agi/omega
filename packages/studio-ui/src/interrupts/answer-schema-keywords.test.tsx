// What a wait's answer box says about its answerSchema: the JSON wording only when the server can check answers to the
// schema; the "can't check" wording, naming the keyword (bounded), when the schema uses one the server's validator
// refuses. Real DECISION panel hooks on the Node lifecycle host, as answer-schema-form.test.tsx; unit evidence.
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

const words = () => find(host!.tree, (element) => element.props["data-testid"] === "answer-form-unbuilt" || element.props["data-testid"] === "answer-schema-unchecked")
  .map((element) => renderToStaticMarkup(element).replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'"));
const CANT_CHECK = (keyword: string) =>
  `Studio can't check answers to this schema (it uses ${keyword}), so it refuses any answer. Change the schema, or answer from the run's own code.`;

describe("the answer box says whether Studio can check the answer", () => {
  it("oneOf now falls back to JSON with the JSON wording, since Studio checks oneOf", () => {
    pending = [{ ...base, answerSchema: { oneOf: [{ type: "string" }, { type: "number" }] } }];
    mount();
    expect(html()).toContain('data-testid="answer-raw"');
    expect(words()).toEqual(["The answer form could not be built: the schema uses oneOf. Answer in JSON instead."]);
  });

  it("an unknown keyword (dependentSchemas) shows the can't-check wording and not the JSON wording", () => {
    pending = [{ ...base, answerSchema: { type: "object", properties: { a: { type: "string" } }, dependentSchemas: { a: { required: ["b"] } } } }];
    mount();
    expect(words()).toEqual([CANT_CHECK("dependentSchemas")]);
    expect(html()).not.toContain("Answer in JSON instead");
    // Send stays offered: the server's refusal says why.
    expect(html()).toContain('data-testid="decision-answer"');
  });

  it("an unknown keyword nested in a field's schema shows the can't-check wording", () => {
    pending = [{ ...base, answerSchema: { type: "object", properties: { when: { type: "string", if: { minLength: 1 } } } } }];
    mount();
    expect(words()).toEqual([CANT_CHECK("if")]);
  });

  it("the echoed reason is at most 80 characters and carries no raw schema values", () => {
    const long = "k".repeat(300);
    pending = [{ ...base, answerSchema: { type: "object", properties: { a: { type: "string" } }, [long]: { secret: "do-not-echo" } } }];
    mount();
    const [line] = words();
    const reason = line!.slice(line!.indexOf("(it uses ") + "(it uses ".length, line!.indexOf("), so"));
    expect(reason.length).toBeLessThanOrEqual(80);
    expect(line).not.toContain("do-not-echo");
    host!.unmount(); host = undefined;
    pending = [{ ...base, answerSchema: { type: "object", properties: { a: { type: "t".repeat(300) } } } }];
    mount();
    // An unknown type name is a value the server cannot check either: named by its keyword, never echoed.
    expect(words()).toEqual([CANT_CHECK("type")]);
  });

  it("a LangGraph-shaped wait (kind wait, input set, a pydantic-style schema with $defs/$ref/anyOf) reaches WaitForm", () => {
    const pydantic = {
      title: "Review", type: "object", required: ["decision"],
      $defs: { Decision: { enum: ["approve", "edit"], title: "Decision", type: "string" } },
      properties: { decision: { $ref: "#/$defs/Decision" }, note: { anyOf: [{ type: "string" }, { type: "null" }], default: null, title: "Note" } }
    };
    pending = [{ ...base, kind: "wait", input: { question: "Approve the draft?" }, answerSchema: pydantic }];
    mount();
    expect(html()).toContain('data-testid="wait-form"');
    expect(html()).toContain('data-testid="answer-raw"');
    expect(words()).toEqual(["The answer form could not be built: the schema uses $ref. Answer in JSON instead."]);
  });

  it("a $ref beside default or a boolean exclusiveMinimum shows the can't-check wording", () => {
    pending = [{ ...base, answerSchema: { type: "object", $defs: { Color: { enum: ["red"] } }, properties: { color: { $ref: "#/$defs/Color", default: "red" } } } }];
    mount();
    expect(words()).toEqual([CANT_CHECK("$ref beside default")]);
    host!.unmount(); host = undefined;
    pending = [{ ...base, answerSchema: { type: "object", properties: { n: { type: "number", minimum: 0, exclusiveMinimum: true } } } }];
    mount();
    expect(words()).toEqual([CANT_CHECK("exclusiveMinimum")]);
  });
});

