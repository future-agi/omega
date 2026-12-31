// @vitest-environment jsdom
// A model call's price, from its row in the trace (TraceDetails.tsx): where Studio says a call is not priced because
// its model has no price on this machine, "Set a price" takes an input and an output rate per million tokens and sends
// them (PUT /studio/v1/prices/{model}); a price you set offers "Remove this price" (DELETE). The trace is read again
// after either, so its totals follow. Neither shows when the server does not serve `prices` or the view is read-only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioModelPrice, StudioPriceTable, StudioTraceModelCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { parseRate } from "./ModelPrice.js";
import { TraceDetails, type TraceActions } from "./TraceDetails.js";

const f = vi.hoisted(() => ({
  capabilities: ["prices"] as string[],
  sent: [] as Array<{ method: string; path: string; body: unknown }>,
  answer: (_method: string, _path: string, _body: unknown): unknown => undefined
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = { send: async (method: string, path: string, body?: unknown) => { f.sent.push({ method, path, body }); return f.answer(method, path, body); } };
  const connection = { get info() { return { capabilities: f.capabilities }; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  return { ...actual, useConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }),
    useOptionalConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }) };
});

const MODEL_ID = "openrouter:google/gemini-3.5-flash";
const PATH = `/studio/v1/prices/${encodeURIComponent(MODEL_ID)}`;
const at = (ms: number) => new Date(Date.parse("2026-10-22T10:00:00.000Z") + ms).toISOString();
const tokens = { input: 175, output: 35, reasoning: 0, total: 210, reportedCalls: 1 };
const UNPRICED: StudioTraceModelCall = {
  kind: "model", id: "model_call_1", parentId: null, nodeId: "draft", occurrence: 1, status: "succeeded", startedAt: at(410), endedAt: at(1490),
  offsetMs: 410, durationMs: 1080, tokens, cost: { usd: null, pricedCalls: 0, unpriced: [{ model: MODEL_ID, calls: 1, reason: "no-price", pricedNow: false }] },
  call: { callId: "model_call_1", model: MODEL_ID, turn: 0, startedAt: at(410), durationMs: 1080, usage: { inputTokens: 175, outputTokens: 35, totalTokens: 210 },
    costUsd: null, toolCalls: [], content: null }
};
const PRICED: StudioTraceModelCall = {
  ...UNPRICED, cost: { usd: 0.0007, pricedCalls: 1, unpriced: [] },
  call: { ...UNPRICED.call, costUsd: 0.0007, price: { inputPerMillionUsd: 3, outputPerMillionUsd: 5 } }
};
const tree = (node: StudioTraceModelCall): StudioTraceTree => ({
  runId: "workflow_run_0123456789abcdef", status: "succeeded", live: false, contentLane: "off", throughSeq: 9, startedAt: at(0), endedAt: at(1500),
  wallMs: 1500, agentMs: 1500, humanWaitMs: 0, idleMs: 0, modelCalls: 1, toolCalls: 0, tokens, cost: node.cost, nodes: [node]
});
const row = (source: StudioModelPrice["source"]): StudioModelPrice => ({
  model: MODEL_ID, inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5, source, asOf: source === "you" ? "2026-11-19T10:00:00.000Z" : "2026-11-01",
  url: source === "you" ? null : "https://example.invalid/pricing"
});
const table = (...prices: StudioModelPrice[]): StudioPriceTable => ({ prices, file: ".omega/studio/prices.json", problem: null });

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined; host = undefined;
  f.capabilities = ["prices"]; f.sent = [];
});

async function show(node: StudioTraceModelCall, actions: TraceActions): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<TraceDetails node={node} tree={tree(node)} actions={actions} />));
  await settle();
  return host;
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (page: HTMLElement, words: string) => [...page.querySelectorAll("button")].find((item) => item.textContent === words);
const field = (page: HTMLElement, words: string) => [...page.querySelectorAll("label")].find((item) => item.textContent?.includes(words))?.querySelector("input") ?? null;
function type(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("pricing a model from its call in the trace", () => {
  it("'Set a price' posts the price and the line refreshes", async () => {
    let prices = table();
    f.answer = (method, _path, body) => {
      if (method === "PUT") prices = table({ ...row("you"), ...(body as object) });
      return prices;
    };
    const refresh = vi.fn();
    const page = await show(UNPRICED, { refresh });
    expect(page.querySelector('[data-testid="trace-cost"] dd')?.textContent).toBe(`No price set for ${MODEL_ID}`);
    await act(async () => { button(page, "Set a price")!.click(); });
    const input = field(page, "Input");
    const output = field(page, "Output");
    // A number field drops a decimal comma while it is typed ("2,5" became 25): the rates are text, with a phone's number keys.
    for (const item of [input, output]) expect([item?.type, item?.inputMode]).toEqual(["text", "decimal"]);
    await act(async () => { type(input!, "0.3"); type(output!, "2.5"); });
    await act(async () => { button(page, "Save price")!.click(); });
    await settle();
    expect(f.sent.map((item) => `${item.method} ${item.path}`)).toEqual(["GET /studio/v1/prices", `PUT ${PATH}`]);
    expect(f.sent[1]!.body).toEqual({ inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(page.textContent).toContain(`Saved your price for ${MODEL_ID}.`);
    expect(button(page, "Remove this price")).toBeDefined();
  });

  it("takes a decimal comma, and saves nothing a reader could mean two ways", async () => {
    expect(["2.5", "2,5", " 0,075 ", ",5", "0", "1000", "10,25"].map(parseRate)).toEqual([2.5, 2.5, 0.075, 0.5, 0, 1000, 10.25]);
    expect(["", ".", "-1", "1e3", "0x10", "1,000", "2,500", "1.000,5", "1,000.5", "2,5,5", "2 5", "two"].map(parseRate)).toEqual(Array(12).fill(undefined));
    f.answer = (method, _path, body) => (method === "PUT" ? table({ ...row("you"), ...(body as object) }) : table());
    const page = await show(UNPRICED, { refresh: vi.fn() });
    await act(async () => { button(page, "Set a price")!.click(); });
    const save = async (input: string, output: string) => {
      await act(async () => { type(field(page, "Input")!, input); type(field(page, "Output")!, output); });
      await act(async () => { button(page, "Save price")!.click(); });
      await settle();
    };
    await save("2,5", "1,000");
    expect(page.querySelector('[role="alert"]')?.textContent).toBe("1,000 can be read two ways. Write 1000 or 1.000.");
    await save("2,5", "ten");
    expect(page.querySelector('[role="alert"]')?.textContent).toContain("like 2.5 or 2,5.");
    expect(f.sent.filter((item) => item.method === "PUT")).toEqual([]);
    await save("2,5", "10");
    expect(f.sent.at(-1)).toEqual({ method: "PUT", path: PATH, body: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 } });
    expect(page.textContent).toContain("Your price: $2.50 in · $10.00 out");
  });

  it("'Remove this price' only on a custom price", async () => {
    f.answer = () => table(row("built-in"));
    let page = await show(PRICED, { refresh: vi.fn() });
    expect(button(page, "Remove this price")).toBeUndefined();
    // A model Studio already prices still offers the person's own price.
    expect(button(page, "Set a price")).toBeDefined();
    act(() => root?.unmount()); host?.remove(); f.sent = [];

    let prices = table(row("you"));
    f.answer = (method) => { if (method === "DELETE") prices = table(); return prices; };
    const refresh = vi.fn();
    page = await show(UNPRICED, { refresh });
    expect(page.textContent).toContain("Your price");
    await act(async () => { button(page, "Remove this price")!.click(); });
    await settle();
    expect(f.sent.map((item) => `${item.method} ${item.path}`)).toEqual(["GET /studio/v1/prices", `DELETE ${PATH}`]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(page.textContent).toContain(`Removed your price for ${MODEL_ID}.`);
    expect(button(page, "Remove this price")).toBeUndefined();
    expect(button(page, "Set a price")).toBeDefined();
  });

  it("nothing shown without the prices capability or in a read-only view", async () => {
    f.answer = () => table(row("you"));
    expect(button(await show(UNPRICED, { refresh: vi.fn() }), "Remove this price")).toBeDefined();
    act(() => root?.unmount()); host?.remove();
    f.capabilities = []; f.sent = [];
    let page = await show(UNPRICED, { refresh: vi.fn() });
    expect(f.sent).toEqual([]);
    expect(button(page, "Set a price")).toBeUndefined();
    expect(button(page, "Remove this price")).toBeUndefined();
    act(() => root?.unmount()); host?.remove();

    f.capabilities = ["prices"];
    page = await show(UNPRICED, { refresh: vi.fn(), readOnly: true });
    expect(f.sent).toEqual([]);
    expect(button(page, "Set a price")).toBeUndefined();
    expect(button(page, "Remove this price")).toBeUndefined();
  });
});
