// @vitest-environment jsdom
// A model with no price says so ("No price set for <model>"), never "$0.00" or "not priced", with the way to set one where the cost is
// shown (the run line, the call); a price edit refused 403 keeps the old value and names the permission and who grants it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioModelPrice, StudioPriceTable, StudioTraceModelCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { TraceDetails } from "./TraceDetails.js";
import { RunLineView } from "../story/RunLineView.js";
import { costWords } from "../story/run-line.js";

const f = vi.hoisted(() => ({ table: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = {
    send: async (method: string) => {
      if (method !== "GET") throw new (await import("@omega/studio-protocol/client")).StudioClientError(403, "forbidden", "prices are read-only here");
      return f.table;
    }
  };
  const connection = { get info() { return { capabilities: ["prices"] }; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  return { ...actual, useConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }),
    useOptionalConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }) };
});

const MODEL_ID = "openrouter:google/gemini-3.5-flash";
const at = (ms: number) => new Date(Date.parse("2026-10-22T10:00:00.000Z") + ms).toISOString();
const tokens = { input: 1000, output: 500, reasoning: 0, total: 1500, reportedCalls: 1 };
const UNPRICED: StudioTraceModelCall = {
  kind: "model", id: "model_call_1", parentId: null, nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: at(410), endedAt: at(1490),
  offsetMs: 410, durationMs: 1080, tokens, cost: { usd: null, pricedCalls: 0, unpriced: [{ model: MODEL_ID, calls: 1, reason: "no-price", pricedNow: false }] },
  call: { callId: "model_call_1", model: MODEL_ID, turn: 0, startedAt: at(410), durationMs: 1080, usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
    costUsd: null, toolCalls: [], content: null }
};
const tree = (node: StudioTraceModelCall): StudioTraceTree => ({
  runId: "workflow_run_0123456789abcdef", status: "succeeded", live: false, contentLane: "off", throughSeq: 9, startedAt: at(0), endedAt: at(1500),
  wallMs: 1500, agentMs: 1500, humanWaitMs: 0, idleMs: 0, modelCalls: 1, toolCalls: 0, tokens, cost: node.cost, nodes: [node]
});
const mine: StudioModelPrice = { model: MODEL_ID, inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5, source: "you", asOf: "2026-11-19T10:00:00.000Z", url: null };
const table = (...prices: StudioModelPrice[]): StudioPriceTable => ({ prices, file: ".omega/studio/prices.json", problem: null });

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (page: HTMLElement, words: string) => [...page.querySelectorAll("button")].find((item) => item.textContent === words);
function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
async function render(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
  await settle();
  return host;
}

describe("finding 1: a model with no price", () => {
  it("the run line's cost says No price set for <model>, not a dollar sign with a dash", () => {
    const words = costWords({ usd: null, pricedCalls: 0, unpriced: [{ model: MODEL_ID, calls: 1, reason: "no-price", pricedNow: false }] }, 1);
    expect(words?.text).toBe(`No price set for ${MODEL_ID}`);
  });

  it("a call's cost says No price set for <model> and offers to set one", async () => {
    f.table = table();
    const page = await render(<TraceDetails node={UNPRICED} tree={tree(UNPRICED)} actions={{ refresh: vi.fn() }} />);
    expect(page.querySelector('[data-testid="trace-cost"]')?.textContent).toContain(`No price set for ${MODEL_ID}`);
    expect(page.querySelector('[data-testid="trace-cost"]')?.textContent).not.toMatch(/\$0\.00|not priced/);
    expect(button(page, "Set a price")).toBeDefined();
  });

  it("the run line offers Set a price for the unpriced model", async () => {
    f.table = table();
    const line = { status: "succeeded", word: "Done", parts: ["1 model call", "1,500 tokens", `No price set for ${MODEL_ID}`], costHint: undefined, unpricedModels: [MODEL_ID] } as never;
    const page = await render(<RunLineView line={line} selected={false} />);
    expect(page.textContent).toContain(`No price set for ${MODEL_ID}`);
    expect(button(page, "Set a price")).toBeDefined();
  });

  it("a refused edit keeps the old value and says it in plain words and who grants it", async () => {
    f.table = table();
    const page = await render(<TraceDetails node={UNPRICED} tree={tree(UNPRICED)} actions={{ refresh: vi.fn() }} />);
    await act(async () => { button(page, "Set a price")!.click(); });
    const inputs = page.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]");
    await act(async () => { type(inputs[0]!, "0.3"); type(inputs[1]!, "2.5"); });
    await act(async () => { button(page, "Save price")!.click(); });
    await settle();
    const line = page.querySelector('[data-testid="model-price-line"]')?.textContent ?? "";
    expect(line).toContain("permission to edit prices");
    expect(line).toMatch(/project admin/i);
    expect(line).toContain("nothing was saved");
    expect(page.textContent).not.toContain("Saved your price");
  });

  it("a refused removal keeps the price shown and says it in plain words", async () => {
    f.table = table(mine);
    const page = await render(<TraceDetails node={{ ...UNPRICED, cost: { usd: 0.0006, pricedCalls: 1, unpriced: [] }, call: { ...UNPRICED.call, costUsd: 0.0006, price: { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 } } }}
      tree={tree(UNPRICED)} actions={{ refresh: vi.fn() }} />);
    await act(async () => { button(page, "Remove this price")!.click(); });
    await settle();
    expect(page.textContent).toContain("Your price: $0.30 in");
    expect(page.querySelector('[data-testid="model-price-line"]')?.textContent).toContain("permission to edit prices");
  });
});
