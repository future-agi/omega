// @vitest-environment jsdom
// Try this call for a caller whose list (info.caller.may) leaves out "calls:try" (an operator's ability): off up front where the server
// named a list, with "Only the server operator can try a call" in the refused-note look, and a click opens nothing; live for the
// operator and where no list was named. A 403 still met keeps the panel, saying the refusal in the same look with a way back.
// Deterministic DOM interactions; provider calls are mocked; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCallTryRequest, type StudioModelCall, type StudioTraceModelCall } from "@omega/studio-protocol/client";
import { startingRun } from "../run/run-model.js";
import { TryCallButton } from "./TryCallButton.js";
import { TryCallView, type TryCallViewProps } from "./TryCallView.js";
import { useTryStart } from "./useTryStart.js";

const fixture = vi.hoisted(() => ({ send: vi.fn(), start: vi.fn(), may: undefined as readonly string[] | undefined }));
const connection = vi.hoisted(() => ({
  call: <T,>(request: (api: unknown) => T): T => request({}),
  get info() { return (fixture.may === undefined ? {} : { caller: { name: "Vera Viewer", kind: "user", may: fixture.may } }) as never; }
}));
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  getPrices: async () => ({ prices: [] }),
  getRunCallTry: () => fixture.start(),
  tryRunCall: (_api: unknown, runId: string, callId: string, request: StudioCallTryRequest) => fixture.send(runId, callId, request)
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection }), useOptionalConnection: () => ({ connection }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({}) }));
vi.mock("./useTrySettings.js", () => ({ useTrySettings: () => ({ plan: { state: "none", why: "No rerun in this fixture" }, busy: false }) }));
vi.mock("../story/step-rows.js", () => ({ nodeTitle: (_graph: unknown, id: string) => id }));
vi.mock("../render/SafeText.js", () => ({ SafeText: ({ value }: { value: string }) => <div>{value}</div> }));

const OPERATOR_ONLY = "Only the server operator can try a call";
const recorded: StudioModelCall = {
  callId: "call-a", model: "synthetic-model", turn: 1, startedAt: "2026-01-01T00:00:00.000Z", durationMs: 100, usage: null, costUsd: null, toolCalls: [],
  content: { promptSource: "transcript", response: "Original answer", prompt: [{ role: "system", content: "Be helpful" }, { role: "user", content: "Final question" }] }
};
const traced: StudioTraceModelCall = {
  id: recorded.callId, kind: "model", nodeId: "answer", parentId: null, occurrence: 1, status: "succeeded", startedAt: recorded.startedAt, endedAt: recorded.startedAt,
  durationMs: 100, offsetMs: 0, call: recorded, tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
};
const props: TryCallViewProps = {
  run: startingRun("run"), entryId: "entry", agent: "Agent", nodeId: "answer", stepName: "Answer", calls: [traced], index: 0, pick: () => undefined, close: () => undefined,
  openRun: undefined, graph: undefined, settable: true,
  start: { runId: "run", callId: recorded.callId, nodeId: "answer", model: recorded.model, temperature: null, tools: [], allowedTools: [], setting: { preset: null, config: {}, rebuilt: false } }
};
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.send.mockReset().mockRejectedValue(new StudioClientError(403, "forbidden", "Tries are for the operator"));
  fixture.start.mockReset().mockRejectedValue(new StudioClientError(403, "forbidden", "Tries are for the operator"));
  fixture.may = undefined;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const button = () => host.querySelector<HTMLButtonElement>('[data-testid="step-view-try-call"]')!;

describe("Try this call follows the caller's list", () => {
  it("is off for a caller whose role may not try calls, with the operator's reason in the refused-note look, and a click opens nothing", async () => {
    const onTry = vi.fn();
    await act(async () => root.render(<TryCallButton onTry={onTry} refused={OPERATOR_ONLY} />));
    expect(button().disabled).toBe(true);
    expect(host.querySelector(".refused-note")?.textContent).toBe(OPERATOR_ONLY);
    await act(async () => button().click());
    expect(onTry).not.toHaveBeenCalled();
  });
  it("is live for the operator, with no reason", async () => {
    const onTry = vi.fn();
    await act(async () => root.render(<TryCallButton onTry={onTry} refused={null} />));
    expect(button().disabled).toBe(false);
    expect(host.querySelector(".refused-note")).toBeNull();
    await act(async () => button().click());
    expect(onTry).toHaveBeenCalledOnce();
  });
  it("a 403 on Run keeps the panel and its way back, saying the refusal in the refused-note look, not a red problem line", async () => {
    fixture.may = ["calls:try"];
    await act(async () => root.render(<TryCallView {...props} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="try-call-run"]')!.click());
    expect(host.querySelector('[data-testid="try-call"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="try-call-back"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="try-call-problem"]')).toBeNull();
    expect(host.querySelector(".refused-note")?.textContent).toBe(`${OPERATOR_ONLY}. Tries are for the operator.`);
  });
  it("a 403 reading the call's starting point is a refusal in the role's words, which the step view says beside Try this call", async () => {
    fixture.may = [];
    let seen: ReturnType<typeof useTryStart> | undefined;
    function Probe(): null { seen = useTryStart("run", "call-a"); return null; }
    await act(async () => root.render(<Probe />));
    expect(seen).toMatchObject({ state: "failed", refusal: OPERATOR_ONLY });
  });
});
