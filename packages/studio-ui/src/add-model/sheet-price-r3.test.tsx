// @vitest-environment jsdom
// The model sheet (opened when the agent's model has no key) offers "Set a price" when that model has no price here, with the
// same words and the same refusal handling as the run line and a call; a priced model offers none. No raw permission id shows.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioModelPrice, StudioPriceTable, StudioTraceModelCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { AddModelSheet, DeploymentNeedSheet } from "./AddModelSheet.js";
import type { StudioModelNeed } from "./model-access.js";
import { TraceDetails } from "../calls/TraceDetails.js";
import { RunLineView } from "../story/RunLineView.js";

const f = vi.hoisted(() => ({ table: undefined as unknown, capabilities: ["prices"] as string[] }));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const api = {
    send: async (method: string) => {
      if (method !== "GET") throw new (await import("@omega/studio-protocol/client")).StudioClientError(403, "forbidden", "prices are read-only here");
      return f.table;
    }
  };
  const connection = { get info() { return { capabilities: f.capabilities }; }, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) };
  return { ...actual, useConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }),
    useOptionalConnection: () => ({ connection, epoch: 1, gate: { kind: "ready" } }) };
});

const MODEL_ID = "openai:gpt-5-mini";
const NEED: StudioModelNeed = {
  entryId: "support", model: MODEL_ID, ready: false, provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key", credential: "api-key" },
  alternatives: [], setupCommand: "export OPENAI_API_KEY=<your OpenAI API key>", setupNeedsRestart: true,
  models: [{ model: MODEL_ID, provider: "openai", ready: false }]
};
const mine: StudioModelPrice = { model: MODEL_ID, inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5, source: "you", asOf: "2026-11-19T10:00:00.000Z", url: null };
const builtIn: StudioModelPrice = { ...mine, source: "built-in" as never };
const table = (...prices: StudioModelPrice[]): StudioPriceTable => ({ prices, file: ".omega/studio/prices.json", problem: null });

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

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; f.capabilities = ["prices"]; });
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
const sheets = {
  "key sheet": () => <AddModelSheet agent="support" need={NEED} done={vi.fn()} />,
  "deployment sheet": () => <DeploymentNeedSheet agent="support" need={NEED} done={vi.fn()} />
};

describe.each(Object.entries(sheets))("the %s and the model's price", (_name, make) => {
  it("offers Set a price with 'No price set for <model>' when the model has no price", async () => {
    f.table = table();
    const page = await render(make());
    expect(page.querySelector('[data-testid="model-price-none"]')?.textContent).toBe(`No price set for ${MODEL_ID}`);
    expect(button(page, "Set a price")).toBeDefined();
  });

  it("a refused save says it in plain words, with no permission id, and saves nothing", async () => {
    f.table = table();
    const page = await render(make());
    await act(async () => { button(page, "Set a price")!.click(); });
    const inputs = page.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]");
    await act(async () => { type(inputs[0]!, "0.3"); type(inputs[1]!, "2.5"); });
    await act(async () => { button(page, "Save price")!.click(); });
    await settle();
    const line = page.querySelector('[data-testid="model-price-line"]')?.textContent ?? "";
    expect(line).toContain("Changing prices needs permission to edit prices.");
    expect(line).toContain("nothing was saved");
    expect(page.textContent).not.toMatch(/prices:write/);
    expect(page.textContent).not.toContain("Saved your price");
  });

  it("a model with a built-in price offers Set a price and says it is priced; one with your own price offers only Remove", async () => {
    f.table = table(builtIn);
    let page = await render(make());
    expect(button(page, "Set a price")).toBeDefined();
    expect(page.textContent).not.toContain("No price set");
    expect(page.textContent).toContain("Studio's price for");
    act(() => root?.unmount()); host?.remove();
    f.table = table(mine);
    page = await render(make());
    expect(button(page, "Set a price")).toBeUndefined();
    expect(page.textContent).not.toContain("No price set");
  });

  it("offers nothing when prices are not served", async () => {
    f.capabilities = [];
    f.table = table();
    const page = await render(make());
    expect(page.textContent).not.toContain("No price set");
    expect(button(page, "Set a price")).toBeUndefined();
  });
});

describe("no raw permission id on the price surfaces", () => {
  it("a refused edit on a call and on the run line shows no prices:write", async () => {
    f.table = table();
    const call = await render(<TraceDetails node={UNPRICED} tree={tree(UNPRICED)} actions={{ refresh: vi.fn() }} />);
    await act(async () => { button(call, "Set a price")!.click(); });
    const inputs = call.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]");
    await act(async () => { type(inputs[0]!, "0.3"); type(inputs[1]!, "2.5"); });
    await act(async () => { button(call, "Save price")!.click(); });
    await settle();
    expect(call.querySelector('[data-testid="model-price-line"]')?.textContent).toContain("permission to edit prices");
    expect(call.textContent).not.toMatch(/prices:write/);
    act(() => root?.unmount()); host?.remove();
    const line = { status: "succeeded", word: "Done", parts: ["1 model call", `No price set for ${MODEL_ID}`], costHint: undefined, unpricedModels: [MODEL_ID] } as never;
    const run = await render(<RunLineView line={line} selected={false} />);
    await act(async () => { button(run, "Set a price")!.click(); });
    const fields = run.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]");
    await act(async () => { type(fields[0]!, "0.3"); type(fields[1]!, "2.5"); });
    await act(async () => { button(run, "Save price")!.click(); });
    await settle();
    expect(run.textContent).toContain("permission to edit prices");
    expect(run.textContent).not.toMatch(/prices:write/);
  });
});
