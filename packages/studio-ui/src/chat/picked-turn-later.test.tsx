// @vitest-environment jsdom
// A turn picked before the latest (in the conversations list, or in Graph before switching to Chat) shows the transcript
// up to it. The later turns of its branch are not hidden in silence: a line under it says the transcript stops at the
// turn picked, with one click to the latest, and the picked reply is marked. Showing the latest, neither is there.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage, StudioChatNavigation } from "@omega/studio-protocol/client";
import { Transcript } from "./Transcript.js";

vi.mock("../story/DefaultsChip.js", () => ({ RunDefaultsChip: () => null, RunReasoningSummary: () => null }));
vi.mock("../annotation-queues/ReviewSummary.js", () => ({ ReviewSummary: () => null }));

const user = (turn: string, text: string): StudioChatMessage => ({ role: "user", turn, text });
const agent = (turn: string, runId: string): StudioChatMessage => ({ role: "agent", turn, runId, status: "succeeded", text: "ok", toolCalls: [], error: null });
// Each reply's navigation names the newest reply under it: run_3 under run_2 means Turn 3 follows Turn 2 on this branch.
const upToTurn2 = (newestUnder2: string): { messages: StudioChatMessage[]; navigation: StudioChatNavigation[] } => ({
  messages: [user("t1", "one"), agent("t1", "run_1"), user("t2", "two"), agent("t2", "run_2")],
  navigation: [
    { choices: [{ id: "t1", leaf: newestUnder2 }], index: 0 }, { choices: [{ id: "run_1", leaf: newestUnder2 }], index: 0 },
    { choices: [{ id: "t2", leaf: newestUnder2 }], index: 0 }, { choices: [{ id: "run_2", leaf: newestUnder2 }], index: 0 }
  ]
});

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

async function mount(newestUnder2: string, onChoose: (leaf: string) => void): Promise<void> {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root!.render(<Transcript {...upToTurn2(newestUnder2)} title="Support" loading={false} showTools={false} actions
      onChoose={onChoose} onEdit={() => undefined} onRetry={() => undefined} />);
  });
}

describe("a turn picked before the latest", () => {
  it("says later turns follow it, opens the latest in one click, and marks the picked reply", async () => {
    const chosen: string[] = [];
    await mount("run_3", (leaf) => chosen.push(leaf));
    const bar = host!.querySelector('[data-testid="chat-later-turns"]');
    expect(bar !== null, "later turns line shown").toBe(true);
    const latest = bar?.querySelector<HTMLButtonElement>('[data-testid="chat-show-latest"]') ?? null;
    expect(latest !== null, "show latest control").toBe(true);
    act(() => latest?.click());
    expect(chosen.length === 1 && chosen[0] === "run_3", "opens the newest reply of the branch").toBe(true);
    const picked = host!.querySelector('[data-role="agent"][data-picked="true"]')?.getAttribute("data-run-id") === "run_2";
    expect(picked, "picked reply marked").toBe(true);
  });

  it("shows neither when the latest turn is shown", async () => {
    await mount("run_2", () => undefined);
    expect(host!.querySelector('[data-testid="chat-later-turns"]') === null, "no later turns line").toBe(true);
    expect(host!.querySelector("[data-picked]") === null, "no picked mark").toBe(true);
  });
});
