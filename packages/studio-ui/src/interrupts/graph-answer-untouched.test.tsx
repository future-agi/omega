// A question that a LangGraph graph asks with interrupt(): an answer box that nobody touched is no answer, and a name that the
// graph's state does not have is said before anything is sent, because the graph would end the run over it.
import type {
  StudioClient,
  StudioEntrySchemas,
  StudioGraphDocument,
  StudioInterrupt,
} from "@omega/studio-protocol/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gedge, gnode, graphDoc } from "../graph/map-test-runs.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { answerOf, entryOf } from "./answer-all.js";
import { buildCommand, emptyCommandDraft } from "./command-input.js";
import { DecisionPanel } from "./DecisionPanel.js";
import { stateNamesOf } from "./langgraph-entry.js";

const names = vi.hoisted(() => ({ known: undefined as readonly string[] | undefined }));
vi.mock("./langgraph-entry.js", async (original) => ({
  ...(await original<typeof import("./langgraph-entry.js")>()),
  useLangGraphEntry: () => true,
  useStateNames: () => names.known,
}));
vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, gate: connection.gate, epoch: 0 }),
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useWaiting: () => ({ pending: [ask], known: {}, record: () => undefined }),
}));
vi.mock("../run/PanelFrame.js", () => ({
  PanelFrame: ({ children }: { children: unknown }) =>
    createElement("aside", {}, children as never),
}));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  listInterrupts: () => Promise.resolve({ interrupts: [], pending: 0, lastEventId: null }),
  resolveInterrupt: (_api: StudioClient, _id: string, request: { answer: unknown }) => {
    sent.push(request.answer);
    return new Promise(() => undefined);
  },
}));

const ask: StudioInterrupt = {
  id: "run-a:wait:q1",
  runId: "run-a",
  threadId: "t",
  entryId: "graph",
  workflowId: "graph",
  kind: "wait",
  nodeId: "a",
  label: null,
  key: "langgraph:id:q1",
  checkpointId: "cp",
  reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "Pay 9,500?" },
  answerSchema: null,
  breakpoint: null,
  tool: null,
  decisions: ["answer"],
  status: "pending",
  createdAt: "2026-12-26T01:45:00.000Z",
  updatedAt: "2026-12-26T01:45:00.000Z",
  expiresAt: null,
  resolution: null,
};
const graph: StudioGraphDocument = {
  ...graphDoc([gnode("a", "node"), gnode("b", "node")], [gedge("a", "b")]),
  kind: "bridge",
};
let sent: unknown[], resumed: unknown[], host: ActionHost;
const connection = {
  api: {
    resume: (_run: string, request: unknown) => {
      resumed.push(request);
      return new Promise(() => undefined);
    },
  } as unknown as StudioClient,
  epoch: 0,
  gate: { kind: "ready" as const },
  report: () => undefined,
  subscribe: () => () => undefined,
  subscribeIdentity: () => () => undefined,
  call: <T,>(request: (api: StudioClient) => Promise<T>) => request(connection.api),
};
const html = () => renderToStaticMarkup(createElement("div", {}, host.tree));
const edit = (id: string, value: string) => {
  controls(host.tree, id)[0]!.props.onChange!({ target: { value, checked: false } });
  host.render();
};
const submit = () => {
  const form = controls(host.tree, "wait-form")[0] as unknown as {
    props: { onSubmit: (event: { preventDefault(): void }) => void };
  };
  form.props.onSubmit({ preventDefault: () => undefined });
  host.render();
};
beforeEach(() => {
  sent = [];
  resumed = [];
  names.known = undefined;
  host = new ActionHost(() =>
    createElement(DecisionPanel, {
      selection: { kind: "decision" },
      entryId: "graph",
      graph,
      runId: "run-a",
      run: {
        runId: "run-a",
        status: "waiting",
        nodes: {},
        checkpoints: [],
        view: undefined,
      } as never,
      stepIndex: undefined,
      tab: undefined,
      selectTab: () => undefined,
      readOnly: false,
      onRun: () => undefined,
      runNote: undefined,
      close: () => undefined,
    }),
  );
});
afterEach(() => host.unmount());

describe("a graph's question", () => {
  it("sends nothing while nobody has answered, and then what was typed", () => {
    submit();
    expect([sent, resumed]).toEqual([[], []]);
    expect(html()).toContain("Type an answer: plain text is sent as a string, or write JSON.");
    edit("answer-raw", "approve");
    submit();
    expect(sent).toEqual(["approve"]);
  });

  it("takes {} that a person typed", () => {
    edit("answer-raw", "{}");
    submit();
    expect(sent).toEqual([{}]);
  });

  it("names a name that the state does not have, and the ones it has, and keeps the question open", () => {
    names.known = ["claim", "payout"];
    edit("answer-raw", "approve");
    edit("command-update-object", '{"payuot": 5000}');
    submit();
    expect([sent, resumed]).toEqual([[], []]);
    expect(html()).toContain("This graph&#x27;s state has no payuot. It has claim, payout.");
    edit("command-update-object", '{"payout": 5000}');
    submit();
    expect(resumed).toEqual([
      { checkpointId: "cp", command: { resume: { q1: "approve" }, update: { payout: 5000 } } },
    ]);
  });

  it("says that the graph's own next step runs beside a node that is named", () => {
    expect(html()).not.toContain("next step runs too");
    click(host, "command-goto-add");
    expect(html()).toContain("next step runs too, beside the nodes you name");
  });
});

describe("the same where several questions are answered together", () => {
  it("starts empty and takes plain text; another agent's question stays as it was", () => {
    const row = entryOf(ask, true);
    expect(row.text).toBe("");
    expect(answerOf(ask, row, true)).toMatchObject({ blocking: true, value: undefined });
    expect(answerOf(ask, { ...row, text: "approve" }, true)).toMatchObject({
      blocking: false,
      value: "approve",
    });
    expect(entryOf(ask).text).toBe("{}");
  });
});

describe("the names of a graph's state", () => {
  const state = (schema: object, source = "langgraph") =>
    stateNamesOf({ state: { source, schema } } as unknown as StudioEntrySchemas);
  it("are read from what the graph's own process described, and from nothing else", () => {
    expect(state({ properties: { claim: {}, payout: {} } })).toEqual(["claim", "payout"]);
    expect(state({ properties: { claim: {} } }, "manifest")).toBeUndefined();
    expect(state({})).toBeUndefined();
    expect(stateNamesOf({ state: null })).toBeUndefined();
    expect(stateNamesOf(undefined)).toBeUndefined();
  });

  it("hold for pairs too, and nothing is held against names that are not known", () => {
    const pairs = { ...emptyCommandDraft(), pairs: true, rows: [{ key: "note", value: "1" }] };
    expect(buildCommand(pairs, undefined, ["fee"])).toEqual({
      ok: false,
      problem: "This graph's state has no note. It has fee.",
    });
    expect(buildCommand(pairs).ok).toBe(true);
  });
});
