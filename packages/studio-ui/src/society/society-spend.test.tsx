// @vitest-environment jsdom
// The board's words for spend and for what is held: a number only when the events tell one, and a hold where everybody sees it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { STUDIO_SOCIETY_PROTOCOL, type StudioSocietyFrame } from "@omega/studio-protocol/client";
import { SocietyScreenModel } from "./society-model.js";
import { spendWords } from "./society-words.js";
import { SocietyCanvas } from "./SocietyCanvas.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const base = { protocol: STUDIO_SOCIETY_PROTOCOL, society: "s1" } as const;
let frames: StudioSocietyFrame[] = [];
const start = (): StudioSocietyFrame =>
  ({
    ...base,
    frame: 0,
    after: -1,
    type: "start",
    goal: "Pick a vendor",
    rootNodeId: "root",
    candidates: [{ id: "cy", name: "Cy" }],
  }) as StudioSocietyFrame;
const event = (
  kind: string,
  metadata: Record<string, unknown>,
  nodeId = "root",
): StudioSocietyFrame =>
  ({
    ...base,
    frame: frames.length,
    after: frames.length - 1,
    type: "event",
    runId: "tree",
    sequence: frames.length,
    timestamp: "2026-12-20T00:00:00.000Z",
    kind,
    nodeId,
    metadata,
  }) as StudioSocietyFrame;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  frames = [start()];
  frames.push(
    event("agent.task.delegated", {
      memberId: "cy",
      subtaskId: "p1",
      taskId: "root:1",
      objective: "Compare",
    }),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
async function show(): Promise<void> {
  const state = new SocietyScreenModel().setItems(frames).at(frames.length);
  await act(async () =>
    root.render(
      <SocietyCanvas
        fold={state.fold}
        board={state.board}
        boardMembers={state.boardMembers}
        controls={state.controls}
        selectedMemberId={undefined}
        onSelect={() => undefined}
        empty=""
      />,
    ),
  );
}
const text = (id: string) => host.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;

it("never says that a society cost nothing when its events tell no spend", async () => {
  await show();
  expect(text("society-board-spend")).toBe("Spend not reported · no cap");
  expect(text("society-member-row")).toContain("Spend not reported");
  expect(host.textContent).not.toContain("$0.0000");
  expect(text("society-board-summary")).toContain("1 member ·");

  frames.push(
    event("agent.task.progress", {
      memberId: "cy",
      taskId: "root:1",
      text: "a",
      tokensDelta: 1200,
    }),
  );
  await show();
  expect(text("society-board-spend")).toBe("1,200 tok · cost not reported · no cap");
  frames.push(
    event("agent.task.progress", { memberId: "cy", taskId: "root:1", text: "b", costUsd: 0.0123 }),
  );
  await show();
  expect(text("society-board-spend")).toBe("$0.0123 · 1,200 tok · no cap");
});

it("puts spend in words", () => {
  expect(spendWords({ usd: 0, tokens: 0 })).toBe("Spend not reported");
  expect(spendWords({ usd: 0.5, tokens: 0 })).toBe("$0.5000");
});

it("says that the society is held until it is released, and that a member is paused in one of its teams", async () => {
  frames.push(event("agent.control", { action: "held", scope: "swarm", reason: "" }));
  await show();
  expect(text("society-held")).toContain("Held: nobody starts a new task");
  frames.push(event("agent.control", { action: "released", scope: "swarm", reason: "" }));
  await show();
  expect(text("society-held")).toBeNull();

  frames.push(
    event("agent.control", { memberId: "cy", taskId: "root:1", action: "paused", scope: "member" }),
  );
  frames.push(
    event(
      "agent.task.delegated",
      { memberId: "cy", subtaskId: "p2", taskId: "acme:1", objective: "Ask" },
      "acme",
    ),
  );
  await show();
  expect(text("society-member")).toMatch(/paused in one team$/);
});
