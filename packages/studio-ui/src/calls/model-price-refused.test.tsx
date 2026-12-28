// @vitest-environment jsdom
// A custom price edit refused 403 (omega serve, a caller without permission to edit prices): the line says in words that editing prices
// needs the operator's permission, the old value stays, and nothing looks saved.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioModelPrice, type StudioPriceTable, type StudioTraceModelCall, type StudioTraceTree } from "@omega/studio-protocol/client";
import { TraceDetails } from "./TraceDetails.js";

const f = vi.hoisted(() => ({ sent: [] as string[], table: undefined as unknown, refuse: true }));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = {
    send: async (method: string, path: string) => {
      f.sent.push(`${method} ${path}`);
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
const tokens = { input: 175, output: 35, reasoning: 0, total: 210, reportedCalls: 1 };
const UNPRICED: StudioTraceModelCall = {
  kind: "model", id: "model_call_1", parentId: null, nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: at(410), endedAt: at(1490),
  offsetMs: 410, durationMs: 1080, tokens, cost: { usd: null, pricedCalls: 0, unpriced: [{ model: MODEL_ID, calls: 1, reason: "no-price", pricedNow: false }] },
  call: { callId: "model_call_1", model: MODEL_ID, turn: 0, startedAt: at(410), durationMs: 1080, usage: { inputTokens: 175, outputTokens: 35, totalTokens: 210 },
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
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; f.sent = []; });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (page: HTMLElement, words: string) => [...page.querySelectorAll("button")].find((item) => item.textContent === words);
function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
async function show(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<TraceDetails node={UNPRICED} tree={tree(UNPRICED)} actions={{ refresh: vi.fn() }} />));
  await settle();
  return host;
}
void StudioClientError;

describe("a price edit refused 403", () => {
  it("setting a price: says editing prices needs the operator's permission, saves nothing, offers no 'Try again'", async () => {
    f.table = table();
    const page = await show();
    await act(async () => { button(page, "Set a price")!.click(); });
    const inputs = page.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]");
    await act(async () => { type(inputs[0]!, "0.3"); type(inputs[1]!, "2.5"); });
    await act(async () => { button(page, "Save price")!.click(); });
    await settle();
    const line = page.querySelector('[data-testid="model-price-line"]');
    expect(line?.textContent).toContain("Prices are read-only here.");
    expect(line?.textContent).toContain("Changing prices needs permission to edit prices");
    expect(line?.textContent).toContain("nothing was saved");
    expect(line?.textContent).not.toContain("Try again");
    expect(line?.getAttribute("role")).toBe("alert");
    expect(page.textContent).not.toContain("Saved your price");
    expect(button(page, "Remove this price")).toBeUndefined();
  });

  it("removing a price: keeps the price shown and says why", async () => {
    f.table = table(mine);
    const page = await show();
    await act(async () => { button(page, "Remove this price")!.click(); });
    await settle();
    expect(page.textContent).toContain("Your price: ");
    expect(button(page, "Remove this price")).toBeDefined();
    const line = page.querySelector('[data-testid="model-price-line"]');
    expect(line?.textContent).toContain("Changing prices needs permission to edit prices");
    expect(line?.textContent).toContain("your price is unchanged");
    expect(page.textContent).not.toContain("Removed your price");
  });
});
