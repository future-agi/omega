// What a LangGraph graph asks with interrupt() stands in every list of what waits, and the answers that it names are buttons.
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WaitingSection } from "../home/HomeSections.js";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { answerChoices, waitingQuestion } from "./decision-words.js";
import { WaitForm } from "./DecisionForms.js";
import { clearAllDrafts } from "./kept-drafts.js";

vi.mock("react", async (original) =>
  (await import("../presets/actions.test-helpers.js")).hookReact(
    await original<typeof import("react")>(),
  ),
);

const asked: StudioInterrupt = {
  id: "run-a:langgraph:cp-1",
  runId: "run-a",
  threadId: null,
  entryId: "claims",
  workflowId: "claims",
  kind: "wait",
  nodeId: "agent",
  label: null,
  key: "langgraph:cp-1",
  checkpointId: "cp-1",
  reason: "The graph called interrupt() and waits for the value to resume with.",
  input: {
    question: "Pay 9,500 for claim C-302?",
    payout: 9500,
    answer_with: ["approve", "reject"],
  },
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

describe("the question of a graph in the lists", () => {
  it("is one line for a sentence and for an object with a question, for one and for several", () => {
    for (const key of ["langgraph:cp-1", "langgraph:id:9f"]) {
      expect(waitingQuestion({ ...asked, key })).toBe("Pay 9,500 for claim C-302?");
      expect(waitingQuestion({ ...asked, key, input: "Send\n this mail?" })).toBe(
        "Send this mail?",
      );
    }
    expect(waitingQuestion({ ...asked, input: { amount: 40 } })).toBeUndefined();
    expect(waitingQuestion({ ...asked, key: "customer-reply" })).toBeUndefined();
    expect(waitingQuestion({ ...asked, kind: "breakpoint" })).toBeUndefined();
  });

  it("stands in Home's row, and not beside the count of several", () => {
    vi.stubGlobal("document", new EventTarget());
    const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
    const home = (items: readonly StudioInterrupt[]) =>
      renderToStaticMarkup(
        createElement(
          ConnectionProvider,
          { connection } as never,
          createElement(WaitingSection, {
            items,
            agentOf: () => "Claims",
            titleOfThread: () => undefined,
            now: Date.parse(asked.createdAt),
          }),
        ),
      );
    expect(home([asked])).toContain("Pay 9,500 for claim C-302?");
    const two = home([asked, { ...asked, id: "b", key: "langgraph:id:b" }]);
    expect(two).toContain("2 questions waiting");
    expect(two).not.toContain("Pay 9,500");
    vi.unstubAllGlobals();
  });
});

describe("the answers that a question names", () => {
  it("are taken from a list of different short words only", () => {
    expect(answerChoices(asked)).toEqual(["approve", "reject"]);
    for (const key of ["options", "choices"])
      expect(
        answerChoices({ ...asked, input: { question: "Which?", [key]: ["ups", "dhl"] } }),
      ).toEqual(["ups", "dhl"]);
    expect(answerChoices({ ...asked, key: "ship:interrupt:0" })).toEqual(["approve", "reject"]);
    for (const list of [
      ["one"],
      ["a", "a"],
      ["a", 2],
      ["a", " "],
      ["a", "x".repeat(41)],
      Array.from({ length: 9 }, (_, at) => `n${at}`),
      "approve",
    ])
      expect(answerChoices({ ...asked, input: { question: "Which?", options: list } })).toEqual([]);
    // The input of an ordinary wait is what led to it, not what it asks.
    expect(answerChoices({ ...asked, key: "customer-reply" })).toEqual([]);
  });

  let host: ActionHost | undefined;
  let sent: unknown[];
  const open = (more: object = {}) => {
    host = new ActionHost(() =>
      createElement(WaitForm, {
        interrupt: asked,
        busy: false,
        problems: new Map<string, string>(),
        decide: (decision: string, _reason: string, answer: unknown) => {
          sent.push([decision, answer]);
        },
        ...more,
      } as never),
    );
  };
  const press = (at: number) =>
    (controls(host!.tree, "answer-choice")[at]!.props.onClick as (event: object) => void)({
      preventDefault: () => undefined,
    });
  beforeEach(() => {
    sent = [];
  });
  afterEach(() => {
    host?.unmount();
    host = undefined;
    clearAllDrafts();
  });

  it("send their word with one press, and the box stays for any other answer", () => {
    open();
    const choices = controls(host!.tree, "answer-choice");
    expect(choices).toHaveLength(2);
    expect(controls(host!.tree, "answer-raw")).toHaveLength(1);
    press(1);
    expect(sent).toEqual([["answer", "reject"]]);
  });

  it("send nothing while an answer is on its way, and are not there for a question without a list", () => {
    open({ busy: true });
    press(0);
    expect(sent).toEqual([]);
    host!.unmount();
    open({ interrupt: { ...asked, id: "run-b", input: "Send this mail?" } });
    expect(controls(host!.tree, "answer-choice")).toHaveLength(0);
  });
});
