// @vitest-environment jsdom
// "Set a price" is offered on every model, also one Studio already prices: the model rows of a call's details and the Add-a-model
// sheet. A model with a built-in price says which price applies and still offers the person's own. Deterministic component
// interactions with a mocked connection; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioModelPrice, StudioPriceTable, StudioTraceModelCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { ModelPrice } from "./ModelPrice.js";
import { TraceDetails } from "./TraceDetails.js";

const f = vi.hoisted(() => ({ table: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = { send: async (method: string) => { if (method !== "GET") throw new Error("not under test"); return f.table; } };
  const connection = { get info() { return { capabilities: ["prices"] }; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  return { ...actual, useConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }),
    useOptionalConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }) };
});

const MODEL = "openai:gpt-4o-mini";
const at = (ms: number) => new Date(Date.parse("2026-10-22T10:00:00.000Z") + ms).toISOString();
const tokens = { input: 175, output: 35, reasoning: 0, total: 210, reportedCalls: 1 };
const PRICED: StudioTraceModelCall = {
  kind: "model", id: "model_call_1", parentId: null, nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: at(410), endedAt: at(1490),
  offsetMs: 410, durationMs: 1080, tokens, cost: { usd: 0.0001, pricedCalls: 1, unpriced: [] },
  call: { callId: "model_call_1", model: MODEL, turn: 0, startedAt: at(410), durationMs: 1080, usage: { inputTokens: 175, outputTokens: 35, totalTokens: 210 },
    costUsd: 0.0001, toolCalls: [], content: null }
};
const tree = (node: StudioTraceModelCall): StudioTraceTree => ({
  runId: "workflow_run_0123456789abcdef", status: "succeeded", live: false, contentLane: "off", throughSeq: 9, startedAt: at(0), endedAt: at(1500),
  wallMs: 1500, agentMs: 1500, humanWaitMs: 0, idleMs: 0, modelCalls: 1, toolCalls: 0, tokens, cost: node.cost, nodes: [node]
});
const builtIn: StudioModelPrice = { model: MODEL, inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6, source: "built-in", asOf: "2026-10-01", url: "https://example.test/pricing" };
const table = (...prices: StudioModelPrice[]): StudioPriceTable => ({ prices, file: ".omega/studio/prices.json", problem: null });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (page: HTMLElement, words: string) => [...page.querySelectorAll("button")].find((item) => item.textContent === words);
async function show(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
  await settle();
  return host;
}

describe("Set a price on a model Studio already prices", () => {
  it("a call's details offer Set a price on a model with a built-in price, and say which price applies", async () => {
    f.table = table(builtIn);
    const page = await show(<TraceDetails node={PRICED} tree={tree(PRICED)} actions={{ refresh: vi.fn() }} />);
    expect(button(page, "Set a price")).toBeDefined();
    expect(page.querySelector('[data-testid="model-price"]')?.textContent).toMatch(/Studio's price/);
    expect(button(page, "Remove this price")).toBeUndefined();
  });

  it("the Add-a-model sheet offers Set a price on a model with a built-in price", async () => {
    f.table = table(builtIn);
    const page = await show(<ModelPrice model={MODEL} unpriced say offer refresh={undefined} />);
    expect(button(page, "Set a price")).toBeDefined();
    expect(page.querySelector('[data-testid="model-price"]')?.textContent).toMatch(/Studio's price/);
  });

  it("a model with no price still reads 'No price set' and offers Set a price (unchanged)", async () => {
    f.table = table();
    const page = await show(<ModelPrice model={MODEL} unpriced say offer refresh={undefined} />);
    expect(page.querySelector('[data-testid="model-price-none"]')).not.toBeNull();
    expect(button(page, "Set a price")).toBeDefined();
  });
});
