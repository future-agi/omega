// @vitest-environment jsdom
// A story row's model call opens in the step view's list: the list goes to that call and marks it, in whatever order the
// answers to the page's questions come. When the calls cannot be read, the page says so. The page goes there once.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page = vi.hoisted(() => ({
  questions: [] as Array<{ answer: (list: unknown) => void; fail: (error: Error) => void }>,
}));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = {
    info: { capabilities: [] },
    call: () => new Promise((answer, fail) => void page.questions.push({ answer, fail })),
    // of a run that goes on; it says nothing here
    api: { streamRun: () => ({ done: new Promise(() => undefined) }) },
  };
  // offline: what the agent may do (its own question) is not read here
  return { useConnection: () => ({ connection, epoch: 0, gate: { kind: "offline" } }) };
});
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../drift/useRunDrift.js", () => ({ useRunDrift: () => undefined }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));

import { runFromView } from "../run/run-model.js";
import { requestOpenCall } from "./open-call.js";
import { StepView } from "./StepView.js";

const at = (second: number) =>
  new Date(Date.parse("2026-12-01T10:00:00.000Z") + second * 1000).toISOString();
const graph = {
  nodes: [
    {
      id: "assist",
      kind: "agent",
      label: "Assist",
      localId: "assist",
      config: {},
      subgraph: null,
      description: null,
    },
  ],
  edges: [],
} as unknown as StudioGraphDocument;
const run = runFromView({
  id: "run_1",
  status: "succeeded",
  threadId: null,
  checkpoints: [],
  steps: [
    {
      nodeId: "assist",
      kind: "agent",
      status: "succeeded",
      superstep: 1,
      startedAt: at(0),
      endedAt: at(5),
      input: { message: "Hello" },
      output: "Done",
    },
  ],
} as unknown as StudioRunView);
const LIST = {
  runId: "run_1",
  nodeId: "assist",
  contentLane: "local",
  throughSeq: 9,
  streaming: null,
  calls: [1, 2].map((number) => ({
    kind: "model",
    seq: number,
    at: at(number),
    call: {
      callId: `call_${number}`,
      model: "scripted",
      turn: number - 1,
      startedAt: at(number),
      durationMs: 400,
      toolCalls: [],
      costUsd: null,
      usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      content: {
        promptSource: "step-input",
        response: `Reply ${number}`,
        prompt: [{ role: "user", content: "Hello" }],
      },
    },
  })),
};

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  page.questions = [];
  vi.stubGlobal("CSS", { escape: (text: string) => text });
  Element.prototype.scrollIntoView = vi.fn(); // jsdom has none
});
afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  root = undefined;
  host = undefined;
  vi.unstubAllGlobals();
});

const ask = (callId: string) =>
  requestOpenCall({ runId: "run_1", nodeId: "assist", callId, tryIt: false });
async function show(shown: typeof run = run, nodeId = "assist"): Promise<void> {
  await act(async () => {
    root!.render(
      <StepView
        run={shown}
        graph={graph}
        nodeId={nodeId}
        stepIndex={undefined}
        entryId="support"
        readOnly
        where={undefined}
        close={() => undefined}
        openFork={() => undefined}
      />,
    );
  });
}
async function openCall(shown: typeof run = run): Promise<HTMLElement> {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  ask("call_2");
  await show(shown);
  expect(page.questions.length).toBeGreaterThan(0);
  return host;
}
/** Every open question gets a list of its own, as from a server. */
async function answerAll(): Promise<void> {
  for (const question of page.questions.splice(0))
    await act(async () => {
      question.answer(structuredClone(LIST));
    });
}
const marked = (view: HTMLElement) =>
  [...view.querySelectorAll<HTMLElement>("[data-asked]")].map((call) => call.dataset.callId);
const wentTo = () =>
  vi
    .mocked(Element.prototype.scrollIntoView)
    .mock.contexts.map((element) => (element as HTMLElement).dataset.callId);

it.each([
  ["in the order of the questions", [0, 1]],
  ["the other way round", [1, 0]],
])("opens the call a story row asked for when the answers come %s", async (_name, order) => {
  const view = await openCall();
  for (const index of order)
    await act(async () => {
      page.questions[index]?.answer(LIST);
    });
  const asked = [...view.querySelectorAll<HTMLElement>('[data-testid="call"][data-asked="true"]')];
  expect(asked.map((call) => call.dataset.callId)).toEqual(["call_2"]);
  expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(asked[0]);
});

it("a newer list of a run that goes on leaves the page where the person has scrolled to", async () => {
  const view = await openCall({ ...run, status: "running" });
  await answerAll();
  expect(wentTo()).toEqual(["call_2"]);
  await show({ ...run, status: "waiting" } as typeof run);
  expect(page.questions.length).toBeGreaterThan(0);
  await answerAll();
  await show(run);
  await answerAll();
  expect(wentTo()).toEqual(["call_2"]);
  expect(marked(view)).toEqual(["call_2"]);
});

it("another step and back shows the step like any other", async () => {
  const view = await openCall();
  await answerAll();
  await show(run, "other");
  await answerAll();
  await show(run);
  await answerAll();
  expect(view.querySelectorAll('[data-testid="call"]')).toHaveLength(2);
  expect(wentTo()).toEqual(["call_2"]);
  expect(marked(view)).toEqual([]);
});

it("the last of two asked calls is the only one marked, and the same call can be asked again", async () => {
  const view = await openCall();
  await answerAll();
  await act(async () => ask("call_1"));
  expect(marked(view)).toEqual(["call_1"]);
  await act(async () => ask("call_1"));
  expect(marked(view)).toEqual(["call_1"]);
  expect(wentTo()).toEqual(["call_2", "call_1", "call_1"]);
});

it("says that the calls could not be read, and how to go on", async () => {
  const view = await openCall();
  for (const question of page.questions)
    await act(async () => {
      question.fail(new Error("the answer did not come"));
    });
  expect(view.querySelector('[data-testid="step-view-calls"] [role="alert"]')?.textContent).toBe(
    "Studio could not read the calls: the answer did not come",
  );
  expect(view.querySelector('[data-testid="step-view-calls"]')?.textContent).toContain(
    "Reload this page to read the calls again.",
  );
  expect(view.querySelector('[data-testid="step-view-calls-heading"]')?.textContent).toBe(
    "LLM calls",
  ); // not "(0)"
});
