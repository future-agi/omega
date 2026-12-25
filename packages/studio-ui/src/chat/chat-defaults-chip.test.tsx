// @vitest-environment jsdom
// Chat's reply meta line: the "Defaults on" chip for a reply whose agent step's model calls applied provider defaults (read
// from the run's agent steps, then their calls), and the next step under a reply that failed on a denied tool.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunDefaultsChip } from "../story/DefaultsChip.js";
import { failedNext, shownError } from "./Transcript.js";

const APPLIED = { provider: "anthropic", betas: [], contextManagement: [], cacheTtl: "1h", serverTools: ["web_search", "web_fetch"], optedOut: [] };
vi.mock("../connection/ConnectionProvider.js", () => {
  const api = {
    getRun: async () => ({ steps: [{ kind: "input", nodeId: "input" }, { kind: "agent", nodeId: "agent" }] }),
    send: async (_method: string, path: string) => ({ calls: path.includes("nodeId=agent") ? [{ kind: "model", call: { callId: "m1", model: "anthropic:claude-sonnet-4-6",
      turn: 0, startedAt: null, durationMs: null, usage: null, costUsd: null, toolCalls: [], content: null, appliedDefaults: APPLIED } }] : [] })
  };
  const value = { connection: { call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) }, epoch: 1, gate: { kind: "ready" } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

describe("Chat's reply meta line", () => {
  it("shows the Defaults on chip for a reply whose calls applied provider defaults", async () => {
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => { root!.render(<div className="chat-tools"><RunDefaultsChip runId="run-1" /></div>); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const chip = host.querySelector<HTMLButtonElement>("[data-testid=run-defaults]")!;
    expect(chip.textContent).toBe("Defaults on");
    act(() => chip.click());
    expect(host.querySelector("[data-testid=run-defaults-row]")!.textContent).toContain("Cache 1 h · server tools: web search, web fetch");
  });

  it("names the next step under a reply that failed on a denied tool, and nothing under another error", () => {
    expect(failedNext("Agent no-search denies web_search, but provider anthropic:claude-sonnet-4-6 searched anyway (its response shows a web search). The run stops."))
      .toBe("Remove web_search from deniedTools, or use a model that does not search.");
    expect(failedNext("socket hang up")).toBeUndefined();
    expect(failedNext(null)).toBeUndefined();
  });

  it("says under a reply that stopped at a call without a known end which call it was, and what Retry can do", () => {
    const error = "Durable tool step tool-1 is started; its external effect is indeterminate, so Omega will not execute it again. The step is a call of place_order, and no saved result says how it ended.";
    expect(shownError(error)).toBe("place_order may have gone through. Check there first.");
    expect(failedNext(error)).toContain("Retry can run place_order a second time");
    expect(shownError("socket hang up")).toBe("socket hang up");
  });
});
