// @vitest-environment jsdom
// Offline echo model clarity & one-click real-model switch.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import type { StudioConnection } from "../connection/connection.js";
import { StudioClientError } from "@omega/studio-protocol/client";
import { SwitchModelSheet } from "../add-model/SwitchModelSheet.js";
import { switchedModelOf, useModelChoice, useReadModels } from "../presets/useModelChoice.js";
import type { TurnTotals } from "../run/run-totals.js";
import { ECHO_NOTICE_TEXT, ECHO_RUN_COST_HINT, ECHO_RUN_COST_TEXT, isEchoModel } from "./echo-model.js";
import { runLine } from "./run-line.js";
import { RunLineView } from "./RunLineView.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function echoTotals(): TurnTotals {
  return {
    runId: "run_echo_1", status: "succeeded", live: false,
    wallMs: 20, agentMs: 20, humanWaitMs: 0, idleMs: 0, waits: 0,
    modelCalls: 1, toolCalls: 0, models: ["echo"],
    tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 },
    cost: { usd: null, pricedCalls: 0, unpriced: [{ model: "echo", calls: 1, reason: "no-usage", pricedNow: false }] },
    steps: []
  };
}

function fakeConnection(handlers: {
  getModels?: () => Promise<unknown>;
  send?: (method: string, path: string, body?: unknown) => Promise<unknown>;
  updateThread?: (threadId: string, body: unknown) => Promise<unknown>;
}): StudioConnection {
  const api = {
    send: handlers.send ?? vi.fn(async (method: string, path: string) => {
      if (method === "GET" && path.startsWith("/studio/v1/models")) return handlers.getModels?.() ?? { models: [{ id: "echo", available: true }] };
      if (method === "GET" && path === "/studio/v1/model-keys") return { providers: [{ id: "openai", name: "OpenAI", ready: true, source: "environment", variables: [{ name: "OPENAI_API_KEY", set: true }] }] };
      if (method === "POST" && path === "/studio/v1/model-keys") return { provider: "anthropic", kept: true, checked: true, variable: "ANTHROPIC_API_KEY" };
      return {};
    }),
    updateThread: handlers.updateThread ?? vi.fn(async () => ({}))
  };
  return {
    info: { capabilities: ["model-keys"], project: { name: "demo", found: [], skipped: [] } },
    gate: { kind: "ready" as const },
    epoch: 1,
    offer: undefined,
    offerRefused: undefined,
    subscribe: () => () => undefined,
    subscribeOffer: () => () => undefined,
    probe: async () => undefined,
    networkBack: () => undefined,
    networkGone: () => undefined,
    call: <T,>(fn: (client: typeof api) => Promise<T>) => fn(api)
  } as unknown as StudioConnection;
}

describe("offline echo model UX", () => {
  it("labels echo runs as free offline echo model instead of 'cost unknown (no call reported tokens)'", () => {
    expect(isEchoModel("echo")).toBe(true);
    expect(isEchoModel("openai:gpt-4o-mini")).toBe(false);
    const line = runLine({ status: "succeeded", totals: echoTotals() });
    expect(line.echo).toBe(true);
    expect(line.parts).toContain(ECHO_RUN_COST_TEXT);
    expect(line.parts.join(" ")).not.toContain("cost unknown");
    expect(line.costHint).toBe(ECHO_RUN_COST_HINT);
    expect(line.unpricedModels).toBeUndefined();
  });

  it("RunLineView renders the echo notice with a Switch to a real model control when connected", () => {
    const conn = fakeConnection({});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
    act(() => {
      root.render(
        <ConnectionProvider connection={conn}>
          <RunLineView line={runLine({ status: "succeeded", totals: echoTotals() })} selected entryId="agent" threadId="t1" />
        </ConnectionProvider>
      );
    });
    expect(host.querySelector('[data-testid="echo-model-notice"]')!.textContent).toContain(ECHO_NOTICE_TEXT);
    expect(host.querySelector('[data-testid="echo-switch-model"]')).not.toBeNull();
  });

  it("SwitchModelSheet switches in one click to a ready provider and updates the open thread", async () => {
    const updateThread = vi.fn(async () => ({}));
    const onSwitched = vi.fn();
    const close = vi.fn();
    const conn = fakeConnection({ updateThread });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
    await act(async () => {
      root.render(
        <ConnectionProvider connection={conn}>
          <SwitchModelSheet entryId="agent" threadId="thread_1" close={close} onSwitched={onSwitched} />
        </ConnectionProvider>
      );
    });
    // What it says for good is what a project reads: the vendor's variable, never a key that only omega chat reads.
    expect(host.querySelector('[data-testid="switch-model-cli-hint"]')!.textContent).toBe("To keep OpenAI for good, set OPENAI_API_KEY before you start omega dev " +
      "and set \"model\" to openai:gpt-6-luna in omega.agent.json / omega.workflow.json. A key kept by omega login is for omega chat; a project does not read it.");
    const useOpenAi = host.querySelector<HTMLButtonElement>('[data-testid="switch-model-use-openai"]');
    expect(useOpenAi).not.toBeNull();
    await act(async () => { useOpenAi!.click(); });
    expect(updateThread).toHaveBeenCalledWith("thread_1", { model: "openai:gpt-6-luna" });
    expect(onSwitched).toHaveBeenCalledWith("openai:gpt-6-luna");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("without a chat the switched model is what the first message and every new chat start with, and one agent alone takes it", async () => {
    const keys = { ready: true };
    const send = vi.fn(async (method: string, path: string) => {
      if (method === "GET" && path.startsWith("/studio/v1/models")) return { models: [{ id: "echo", available: true }] };
      if (method === "GET" && path === "/studio/v1/model-keys") return { providers: keys.ready ? [{ id: "openai", name: "OpenAI", ready: true, source: "environment", variables: [{ name: "OPENAI_API_KEY", set: true }] }] : [] };
      return {};
    });
    const seen: Record<string, ReturnType<typeof useModelChoice>["body"]> = {};
    const Box = ({ entryId, reads }: { readonly entryId: string; readonly reads: boolean }) => {
      useReadModels(entryId, reads);
      seen[entryId] = useModelChoice(entryId).body;
      return null;
    };
    const mount = async (entryId: string, reads: boolean, sheet: boolean) => {
      const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
      cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
      await act(async () => {
        root.render(<ConnectionProvider connection={fakeConnection({ send })}><Box entryId={entryId} reads={reads} />{sheet && <SwitchModelSheet entryId={entryId} close={vi.fn()} />}</ConnectionProvider>);
      });
      return host;
    };
    const press = (host: HTMLElement) => act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="switch-model-use-openai"]')!.click(); });
    const api = { send } as never;

    const first = await mount("switched-agent", true, true);
    expect(seen["switched-agent"]).toEqual({});
    expect(await switchedModelOf(api, "switched-agent")).toBeUndefined();
    await press(first);
    expect(seen["switched-agent"]).toEqual({ model: "openai:gpt-6-luna" });
    expect(await switchedModelOf(api, "switched-agent")).toBe("openai:gpt-6-luna");
    // The page opened again: as long as the provider has a key.
    await mount("switched-agent", true, false);
    expect(seen["switched-agent"]).toEqual({ model: "openai:gpt-6-luna" });
    keys.ready = false;
    expect(await switchedModelOf(api, "switched-agent")).toBeUndefined();
    keys.ready = true;

    // An entry with several agents: the page has not read models for it, and the server refuses one there.
    await press(await mount("two-agents", false, true));
    expect(seen["two-agents"]).toEqual({});
    expect(await switchedModelOf(api, "two-agents")).toBeUndefined();
  });

  it("SwitchModelSheet connects a pasted session key via POST /studio/v1/model-keys and switches immediately", async () => {
    const posted: Array<{ method: string; path: string; body?: unknown }> = [];
    const send = vi.fn(async (method: string, path: string, body?: unknown) => {
      posted.push({ method, path, body });
      if (method === "GET" && path.startsWith("/studio/v1/models")) return { models: [{ id: "echo", available: true }] };
      if (method === "GET" && path === "/studio/v1/model-keys") return { providers: [] };
      if (method === "POST" && path === "/studio/v1/model-keys") return { provider: "anthropic", kept: true, checked: true, variable: "ANTHROPIC_API_KEY" };
      return {};
    });
    const onSwitched = vi.fn();
    const close = vi.fn();
    const conn = fakeConnection({ send });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
    await act(async () => {
      root.render(
        <ConnectionProvider connection={conn}>
          <SwitchModelSheet entryId="agent" close={close} onSwitched={onSwitched} />
        </ConnectionProvider>
      );
    });
    const select = host.querySelector<HTMLSelectElement>('[data-testid="switch-model-provider"]')!;
    const input = host.querySelector<HTMLInputElement>('[data-testid="switch-model-key-input"]')!;
    const form = host.querySelector<HTMLFormElement>('[data-testid="switch-model-key-form"]')!;
    await act(async () => {
      select.value = "anthropic";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "synthetic-session-test-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(posted.some((call) => call.method === "POST" && call.path === "/studio/v1/model-keys")).toBe(true);
    expect(onSwitched).toHaveBeenCalledWith("anthropic:claude-sonnet-5-6");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("SwitchModelSheet says that a key it could not check is kept, and offers its model", async () => {
    let kept = false;
    const send = vi.fn(async (method: string, path: string) => {
      if (method === "GET" && path.startsWith("/studio/v1/models")) return { models: [{ id: "echo", available: true }] };
      if (method === "GET" && path === "/studio/v1/model-keys") return { providers: kept ? [{ id: "openai", name: "OpenAI", source: "session", variables: [] }] : [] };
      if (method === "POST" && path === "/studio/v1/model-keys") { kept = true; throw new StudioClientError(503, "provider_unreachable", "OpenAI answered 404, so the key could not be checked."); }
      return {};
    });
    const onSwitched = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
    await act(async () => {
      root.render(
        <ConnectionProvider connection={fakeConnection({ send })}>
          <SwitchModelSheet entryId="agent" close={vi.fn()} onSwitched={onSwitched} />
        </ConnectionProvider>
      );
    });
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>('[data-testid="switch-model-key-input"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "synthetic-session-test-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector<HTMLFormElement>('[data-testid="switch-model-key-form"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(host.querySelector('[data-testid="switch-model-problem"]')!.textContent)
      .toBe("Couldn't check this key with OpenAI just now. It is kept for this session: press Use OpenAI above to go on with it.");
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="switch-model-use-openai"]')!.click(); });
    expect(onSwitched).toHaveBeenCalledWith("openai:gpt-6-luna");
  });
});
