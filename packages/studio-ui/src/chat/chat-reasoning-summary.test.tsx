// @vitest-environment jsdom
// Chat's reply: the reasoning summary its agent step's model calls returned shows closed under the reply, the same text
// (masked the same way, as text not markup) the Calls list shows for the call; nothing when no call returned one.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { Transcript } from "./Transcript.js";

const SUMMARY = "Checked the order **** first <img src=x onerror=alert(1)>";
const callOf = (callId: string, reasoningSummary?: string) => ({ kind: "model", call: { callId, model: "openai:gpt-5", turn: 0, startedAt: null,
  durationMs: null, usage: null, costUsd: null, toolCalls: [], content: { promptSource: "transcript", prompt: [], response: "Done.",
    ...(reasoningSummary === undefined ? {} : { reasoningSummary }) } } });
vi.mock("../connection/ConnectionProvider.js", () => {
  const api = {
    getRun: async () => ({ steps: [{ kind: "input", nodeId: "input" }, { kind: "agent", nodeId: "agent" }] }),
    send: async (_method: string, path: string) => ({ calls: !path.includes("nodeId=agent") ? []
      : path.includes("run-1") ? [callOf("m1", `${SUMMARY}\n\n**Weighing the route**`), callOf("m2")] : [callOf("m3")] })
  };
  const value = { connection: { call: <T,>(read: (client: typeof api) => Promise<T>) => read(api) }, epoch: 1, gate: { kind: "ready" } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});

const reply = (runId: string, status: "succeeded" | "running"): StudioChatMessage =>
  ({ role: "agent", turn: "t1", runId, status, text: "Your order ships today.", error: null, toolCalls: [] });

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

async function show(messages: readonly StudioChatMessage[]): Promise<HTMLElement> {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root!.render(<Transcript messages={messages} navigation={messages.map(() => ({ choices: [], index: 0 }))} title="Support" loading={false}
      showTools actions onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return host;
}

describe("Chat's reply reasoning summary", () => {
  it("shows the reasoning summary closed under the reply, as text", async () => {
    const view = await show([reply("run-1", "succeeded")]);
    const message = view.querySelector("[data-testid=chat-message][data-run-id=run-1]")!;
    const details = message.querySelector<HTMLDetailsElement>("details[data-testid=chat-reasoning-summary]");
    expect(details).not.toBeNull();
    expect(details!.hasAttribute("open")).toBe(false);
    expect(details!.querySelector("summary")!.textContent).toBe("Reasoning summary");
    expect(details!.textContent).toContain(SUMMARY);
    expect(details!.querySelector("img")).toBeNull();
    // Its headings read as headings, as the reply above it is drawn.
    expect(details!.querySelector("strong")?.textContent).toBe("Weighing the route");
    expect(details!.textContent).not.toContain("**Weighing");
    const order = [...message.children].map((child) => child.getAttribute("data-testid") ?? child.className);
    expect(order.indexOf("chat-reasoning-summary")).toBeGreaterThan(order.indexOf("chat-text"));
  });

  it("shows nothing when no call returned a summary, or while the reply is being written", async () => {
    const view = await show([reply("run-2", "succeeded"), reply("run-1", "running")]);
    expect(view.querySelectorAll("[data-testid=chat-message]")).toHaveLength(2);
    expect(view.querySelector("[data-testid=chat-reasoning-summary]")).toBeNull();
    expect(view.querySelector(".reasoning-summary")).toBeNull();
  });
});
