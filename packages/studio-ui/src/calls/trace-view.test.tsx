// @vitest-environment jsdom
// The trace as the page draws it (STUDIO-10X §6.14, calm rules 9, 14 and 15): the rows are one tree with one tab stop;
// a person's wait is hatched with its note; an opened row says everything recorded for it in place: a step its input,
// output and error, a model call its tokens, offset, latency and cost or "not priced" with why, what it was sent and
// answered, and Try this call when the page may try calls; a tool call its whole call and result. The story's nested
// calls say a model call and a tool call in words. Nothing says a run id or a file path.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioNodeCall, StudioTraceModelCall, StudioTraceStep, StudioTraceToolCall, StudioTraceTree, StudioTraceWait } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { modelRowWords, StepNestedCalls, toolRowWords } from "./StepNestedCalls.js";
import { TimingBody, Words } from "./TimingView.js";
import { TraceDetails } from "./TraceDetails.js";

const NOTE_TEXT = "Customer asked for a refund of order A-1001.";
const at = (ms: number) => new Date(Date.parse("2026-10-22T10:00:00.000Z") + ms).toISOString();
const STEP: StudioTraceStep = {
  kind: "step", id: "step:draft:1", parentId: null, nodeId: "draft", occurrence: 1, status: "failed", startedAt: at(400), endedAt: at(1500), offsetMs: 400,
  durationMs: 1100, nodeKind: "agent", input: { message: "My order A-1001 never arrived" }, output: null, error: "The model answered with no JSON object",
  agentMs: 1100, humanWaitMs: 0, modelCalls: 1, toolCalls: 0, tokens: { input: 175, output: 35, reasoning: 0, total: 210, reportedCalls: 1 },
  cost: { usd: null, pricedCalls: 0, unpriced: [{ model: "openrouter:google/gemini-3.5-flash", calls: 1, reason: "no-price", pricedNow: false }] }
};
const MODEL: StudioTraceModelCall = {
  kind: "model", id: "model_call_1", parentId: "step:draft:1", nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: at(410), endedAt: at(1490),
  offsetMs: 410, durationMs: 1080, tokens: STEP.tokens, cost: { usd: 0.0007, pricedCalls: 1, unpriced: [] },
  call: { callId: "model_call_1", model: "vertex:gemini-3.5-flash", turn: 0, startedAt: at(410), durationMs: 1080, usage: { inputTokens: 175, outputTokens: 35, totalTokens: 210 },
    costUsd: 0.0007, price: { inputPerMillionUsd: 3, outputPerMillionUsd: 5 }, toolCalls: [{ id: "c1", name: "lookup_order" }],
    content: { promptSource: "step-input", prompt: [{ role: "system", content: "You decide how Acme's desk handles it." }, { role: "user", content: "My order A-1001 never arrived" }],
      response: '{"route": "note"}' } }
};
const TOOL: StudioTraceToolCall = {
  kind: "tool", id: "tool:c1", parentId: "step:draft:1", nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: at(500), endedAt: at(510), offsetMs: 500, durationMs: 10,
  call: { callId: "c1", toolName: "lookup_order", source: "model", tag: "read-only", status: "succeeded", startedAt: at(500), durationMs: 10, progress: [], error: null,
    arguments: { order_id: "A-1001" }, result: { status: "held at depot" } }
};
const WAIT: StudioTraceWait = {
  kind: "wait", id: "wait:i1", parentId: null, nodeId: "reply", occurrence: 1, status: "waited", startedAt: at(1600), endedAt: at(5700), offsetMs: 1600, durationMs: 4100,
  waitKind: "tool", label: "issue_refund", decision: "approve", withdrawn: false
};
const TREE: StudioTraceTree = {
  runId: "workflow_run_0123456789abcdef", status: "failed", live: false, contentLane: "local", throughSeq: 9, startedAt: at(0), endedAt: at(5800),
  wallMs: 5800, agentMs: 1700, humanWaitMs: 4100, idleMs: 0, modelCalls: 1, toolCalls: 1, tokens: STEP.tokens, cost: MODEL.cost, nodes: [STEP, MODEL, TOOL, WAIT]
};
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const wrap = (node: React.ReactElement) => renderToStaticMarkup(<ConnectionProvider connection={connection}>{node}</ConnectionProvider>);

describe("M06", () => {
  it("R2-UO04", () => {
    for (const loaded of [{ state: "loading" }, { state: "failed", message: "No turn is selected." }] as const) {
      const html = wrap(<TimingBody loaded={loaded} run={undefined} runId={undefined} title={(id) => id} />);
      expect(html.includes("No turn is selected."), "UO04 absent target is explicit").toBe(true);
      expect(!html.includes("Reload this page") && !html.includes("Reading the timing") && !html.includes("Couldn't read"), "UO04 absent target is not a failed or pending read").toBe(true);
    }
  });

  it("M06-01", () => {
    const message = ["timing", "unavailable", String(6)].join(" ");
    const html = wrap(<TimingBody loaded={{ state: "failed", message }} run={undefined} runId={TREE.runId} title={(id) => id} />);
    expect(html.includes('role="alert"') && html.includes(message), "M06 timing failure stays visible").toBe(true);
    expect(html.includes("Close and reopen Timing to read it again."), "M06 error has a recovery direction").toBe(true);
    expect(html.includes("No timing was kept for this turn."), "M06 failure is not empty").toBe(false);
    const ready = wrap(<TimingBody loaded={{ state: "ready", tree: { ...TREE, nodes: [] } }} run={undefined} runId={TREE.runId} title={(id) => id} />);
    expect(ready.includes("Close and reopen Timing to read it again."), "M06 successful empty read has no failure direction").toBe(false);
  });
});

describe("the turn's trace as the page draws it", () => {
  const html = wrap(<TimingBody loaded={{ state: "ready", tree: TREE }} run={undefined} runId={TREE.runId} title={(id) => ({ draft: "Draft reply", reply: "Write the reply" })[id] ?? id} />);

  it("is one tree with one tab stop, a row per step, call and wait, nested by level", () => {
    expect(html).toContain('role="tree"');
    expect(html.match(/role="treeitem"/g)).toHaveLength(5);
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    expect(html.match(/aria-level="2"/g)).toHaveLength(2);
  });

  it("hatches the person's wait and says what hatching means; the header line is wall-clock with agent and waiting apart", () => {
    expect(html).toContain('data-hatched="true"');
    expect(html).toContain("Hatched bars are time a person took; they are not agent time.");
    expect(html).toContain("5.8 s wall-clock · agent 1.7 s · waiting for you 4.1 s · 1 model call · 1 tool call · 210 tokens · $0.0007");
  });

  it("says no run id and no file path", () => {
    const text = html.replace(/<[^>]+>/g, " ");
    expect(text).not.toMatch(/workflow_run_|model_call_|step:draft|\.omega|traces\/|\.json/);
  });

  it("draws each word of a row's name and times as one box that stays whole, so a line breaks only at a space (STUDIO-R12)", () => {
    // Every row's name and times are drawn as words: no text sits loose in a name or a times line.
    expect(html.match(/class="trace-name"/g)).toHaveLength(5);
    expect(html.match(/class="trace-meta"/g)).toHaveLength(5);
    expect(html).not.toMatch(/class="trace-(name|meta)">[^<]/);
    const markup = renderToStaticMarkup(<Words text={'read_verdict(review: "{\\"verdict\\":\\"approved\\"…, draft: "Draft v2")  · Done'} />);
    const boxes = [...markup.matchAll(/<span class="trace-word">([^<]*)<\/span>/g)].map((match) => match[1]!.replaceAll("&quot;", '"'));
    expect(boxes).toEqual(["read_verdict(review:", '"{\\"verdict\\":\\"approved\\"…,', "draft:", '"Draft', 'v2")', "·", "Done"]);
    expect(markup.replace(/<span class="trace-word">[^<]*<\/span>/g, ""), "only spaces between the boxes").toMatch(/^\s+$/);
  });
});

describe("a trace row opened in place", () => {
  it("a failed step: its error in place, its input whole, its offset and time, its tokens, and not priced with why", () => {
    const html = wrap(<TraceDetails node={STEP} tree={TREE} actions={{ openStep: () => undefined }} />);
    expect(html).toContain("The model answered with no JSON object");
    expect(html).toContain("My order A-1001 never arrived");
    expect(html).toContain("+0.4 s after the turn started");
    expect(html).toContain("175 in · 35 out · 210 tokens");
    expect(html).toContain("No price set for openrouter:google/gemini-3.5-flash");
    expect(html).toContain("No price set for openrouter:google/gemini-3.5-flash");
    expect(html).toContain("Open this step");
    expect(html).not.toContain('data-testid="trace-output"');
  });

  it("says in a step's cost why it is missing, and says it once", () => {
    const model = "openrouter:google/gemini-3.5-flash";
    const cases = [
      { reason: "no-price", status: `No price set for ${model}`, explanation: undefined },
      { reason: "no-usage", status: "not priced", explanation: `${model} reported no token counts for 1 call` }
    ] as const;
    for (const { reason, status, explanation } of cases) {
      const step = { ...STEP, cost: { ...STEP.cost, unpriced: [{ model, calls: 1, reason, pricedNow: false }] } };
      const page = document.createElement("div");
      page.innerHTML = wrap(<TraceDetails node={step} tree={TREE} actions={{ openStep: () => undefined }} />);
      const cost = Array.from(page.querySelectorAll("dt")).find((term) => term.textContent === "Cost")?.nextElementSibling;
      expect(cost?.firstChild?.nodeType).toBe(Node.TEXT_NODE);
      expect(cost?.firstChild?.textContent).toBe(status);
      expect(cost?.querySelector('[data-testid="trace-unpriced"]')?.textContent).toBe(explanation === undefined ? undefined : ` (${explanation})`);
    }
  });

  it("an agent step's output and the next step's input are the agent's run record: only what it said, never its ids or runtime fields (rules 9, 12)", () => {
    // The record an agent step returns, as the Support fixture's assist step does (S2-TRACE verdict 1).
    const record = {
      id: "run_c34b77af-1111-2222-3333-444455556666", agentId: "support-tools", sessionId: "thread_a2a186e8-1111", traceId: "trace_074475a1-1111",
      content: "I wrote ticket-42.txt with the refund note.", toolResults: [{ id: "call_write_file_1", name: "write_file", ok: true, content: { bytes: 41 } }],
      learningItems: 0, memoriesWritten: 0, usage: { inputTokens: 32, outputTokens: 9 }
    };
    const assist = { ...STEP, id: "step:assist:1", nodeId: "assist", status: "succeeded" as const, error: null, input: { note: NOTE_TEXT }, output: record };
    const exported = { ...STEP, id: "step:export:1", nodeId: "export", nodeKind: "tool", status: "succeeded" as const, error: null, input: record, output: { exported: true } };
    for (const step of [assist, exported]) {
      const html = wrap(<TraceDetails node={step} tree={TREE} actions={{ openStep: () => undefined }} />);
      expect(html).toContain("I wrote ticket-42.txt with the refund note.");
      const text = html.replace(/<[^>]+>/g, " ");
      for (const word of ["run_c34b77af", "thread_a2a186e8", "trace_074475a1", "call_write_file_1", "agentId", "sessionId", "traceId", "toolResults",
        "learningItems", "memoriesWritten", "inputTokens"]) expect(text, `${step.nodeId}: ${word}`).not.toContain(word);
    }
    // Hiding the record hides none of what the person gave: the assist step's input is the note, whole, in its section.
    const given = wrap(<TraceDetails node={assist} tree={TREE} actions={{}} />);
    const input = given.slice(given.indexOf('data-testid="trace-input"'), given.indexOf('data-testid="trace-output"'));
    expect(input).toContain(NOTE_TEXT);
    expect(input).not.toContain("Nothing was recorded.");
    // What a step was given and gave back that is not a record reads as its fields; nothing at all says so.
    expect(wrap(<TraceDetails node={{ ...STEP, error: null, output: { exported: true } }} tree={TREE} actions={{}} />)).toMatch(/exported.*true/s);
    expect(wrap(<TraceDetails node={{ ...STEP, error: null, input: null, output: null }} tree={TREE} actions={{}} />))
      .toEqual(expect.stringContaining("Nothing was recorded."));
    expect(wrap(<TraceDetails node={{ ...STEP, error: null, output: { agentId: "a", content: "", learningItems: 0 } }} tree={TREE} actions={{}} />))
      .toEqual(expect.stringContaining("It returned nothing."));
    // A step without a record, as each step of a Python graph: that nothing was stored does not mean that it returned nothing.
    const unstored = wrap(<TraceDetails node={{ ...STEP, nodeKind: null, error: null, input: { claim: 7 }, output: null }} tree={TREE} actions={{}} />);
    expect(unstored).toContain("Nothing was recorded.");
    expect(unstored).not.toContain("It returned nothing.");
  });

  it("a model call: model, tokens, latency, cost with its working, what it was sent and answered, and Try this call when allowed", () => {
    const html = wrap(<TraceDetails node={MODEL} tree={TREE} actions={{ tryCall: () => undefined }} />);
    for (const words of ["vertex:gemini-3.5-flash", "175 in · 35 out tokens", "1.1 s", "$0.0007", "175 × $3.00 + 35 × $5.00", "Asked for", "lookup_order",
      "You decide how Acme", '{&quot;route&quot;: &quot;note&quot;}', "Try this call"]) expect(html).toContain(words);
    expect(wrap(<TraceDetails node={MODEL} tree={TREE} actions={{}} />)).not.toContain("Try this call");
    const off = { ...MODEL, call: { ...MODEL.call, content: null } };
    const lane = wrap(<TraceDetails node={off} tree={TREE} actions={{ tryCall: () => undefined }} />);
    expect(lane).toContain("--content-lane=off");
    expect(lane).not.toContain("Try this call");
  });

  it("joins the unknown usage and no provider bill in a local model call's cost detail", () => {
    const { price: _price, ...call } = MODEL.call;
    const local: StudioTraceModelCall = { ...MODEL, call: { ...call, usage: null, costUsd: 0 },
      tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: 0, pricedCalls: 1, unpriced: [] } };
    const html = wrap(<TraceDetails node={local} tree={TREE} actions={{}} />);
    expect(html).toMatch(/cost unknown \(no call reported tokens\)<span[^>]+> · Runs on this machine, no provider bill<\/span>/);
  });

  it("a model call made inside a child workflow offers no Try this call, and says why (its agent is the child's)", () => {
    // `research` ran a child whose agent step is `ask`: its call sits under Research's step, keeping its own node; the
    // run that made it (`childRunId`) says it is the child's.
    const research: StudioTraceStep = { ...STEP, id: "step:research:1", nodeId: "research", nodeKind: "workflow", status: "succeeded", error: null };
    const child: StudioTraceModelCall = { ...MODEL, id: "model_call_child", parentId: "step:research:1", nodeId: "ask", childRunId: "wr_child" };
    const tree: StudioTraceTree = { ...TREE, nodes: [research, child] };
    const html = wrap(<TraceDetails node={child} tree={tree} actions={{ tryCall: () => undefined }} />);
    expect(html).not.toContain('data-testid="trace-try-call"');
    expect(html).toContain("Made inside a child workflow: Try this call tries the calls of this turn&#x27;s own steps.");
    expect(html).toContain("You decide how Acme");
    expect(wrap(<TraceDetails node={MODEL} tree={TREE} actions={{ tryCall: () => undefined }} />)).not.toContain("child workflow");
    // The child's agent step named as the step that ran it (`research`): still the child's, never offered (S2-TRACE minor).
    const twin: StudioTraceModelCall = { ...child, id: "model_call_twin", nodeId: "research" };
    const twinHtml = wrap(<TraceDetails node={twin} tree={{ ...TREE, nodes: [research, twin] }} actions={{ tryCall: () => undefined }} />);
    expect(twinHtml).not.toContain('data-testid="trace-try-call"');
    expect(twinHtml).toContain("Made inside a child workflow");
  });

  it("a tool call: the whole call and its result; a wait: what was asked and decided, a person's time", () => {
    const tool = wrap(<TraceDetails node={TOOL} tree={TREE} actions={{}} />);
    expect(tool).toContain('lookup_order(order_id: &quot;A-1001&quot;)');
    expect(tool).toContain("held at depot");
    const wait = wrap(<TraceDetails node={WAIT} tree={TREE} actions={{}} actors={new Map([["i1", "local"]])} />);
    expect(wait).toContain("issue_refund");
    expect(wait).toContain("Approved by you");
    expect(wait).toContain("A person took");
  });
});

describe("the calls inside a step, under its story row", () => {
  it("says a model call and a tool call in words, folded until asked", () => {
    expect(modelRowWords(MODEL.call, 2)).toBe("Model call 2 · gemini-3.5-flash · 210 tokens · 1.1 s");
    expect(toolRowWords(TOOL.call)).toBe('lookup_order(order_id: "A-1001") → {"status":"held at depot"}');
    const { result: _result, ...unrun } = TOOL.call;
    expect(toolRowWords({ ...unrun, status: "not-run" })).toBe('lookup_order(order_id: "A-1001") · Not run');
    const calls: StudioNodeCall[] = [{ kind: "model", seq: 1, at: at(410), call: MODEL.call }, { kind: "tool", seq: 2, at: at(500), call: TOOL.call }];
    const html = renderToStaticMarkup(<StepNestedCalls calls={calls} repeated={false} openModelCall={() => undefined} />);
    expect(html).toContain("2 calls inside");
    expect(html).toContain('aria-expanded="false"');
    expect(renderToStaticMarkup(<StepNestedCalls calls={[]} repeated={false} openModelCall={() => undefined} />)).toBe("");
  });
});

describe("finding in a turn's trace", () => {
  const titles = (id: string) => ({ draft: "Draft reply", reply: "Write the reply" })[id] ?? id;
  const okTree: StudioTraceTree = { ...TREE, status: "succeeded", nodes: [{ ...STEP, status: "succeeded", error: null }, MODEL, TOOL, WAIT] };
  async function mount(tree: StudioTraceTree) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<ConnectionProvider connection={connection}><TimingBody loaded={{ state: "ready", tree }} run={undefined} runId={tree.runId} title={titles} /></ConnectionProvider>));
    return { host, done: async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); } };
  }
  const type = async (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const names = (host: HTMLElement) => [...host.querySelectorAll('[data-testid="trace-span"]')].map((row) => row.getAttribute("data-kind"));

  it("typing in Find hides non-matching rows", async () => {
    const { host, done } = await mount(TREE);
    try {
      const find = host.querySelector<HTMLInputElement>('input[type="search"]')!;
      expect(find.placeholder).toBe("Find in this turn");
      expect(names(host)).toEqual(["run", "step", "model", "tool", "wait"]);
      await type(find, "lookup");
      expect(names(host)).toEqual(["run", "step", "tool"]);
      expect(host.querySelector('[data-kind="tool"]')!.getAttribute("data-depth")).toBe("1");
      await type(find, "zzz");
      expect(names(host)).toEqual(["run"]);
      expect(host.textContent).toContain("Nothing in this turn matches");
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="trace-filter-clear"]')!.click());
      expect(names(host)).toEqual(["run", "step", "model", "tool", "wait"]);
      expect(host.textContent).not.toContain("Nothing in this turn matches");
      expect(document.activeElement, "Clear hands focus back to Find").toBe(find);
      expect(host.querySelector('[role="status"][data-testid="trace-filter-empty"]'), "the notice's live region stays mounted").not.toBeNull();
    } finally { await done(); }
  });

  it("Only problems is absent when nothing failed", async () => {
    const quiet = await mount(okTree);
    try {
      expect(quiet.host.querySelector('input[type="search"]')).not.toBeNull();
      expect(quiet.host.textContent).not.toContain("Only problems");
    } finally { await quiet.done(); }
    const bad = await mount(TREE);
    try {
      const toggle = [...bad.host.querySelectorAll("button, input[type=checkbox]")].find((el) => el.closest("label")?.textContent === "Only problems" || el.textContent === "Only problems")!;
      expect(toggle).toBeDefined();
      expect((toggle as HTMLButtonElement).disabled).toBe(false);
      await act(async () => (toggle as HTMLElement).click());
      expect(names(bad.host)).toEqual(["run", "step"]);
    } finally { await bad.done(); }
  });
});
