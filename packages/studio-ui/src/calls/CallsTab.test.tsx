// The Calls tab's note on the `off` content lane says what is on screen: nothing kept for calls recorded with the lane
// off, and, for a run recorded while Studio kept what calls said (opened after a restart with the lane off), that it
// is shown as kept. It never says nothing is kept above a prompt it is showing. In a fork or replay, a step the run
// took from its parent says its calls are on that run (a link), and the tab never says such a step made no calls.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { studioCallCostUsd, type StudioModelCall, type StudioNodeCall, type StudioNodeCalls, type StudioNodeToolCall } from "@omega/studio-protocol/client";
import { CallsTab, emptyWords, ModelDetails, type CallsLineage } from "./CallsTab.js";
import { costWords, exactCostWords } from "./call-words.js";

const model = (content: StudioModelCall["content"]): Extract<StudioNodeCall, { kind: "model" }> => ({
  kind: "model", seq: 1, at: "2026-10-13T12:00:00.000Z",
  call: { callId: "m1", model: "fn", turn: 0, startedAt: null, durationMs: 5, usage: null, costUsd: null, toolCalls: [], content }
});
const tool = (args: StudioNodeToolCall["arguments"]): StudioNodeCall => ({
  kind: "tool", seq: 2, at: "2026-10-13T12:00:00.010Z",
  call: { callId: "c1", toolName: "write_file", source: "model", tag: "destructive", status: "succeeded", startedAt: null, durationMs: 3,
    progress: [], error: null, arguments: args }
});
const render = (calls: readonly StudioNodeCall[]) => {
  const list: StudioNodeCalls = { runId: "run_1", nodeId: "assist", contentLane: "off", throughSeq: 2, calls, streaming: null };
  return renderToStaticMarkup(<CallsTab state={{ calls: list, live: null, problem: undefined }} running={false} />);
};

it("labels a failed model request rather than saying the model replied", () => {
  const row = model(null);
  const call: StudioModelCall = { ...row.call, status: "failed" };
  const html = render([{ ...row, call }]);
  expect(html).toContain('data-status="failed"');
  expect(html).toContain("Model request failed");
  expect(html).not.toContain("Replied");
  const details = renderToStaticMarkup(<ModelDetails call={call} />);
  expect(details).toContain("No model response was recorded.");
  expect(details).not.toContain("content lane off");
});

it("says of a call that is still open that it was cut off once its run is not at work, and Running while it is", () => {
  const open = { ...tool({ path: "a.md" }) } as Extract<StudioNodeCall, { kind: "tool" }>;
  const calls: StudioNodeCalls = { runId: "run_1", nodeId: "assist", contentLane: "local", throughSeq: 2, streaming: null,
    calls: [{ ...open, call: { ...open.call, status: "running", durationMs: null } }] };
  const at = (running: boolean) => renderToStaticMarkup(<CallsTab state={{ calls, live: null, problem: undefined }} running={running} />);
  expect(at(true)).toContain(">Running</span>");
  expect(at(false)).toContain(">Cut off</span>");
  expect(at(false)).not.toContain("Running");
});

describe("M04 M05", () => {
  it("M04-01", () => {
    const problem = ["read", "unavailable", String(4)].join(" ");
    const html = renderToStaticMarkup(<CallsTab state={{ calls: undefined, live: null, problem }} running={false} />);
    expect(html.includes('role="alert"') && html.includes(problem), "M04 read failure stays visible").toBe(true);
    expect(html.includes("Reload this page to read the calls again."), "M04 error has a recovery direction").toBe(true);
    expect(html.includes("Reading the calls…"), "M04 failed read is not loading").toBe(false);
    expect(html.includes(`role="alert">Studio could not read the calls: ${problem}`), "M04 alert names the initial read").toBe(true);
    expect(html.includes("Something went wrong:"), "M04 vague prefix is absent").toBe(false);
    expect(html).not.toContain("The call list could not be refreshed:");
  });

  it("M05-01", () => {
    const problem = ["refresh", "unavailable", String(5)].join(" ");
    const calls: StudioNodeCalls = { runId: "r5", nodeId: "n5", contentLane: "off", throughSeq: 1, calls: [model(null)], streaming: null };
    const html = renderToStaticMarkup(<CallsTab state={{ calls, live: null, problem }} running={false} />);
    expect(html.includes('data-testid="call-head"'), "M05 retained call is still present").toBe(true);
    expect(html.includes('role="alert"') && html.includes(problem), "M05 retained failure is not hidden").toBe(true);
    expect(html.includes(`role="alert">The call list could not be refreshed: ${problem}`), "M05 alert names the retained refresh").toBe(true);
    expect(html.split("The call list could not be refreshed").length === 2 && !html.includes("Something went wrong:"), "M05 qualifier is not duplicated").toBe(true);
    expect(html.includes("Reload this page to read the calls again."), "M05 error has a recovery direction").toBe(true);
    expect(html).not.toContain("Studio could not read the calls:");
    const ready = renderToStaticMarkup(<CallsTab state={{ calls, live: null, problem: undefined }} running={false} />);
    expect(ready.includes("The call list could not be refreshed:"), "M05 ready list is not marked failed").toBe(false);
    expect(ready).not.toContain("Studio could not read the calls:");
    expect(ready).not.toContain("Reload this page");
  });

  it("M05-02 retains an empty calls array without calling it an initial read failure", () => {
    const problem = "empty list refresh unavailable";
    const calls: StudioNodeCalls = { runId: "r5", nodeId: "n5", contentLane: "off", throughSeq: 0, calls: [], streaming: null };
    const html = renderToStaticMarkup(<CallsTab state={{ calls, live: null, problem }} running={false} />);
    expect(html).toContain(`role="alert">The call list could not be refreshed: ${problem}`);
    expect(html).toContain("Reload this page to read the calls again.");
    expect(html).not.toContain("Studio could not read the calls:");
    expect(html).not.toContain("Reading the calls…");
    expect(html).toContain('data-testid="calls-empty"');
    expect(html).not.toContain('data-testid="call-head"');
    const ready = renderToStaticMarkup(<CallsTab state={{ calls, live: null, problem: undefined }} running={false} />);
    expect(ready).not.toContain("Reload this page");
    expect(ready).not.toContain("The call list could not be refreshed:");
    expect(ready).not.toContain("Studio could not read the calls:");
  });
});

describe("Calls tab on the off content lane", () => {
  it("says nothing is kept when nothing is shown", () => {
    const html = render([model(null), tool(null)]);
    expect(html).toContain('data-kept="none"');
    expect(html).toContain("Studio keeps no prompts, model text or tool arguments for these calls");
  });

  it("says a run recorded while Studio kept what calls said is shown as kept (a prompt, or tool arguments, on screen)", () => {
    for (const calls of [[model({ promptSource: "step-input", prompt: [{ role: "system", content: "marker" }], response: "Hi" }), tool(null)],
      [model(null), tool({ path: "ticket-42.txt" })]]) {
      const html = render(calls);
      expect(html).toContain('data-kept="earlier"');
      expect(html).toContain("This run was recorded while Studio kept what calls said, so it is shown as kept.");
      expect(html).not.toContain("Studio keeps no prompts, model text or tool arguments for these calls");
    }
  });
});

describe("Calls tab in a fork or replay", () => {
  const empty: StudioNodeCalls = { runId: "run_2", nodeId: "route", contentLane: "local", throughSeq: 0, calls: [], streaming: null };
  const show = (lineage: CallsLineage, running = false) =>
    renderToStaticMarkup(<CallsTab state={{ calls: empty, live: null, problem: undefined }} running={running} lineage={lineage} />);
  const parent = { kind: "numbered", runId: "run_1", number: 1 } as const;

  it("says an edited or inherited step's calls are on the run it came from, with a link, and never that it made no calls", () => {
    for (const running of [false, true]) {
      const html = show({ origins: { taken: [{ step: 2, edited: true }], own: 0 }, parent, openParent: () => undefined }, running);
      expect(html).toContain('data-testid="calls-lineage"');
      expect(html).toContain("Step 2 came from <button");
      expect(html).toContain('data-parent-run-id="run_1">run 1</button>, its output edited in this fork. Its calls are on that run.');
      expect(html).toContain('data-testid="calls-lineage-parent"');
      expect(html).not.toContain('data-testid="calls-empty"');
    }
    const gone = show({ origins: { taken: [{ step: 2, edited: false }], own: 0 }, parent: { kind: "gone", runId: "run_1" }, openParent: () => undefined });
    expect(gone).toContain("Step 2 came from a run no longer on this thread as it was. Its calls were on that run.");
    expect(gone).not.toContain("<button");
  });

  it("says a node made no calls only of steps the run executed, and that a node with no step has not run", () => {
    expect(emptyWords(false, { taken: [], own: 1 })).toBe("This step made no model or tool calls.");
    expect(emptyWords(false, { taken: [{ step: 2, edited: false }], own: 1 })).toBe("In this run it made no model or tool calls.");
    expect(emptyWords(false, { taken: [{ step: 2, edited: false }], own: 0 })).toBeUndefined();
    expect(emptyWords(true, { taken: [{ step: 2, edited: false }], own: 0 })).toBeUndefined();
    expect(emptyWords(false, { taken: [], own: 0 })).toBe("This node has not run in this run.");
    expect(emptyWords(true, { taken: [], own: 0 })).toBe("No calls yet.");
    expect(emptyWords(false, undefined)).toBe("This step made no model or tool calls.");
  });
});

// Finding 3 (S1 verify): the cost a call shows can be worked out from what it shows. The call is the record as Studio
// keeps it (tokens as the model reported them, the rates it was priced at, its cost priced by the protocol's own rule);
// the page shows the rates, and the cost recomputed from the numbers on the page equals the cost on the page.
describe("a priced model call, opened", () => {
  const usage = { inputTokens: 272, outputTokens: 34, reasoningTokens: 593, totalTokens: 899 };
  const price = { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 };
  const record: StudioModelCall = {
    callId: "m1", model: "vertex:gemini-3.5-flash", turn: 0, startedAt: null, durationMs: 1200, usage, price,
    costUsd: studioCallCostUsd(usage, price), toolCalls: [], content: null
  };
  const html = renderToStaticMarkup(<ModelDetails call={record} />);
  const shown = (id: string) => {
    const match = new RegExp(`data-testid="${id}"[\\s\\S]*?<dd[^>]*>([\\s\\S]*?)</dd>`).exec(html);
    return (match?.[1] ?? "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");
  };

  it("shows the tokens with thinking, the two rates, and how the cost was worked out", () => {
    expect(shown("call-tokens")).toBe("272 in · 34 out · 593 thinking tokens");
    expect(shown("call-price")).toBe("$1.50 in · $9.00 out, per million tokens; thinking is billed as output");
    expect(shown("call-cost")).toBe(`$0.006051 = 272 × $1.50 + 627 × $9.00, per million tokens`);
    expect(html).toContain('<span class="quiet" data-testid="call-cost-work"> = 272 × $1.50 + 627 × $9.00, per million tokens</span>');
  });

  it("the cost on the page equals the cost worked out from the numbers on the page (output and thinking at the output rate)", () => {
    const tokens = shown("call-tokens").match(/\d+/g)!.map(Number);
    const rates = shown("call-price").match(/\$(\d+(?:\.\d+)?)/g)!.map((rate) => Number(rate.slice(1)));
    const [input, output, thinking] = tokens as [number, number, number];
    const worked = (input * rates[0]! + (output + thinking) * rates[1]!) / 1e6;
    // To the last digit: from one cent on it was rounded to whole cents, with an "=" behind it.
    expect(Number(shown("call-cost").split(" = ")[0]!.slice(1))).toBeCloseTo(worked, 12);
    expect(costWords(0.0123)).toBe("$0.01");
    expect([0.0123, 0.5, 2, 0.000231, 0].map(exactCostWords)).toEqual(["$0.0123", "$0.50", "$2.00", "$0.000231", "$0.00"]);
    expect(worked).toBeCloseTo(record.costUsd!, 12);
  });

  it("says nothing about a price for a call priced before Studio kept its rates, or not priced", () => {
    const { price: _price, ...unrated } = record;
    const older = renderToStaticMarkup(<ModelDetails call={unrated} />);
    expect(older).not.toContain('data-testid="call-price"');
    expect(older).not.toContain('data-testid="call-cost-work"');
    const unpriced = renderToStaticMarkup(<ModelDetails call={{ ...unrated, costUsd: null }} />);
    expect(unpriced).toContain("$—");
    expect(unpriced).not.toContain('data-testid="call-price"');
  });
});

describe("Calls in the step view's Show every call (verdict S1-r9 #1: no control of its own; rule 9: no id)", () => {
  it("every call is open, its head a heading rather than a button, and a tool call shows no call id", () => {
    const calls: StudioNodeCalls = {
      runId: "run_1", nodeId: "assist", contentLane: "local", throughSeq: 2, streaming: null,
      calls: [model({ promptSource: "step-input", prompt: [{ role: "system", content: "Be brief." }], response: "Done." }), tool({ path: "a.txt" })]
    };
    const html = renderToStaticMarkup(<CallsTab state={{ calls, live: null, problem: undefined }} running={false} expanded />);
    expect(html).not.toContain("<button");
    expect(html.split('data-testid="call-body"').length - 1).toBe(2);
    expect(html).toContain("Be brief.");
    expect(html).not.toContain("Call id");
    expect(html).not.toContain(">c1<");
    // The Calls tab elsewhere keeps its toggles and the call id.
    const tab = renderToStaticMarkup(<CallsTab state={{ calls, live: null, problem: undefined }} running={false} />);
    expect(tab.split('data-testid="call-head"').length - 1).toBe(2);
    expect(tab).toContain('aria-expanded="false"');
  });
});

describe("Calls tab: a call that asked first", () => {
  const approved = (approval: StudioNodeToolCall["approval"], expanded: boolean) => {
    const row: StudioNodeCall = {
      kind: "tool", seq: 2, at: "2026-10-22T12:00:00.010Z",
      call: { callId: "call_issue_refund_1", toolName: "issue_refund", source: "model", tag: "destructive", status: "succeeded", startedAt: null,
        durationMs: 3, progress: [], error: null, arguments: { orderId: "A-1001" }, ...(approval === undefined ? {} : { approval }) }
    };
    const list: StudioNodeCalls = { runId: "run_1", nodeId: "draft", contentLane: "local", throughSeq: 2, calls: [row], streaming: null };
    return renderToStaticMarkup(<CallsTab state={{ calls: list, live: null, problem: undefined }} running={false} expanded={expanded} />);
  };

  it("says the tests approved it, and why, in words: on the row and opened; never the reviewer's id", () => {
    const html = approved({ reviewerId: "studio-tests", reason: "In tests, every tool call that asks first is approved." }, true);
    expect(html).toContain('data-testid="call-summary">Approved by the tests</span>');
    expect(html).toContain("<dt>Asked first</dt><dd>Approved by the tests: In tests, every tool call that asks first is approved.</dd>");
    // What reads on the page (attributes aside: a row is found by its data-call-id) names no reviewer id and no call id.
    const text = html.replace(/<[^>]+>/g, " ");
    expect(text).not.toContain("studio-tests");
    expect(text).not.toContain("call_issue_refund_1");
  });

  it("says a person approved it as the story does (you), and says nothing for a call that did not ask", () => {
    expect(approved({ reviewerId: "local", reason: null }, true)).toContain("<dt>Asked first</dt><dd>Approved by you</dd>");
    const plain = approved(undefined, true);
    expect(plain).not.toContain("Asked first");
    expect(plain).not.toContain("Approved");
  });
});
