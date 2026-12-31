// @vitest-environment jsdom
// Under a reply of an Omega agent, whose model calls Studio does not see, stands that they are not counted; under one of an agent that
// Studio runs itself, that it called no model.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReplyRunLine } from "../story/RunLineView.js";
import { ChatScreen } from "./ChatScreen.js";

const kind = vi.hoisted(() => ({ value: "omega-agent" }));
const connection = vi.hoisted(() => ({ info: { capabilities: [] }, api: {} }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
}));
vi.mock("../app/hooks.js", async (original) => ({
  ...(await original<typeof import("../app/hooks.js")>()),
  useLoad: () => ({
    state: "ready",
    value: { id: "files", kind: kind.value, label: "Shop files", runnable: true },
  }),
}));
vi.mock("../app/useShownTotals.js", () => ({
  useShownTotals: () => ({
    runId: "run_1",
    live: false,
    wallMs: 2_000,
    agentMs: 2_000,
    humanWaitMs: 0,
    modelCalls: 0,
    toolCalls: 1,
    steps: [{ nodeId: "main" }],
    models: [],
    tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 },
    cost: { usd: 0, pricedCalls: 0, unpriced: [] },
  }),
}));
vi.mock("./ChatView.js", () => ({
  ChatView: () => <ReplyRunLine runId="run_1" status="succeeded" setting={undefined} />,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it.each([
  ["omega-agent", "model calls not counted", "did not call a model"],
  ["agent", "did not call a model", "not counted"],
])("%s: %s", async (entryKind, says, never) => {
  kind.value = entryKind;
  await act(async () =>
    root.render(
      <ChatScreen
        entryId="files"
        route={{ kind: "entry", entryId: "files", runId: undefined, xray: 0 }}
        navigate={() => undefined}
        theme="light"
        onThreadChange={() => undefined}
      />,
    ),
  );
  const line = host.querySelector('[data-testid="run-line"]')!.textContent!;
  expect(line).toContain(says);
  expect(line).not.toContain(never);
});
