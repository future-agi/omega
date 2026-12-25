// @vitest-environment jsdom
// A tool that failed is told in the chat, also with tool calls hidden (the default): the reply under it reads "Done"
// and may not say so. Calls that worked, or still run, stay hidden.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { StudioChatMessage, StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { Transcript } from "./Transcript.js";

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

const call = (name: string, ok: boolean | null, extra: object = {}) => ({
  id: `call-${name}`,
  name,
  arguments: { sku: "A1" },
  ok,
  result: ok === true ? { left: 2 } : null,
  error: ok === false ? "The warehouse refused the connection." : null,
  ...extra,
});
const calls = [
  call("lookup_order", true),
  call("check_stock", false),
  call("track_parcel", null),
  call("start_refund", false, {
    result: { approval: "rejected", reason: "Refunds need a manager" },
  }),
  call("ask_agent", false, { ask: { status: "failed", agentId: "desk", agentName: "Desk" } }),
];

async function rows(
  showTools: boolean,
  toolCalls: readonly object[] = calls,
  decision?: "approve" | "reject",
) {
  const messages = [
    { role: "user", turn: "t1", text: "Is A1 in stock?" },
    {
      role: "agent",
      turn: "t1",
      runId: "run-1",
      status: "succeeded",
      text: "I could not look it up.",
      error: null,
      toolCalls,
    },
  ] as unknown as readonly StudioChatMessage[];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <ConnectionProvider connection={new StudioConnection("http://127.0.0.1:4190", undefined)}>
        <Transcript
          messages={messages}
          navigation={messages.map(() => ({ choices: [], index: 0 }))}
          title="Support"
          loading={false}
          showTools={showTools}
          reviewOf={() =>
            decision === undefined
              ? undefined
              : ({ resolution: { decision } } as unknown as StudioInterrupt)
          }
          actions={false}
          onChoose={() => undefined}
          onEdit={() => undefined}
          onRetry={() => undefined}
        />
      </ConnectionProvider>,
    );
  });
  const list = host.querySelector('[data-testid="chat-tool-calls"]');
  const tools = [...host.querySelectorAll<HTMLElement>('[data-testid="chat-tool-call"]')];
  return {
    label: list?.getAttribute("aria-label"),
    tools: tools.map((row) => row.dataset.tool),
    text: list?.textContent ?? "",
  };
}

it("shows a failed call, by its tool and what went wrong, with tool calls hidden", async () => {
  const { label, tools, text } = await rows(false);
  expect(tools).toEqual(["check_stock"]);
  expect(label).toBe("Failed tool calls");
  expect(text).toContain("Failed");
  expect(text).toContain("The warehouse refused the connection.");
});

it("leaves out a call that a person rejected: it did not run, so it did not fail", async () => {
  // A reply still being written, with content capture off, has no result to say so: the decided request does.
  const bare = [call("start_refund", false)];
  expect((await rows(false, bare, "reject")).tools).toEqual([]);
  act(() => root!.unmount());
  host!.remove();
  expect((await rows(false, bare, "approve")).tools).toEqual(["start_refund"]);
});

it("shows nothing extra when every call worked, and every call when they are shown", async () => {
  expect((await rows(false, [calls[0]!])).tools).toEqual([]);
  act(() => root!.unmount());
  host!.remove();
  const { label, tools } = await rows(true);
  expect(label).toBe("Tool calls");
  expect(tools).toEqual([
    "lookup_order",
    "check_stock",
    "track_parcel",
    "start_refund",
    "ask_agent",
  ]);
});
