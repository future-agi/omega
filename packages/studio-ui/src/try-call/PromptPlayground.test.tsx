// @vitest-environment jsdom
// Deterministic DOM interactions for Prompt Playground & Version Diff; provider calls are mocked.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCallTryRequest, type StudioCallTryResult, type StudioModelCall, type StudioTraceModelCall } from "@omega/studio-protocol/client";
import { startingRun } from "../run/run-model.js";
import { TryCallView, type TryCallViewProps } from "./TryCallView.js";
import { PromptPlayground } from "./PromptPlayground.js";
import { startingEdits, tryOrigin } from "./try-request.js";
import { buildPromptSnapshotJson } from "./prompt-playground.js";

const fixture = vi.hoisted(() => ({
  send: vi.fn(),
  may: undefined as readonly string[] | undefined,
  connection: {
    call: <T,>(request: (api: unknown) => T): T => request({}),
    get info() {
      return (fixture.may === undefined ? {} : { caller: { name: "Viewer", kind: "user", may: fixture.may } }) as never;
    }
  }
}));

vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...await original<typeof import("@omega/studio-protocol/client")>(),
  getPrices: async () => ({ prices: [{ model: "openrouter:google/gemini-3.5-pro" }] }),
  tryRunCall: (_api: unknown, runId: string, callId: string, request: StudioCallTryRequest) => fixture.send(runId, callId, request)
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: fixture.connection }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({}) }));
vi.mock("./useTrySettings.js", () => ({ useTrySettings: () => ({ plan: { state: "none", why: "No rerun in fixture" }, busy: false }) }));
vi.mock("../story/step-rows.js", () => ({ nodeTitle: (_graph: unknown, id: string) => id }));
vi.mock("../render/SafeText.js", () => ({ SafeText: ({ value }: { value: string }) => <pre>{value}</pre> }));

const recorded: StudioModelCall = {
  callId: "call-1",
  model: "openrouter:google/gemini-3.5-flash",
  turn: 1,
  startedAt: "2026-06-01T10:00:00.000Z",
  durationMs: 600,
  usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
  costUsd: 0.0004,
  toolCalls: [],
  content: {
    promptSource: "transcript",
    response: "Recorded reply",
    prompt: [
      { role: "system", content: "Help {{customer}} clearly." },
      { role: "user", content: "Where is order {{order_id}}?" }
    ]
  }
};

const traceCall: StudioTraceModelCall = {
  id: recorded.callId,
  kind: "model",
  nodeId: "answer",
  parentId: null,
  occurrence: 1,
  status: "succeeded",
  startedAt: recorded.startedAt,
  endedAt: recorded.startedAt,
  durationMs: 600,
  offsetMs: 0,
  call: recorded,
  tokens: { input: 80, output: 20, reasoning: 0, total: 100, reportedCalls: 1 },
  cost: { usd: 0.0004, pricedCalls: 1, unpriced: [] }
};

const tryViewProps: TryCallViewProps = {
  run: startingRun("run-1"),
  entryId: "entry",
  agent: "Support",
  nodeId: "answer",
  stepName: "Answer",
  calls: [traceCall],
  index: 0,
  pick: () => undefined,
  close: () => undefined,
  openRun: undefined,
  graph: undefined,
  settable: true,
  start: {
    runId: "run-1",
    callId: recorded.callId,
    nodeId: "answer",
    model: recorded.model,
    temperature: null,
    tools: ["lookup_order"],
    allowedTools: ["lookup_order", "issue_refund"],
    setting: { preset: null, config: {}, rebuilt: false }
  }
};

function makeResult(overrides: Partial<StudioCallTryResult> = {}): StudioCallTryResult {
  return {
    runId: "run-1",
    callId: recorded.callId,
    nodeId: "answer",
    model: recorded.model,
    temperature: null,
    tools: ["lookup_order"],
    messages: 2,
    changed: ["messages"],
    startedAt: "2026-06-01T10:01:00.000Z",
    durationMs: 500,
    usage: { inputTokens: 90, outputTokens: 45, totalTokens: 135 },
    costUsd: 0.0008,
    reply: "Reply text",
    plannedToolCalls: [],
    ...overrides
  };
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.send.mockReset().mockResolvedValue(makeResult());
  fixture.may = undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setInput(selector: string, value: string): Promise<void> {
  const element = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  expect(element, `field ${selector}`).not.toBeNull();
  await act(async () => {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(selector: string): Promise<void> {
  const element = host.querySelector<HTMLButtonElement>(selector);
  expect(element, `button ${selector}`).not.toBeNull();
  await act(async () => {
    element!.click();
  });
}

async function renderPlayground(): Promise<void> {
  const origin = tryOrigin(recorded, { temperature: null, tools: ["lookup_order"], allowedTools: ["lookup_order", "issue_refund"] });
  await act(async () => {
    root.render(
      <PromptPlayground
        runId="run-1"
        callId={recorded.callId}
        nodeId="answer"
        stepName="Answer"
        origin={origin}
        initialEdits={startingEdits(origin)}
        models={[recorded.model, "openrouter:google/gemini-3.5-pro"]}
      />
    );
  });
}

describe("TryCallView Playground toggle", () => {
  it("toggles cleanly from Try call into lazy-loaded Prompt Playground and back without breaking TryCallView", async () => {
    await act(async () => root.render(<TryCallView {...tryViewProps} />));
    expect(host.querySelector('[data-testid="try-call-title"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="prompt-playground"]')).toBeNull();

    await click('[data-testid="try-call-mode-playground"]');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(host.querySelector('[data-testid="prompt-playground"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="try-call-title"]')).toBeNull();

    await click('[data-testid="try-call-mode-try"]');
    expect(host.querySelector('[data-testid="try-call-title"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="prompt-playground"]')).toBeNull();
  });
});

describe("PromptPlayground variables, overrides, and execution", () => {
  it("auto-extracts {{var}} placeholders, interpolates values, and validates/applies overrides without sending maxTokens on wire", async () => {
    await renderPlayground();
    expect(host.querySelector('[data-testid="playground-var-customer"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="playground-var-order_id"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="playground-missing-vars"]')?.textContent).toContain("customer");

    await setInput('[data-testid="playground-var-customer"]', "Ada");
    await setInput('[data-testid="playground-var-order_id"]', "A-1001");
    expect(host.querySelector('[data-testid="playground-missing-vars"]')).toBeNull();

    // Invalid maxTokens blocks execution and displays an alert.
    await setInput('[data-testid="playground-max-tokens"]', "0");
    expect(host.querySelector('[data-testid="playground-override-problem"]')?.textContent).toContain("maxTokens");
    await click('[data-testid="playground-run-a"]');
    expect(fixture.send).not.toHaveBeenCalled();

    // Valid overrides send only supported StudioCallTryRequest fields and display output budget note.
    await setInput('[data-testid="playground-model"]', "openrouter:google/gemini-3.5-pro");
    await setInput('[data-testid="playground-temperature"]', "0.5");
    await setInput('[data-testid="playground-max-tokens"]', "30");
    expect(host.querySelector('[data-testid="playground-override-problem"]')).toBeNull();
    // It is no limit: the request below has no such field, and the page says so.
    expect(host.querySelector('[data-testid="playground-max-tokens-note"]')?.textContent).toBe("The model is not told: the answer's length is only compared with 30 afterwards.");

    await click('[data-testid="playground-run-a"]');
    expect(fixture.send).toHaveBeenCalledTimes(1);
    const sentRequest = fixture.send.mock.calls[0]![2] as Record<string, unknown>;
    expect(sentRequest).toEqual({
      model: "openrouter:google/gemini-3.5-pro",
      temperature: 0.5,
      messages: [
        { role: "system", content: "Help Ada clearly." },
        { role: "user", content: "Where is order A-1001?" }
      ]
    });
    expect("maxTokens" in sentRequest).toBe(false);
    expect(host.querySelector('[data-testid="playground-budget-a"]')?.textContent).toContain("exceeds 30 maxTokens target");
  });

  it("sends nothing while a variable has no value: Run names it and puts the cursor there, and the braces go only when asked for", async () => {
    await renderPlayground();
    await setInput('[data-testid="playground-var-order_id"]', "A-1001");
    await click('[data-testid="playground-run-a"]');
    expect(fixture.send).not.toHaveBeenCalled();
    const said = () => host.querySelector('[data-testid="playground-unset"]')?.textContent;
    expect(said()).toContain("Nothing was sent: give customer a value first.");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("playground-var-customer");

    await setInput('[data-testid="playground-var-customer"]', "Ada");
    expect(said()).toBeUndefined();
    await click('[data-testid="playground-run-a"]');
    expect((fixture.send.mock.calls[0]![2] as StudioCallTryRequest).messages![0]!.content).toBe("Help Ada clearly.");

    // A value that was typed and taken away again is missing too, and its braces stay when the prompt is sent as it is written.
    await setInput('[data-testid="playground-var-customer"]', "");
    await click('[data-testid="playground-run-a"]');
    expect(fixture.send).toHaveBeenCalledTimes(1);
    await click('[data-testid="playground-run-as-written"]');
    expect(fixture.send).toHaveBeenCalledTimes(2);
    expect((fixture.send.mock.calls[1]![2] as StudioCallTryRequest).messages![0]!.content).toBe("Help {{customer}} clearly.");
    expect(said()).toBeUndefined();
  });

  it("in A/B looks only at the prompts it is about to run", async () => {
    await renderPlayground();
    await click('[data-testid="playground-mode-ab"]');
    await setInput('[data-testid="playground-a-system"]', "Be kind.");
    await setInput('[data-testid="playground-a-user"]', "Where is my order?");
    await click('[data-testid="playground-run-both"]');
    expect(fixture.send).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="playground-unset"]')?.textContent).toContain("give customer, order_id a value first");
    await click('[data-testid="playground-run-a"]');
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="playground-unset"]')).toBeNull();
  });

  it("shows 403 refusals in the refused-note look", async () => {
    fixture.may = ["calls:try"];
    fixture.send.mockRejectedValue(new StudioClientError(403, "forbidden", "Tries are operator-only"));
    await renderPlayground();
    await setInput('[data-testid="playground-var-customer"]', "Ada");
    await setInput('[data-testid="playground-var-order_id"]', "A-1001");
    await click('[data-testid="playground-run-a"]');
    expect(host.querySelector('[data-testid="playground-refused-a"]')?.textContent).toContain("Only the server operator can try a call");
  });
});

describe("PromptPlayground A/B mode, line diff, and side-by-side comparison", () => {
  it("renders deterministic line-by-line diff between Prompt A and Prompt B and compares A & B outputs side-by-side", async () => {
    fixture.send
      .mockResolvedValueOnce(makeResult({
        durationMs: 1100,
        usage: { inputTokens: 100, outputTokens: 60, totalTokens: 160 },
        costUsd: 0.002,
        reply: "Answer A line 1",
        plannedToolCalls: [{ id: "t1", name: "lookup_order", arguments: { order_id: "A-1001" } }]
      }))
      .mockResolvedValueOnce(makeResult({
        durationMs: 700,
        usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
        costUsd: 0.001,
        reply: "Answer B line 1\nAnswer B line 2",
        plannedToolCalls: []
      }));

    await renderPlayground();
    await click('[data-testid="playground-mode-ab"]');
    expect(host.querySelector('[data-testid="playground-diff-summary"]')?.textContent).toContain("identical");

    await setInput('[data-testid="playground-b-system"]', "Help {{customer}} concisely.\nInclude tracking number.");
    expect(host.querySelector('[data-testid="playground-diff-summary"]')?.textContent).toContain("System: +2 / -1");
    const systemDiff = host.querySelector('[data-testid="playground-diff-system"]');
    expect(systemDiff).not.toBeNull();
    expect(systemDiff?.querySelectorAll('[data-kind="removed"]')).toHaveLength(1);
    expect(systemDiff?.querySelectorAll('[data-kind="added"]')).toHaveLength(2);

    await setInput('[data-testid="playground-var-customer"]', "Ada");
    await setInput('[data-testid="playground-var-order_id"]', "A-1001");
    await click('[data-testid="playground-run-both"]');
    await act(async () => { await Promise.resolve(); });

    expect(fixture.send).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="playground-output-a"]')?.textContent).toContain("Answer A line 1");
    expect(host.querySelector('[data-testid="playground-output-a-planned"]')?.textContent).toContain("lookup_order");
    expect(host.querySelector('[data-testid="playground-output-b"]')?.textContent).toContain("Answer B line 2");
    const comparison = host.querySelector('[data-testid="playground-comparison"]')?.textContent ?? "";
    expect(comparison).toContain("-0.4 s vs A");
    expect(comparison).toContain("-30 tokens vs A");
    expect(comparison).toContain("-$0.001 vs A");
    expect(comparison).toContain("reply diff +2 / -1 lines");
  });
});

describe("PromptPlayground snapshot export and import", () => {
  it("copies JSON snapshot, downloads JSON file, and imports a valid snapshot while rejecting invalid JSON", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const hadCreate = Object.hasOwn(URL, "createObjectURL");
    const origCreate = URL.createObjectURL;
    const hadRevoke = Object.hasOwn(URL, "revokeObjectURL");
    const origRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => "blob:mock-snapshot");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    try {
      await renderPlayground();
      await setInput('[data-testid="playground-var-customer"]', "Ada");
      await setInput('[data-testid="playground-max-tokens"]', "200");

      await click('[data-testid="playground-copy-json"]');
      expect(writeText).toHaveBeenCalledOnce();
      const copied = JSON.parse(writeText.mock.calls[0]![0] as string) as Record<string, unknown>;
      expect(copied.schema).toBe("omega.prompt-playground/v1");
      expect(copied.overrides).toEqual({ model: recorded.model, temperature: "", maxTokens: "200" });
      expect(copied.variables).toEqual({ customer: "Ada" });

      await click('[data-testid="playground-download-json"]');
      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(clickSpy).toHaveBeenCalledOnce();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-snapshot");

      // Open import box, test invalid JSON first, then load a valid A/B snapshot.
      await click('[data-testid="playground-import-toggle"]');
      await setInput('[data-testid="playground-import-input"]', "{invalid");
      await click('[data-testid="playground-import-apply"]');
      expect(host.querySelector('[data-testid="playground-import-problem"]')?.textContent).toContain("valid JSON");

      const snapshotJson = buildPromptSnapshotJson({
        source: { runId: "run-1", callId: "call-1", nodeId: "answer" },
        mode: "ab",
        overrides: { model: "openrouter:google/gemini-3.5-pro", temperature: "0.2", maxTokens: "350" },
        variables: { region: "EU" },
        variantA: { label: "Prompt A", system: "Imported A {{region}}", user: "Q A" },
        variantB: { label: "Prompt B", system: "Imported B {{region}}", user: "Q B" }
      });
      await setInput('[data-testid="playground-import-input"]', snapshotJson);
      await click('[data-testid="playground-import-apply"]');

      expect(host.querySelector('[data-testid="playground-snapshot-status"]')?.textContent).toContain("Loaded prompt snapshot");
      expect(host.querySelector<HTMLInputElement>('[data-testid="playground-model"]')?.value).toBe("openrouter:google/gemini-3.5-pro");
      expect(host.querySelector<HTMLInputElement>('[data-testid="playground-max-tokens"]')?.value).toBe("350");
      expect(host.querySelector<HTMLTextAreaElement>('[data-testid="playground-a-system"]')?.value).toBe("Imported A {{region}}");
      expect(host.querySelector<HTMLTextAreaElement>('[data-testid="playground-b-system"]')?.value).toBe("Imported B {{region}}");
      expect(host.querySelector<HTMLInputElement>('[data-testid="playground-var-region"]')?.value).toBe("EU");
    } finally {
      if (hadCreate) Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: origCreate });
      else delete (URL as unknown as Record<string, unknown>).createObjectURL;
      if (hadRevoke) Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: origRevoke });
      else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    }
  });
});
