// @vitest-environment jsdom
// One turn, one voice in Chat and Graph: a turn with one agent reads one time on its run line, its steps line and the
// agent's card on the map; Graph's composer says what Chat's does ("Message Support", Stop); the empty Graph story says
// what Chat's empty transcript says; and "Ran with …" names the agent as the page names it, never by its id.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioChatAgentMessage } from "@omega/studio-protocol/client";
import { Transcript } from "../chat/Transcript.js";
import { Composer } from "../input/Composer.js";
import { runSettingLabel } from "../presets/assistant-words.js";
import { timeWords } from "../story/run-line.js";
import { groupLine } from "../story/StepsGroup.js";
import { readyLine } from "../story/StoryColumn.js";
import { runFromView } from "../run/run-model.js";
import { mapOverlay } from "./map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

const GRAPH = graphDoc([gnode("input", "input"), gnode("support", "agent", { label: "Support" }), gnode("final", "output")],
  [gedge("input", "support"), gedge("support", "final")]);
const RUN = runFromView(runView("succeeded", [step("input", "input", 0, "Hi"), step("support", "agent", 1, { content: "Hello" }), step("final", "output", 2, "Hello")], [
  checkpoint(0, ["input"], ["input-support"], ["support"]), checkpoint(1, ["input", "support"], ["input-support", "support-final"], ["final"]),
  checkpoint(2, ["input", "support", "final"], ["input-support", "support-final"], [])
]));
// The server's totals: the agent's own row is 2.6 s, the turn (input and output steps and the gaps between them) 2.7 s.
const TOTALS = {
  runId: "run_1", status: "succeeded", live: false, startedAt: null, endedAt: null, wallMs: 2_700, agentMs: 2_680, humanWaitMs: 0, idleMs: 20, waits: 0,
  modelCalls: 1, toolCalls: 0, models: [], tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 },
  cost: { usd: null, pricedCalls: 0, unpriced: [] },
  steps: [
    { nodeId: "input", occurrence: 1, agentMs: 2, humanWaitMs: 0 },
    { nodeId: "support", occurrence: 1, agentMs: 2_600, humanWaitMs: 0 },
    { nodeId: "final", occurrence: 1, agentMs: 1, humanWaitMs: 0 }
  ]
} as const;

describe("one duration per turn in Chat and Graph", () => {
  it("the single agent's card on the map says the time its turn's run line and steps line say", () => {
    const overlay = mapOverlay({ run: RUN, graph: GRAPH, selection: { step: undefined, nodeId: undefined }, totals: TOTALS as never });
    const card = overlay.cards?.get("support")?.time ?? "";
    const turn = timeWords(TOTALS as never);
    const steps = groupLine("Support", [], TOTALS as never, false);
    expect(card === turn, "the agent's card time is the run line's time").toBe(true);
    expect(steps.endsWith(` · ${card}`), "the steps line says the same time").toBe(true);
  });
});

describe("Graph's composer says what Chat's does", () => {
  function show(running: boolean) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<Composer entryId="support" agent="Support" schema={null} lastInput={undefined} phase={{ kind: running ? "running" : "idle" } as never}
      busy={false} problem={undefined} onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} messageAgent />));
  }

  it("asks for a message as Chat does: Message <Agent>", () => {
    show(false);
    const box = host!.querySelector<HTMLTextAreaElement>('[data-testid="composer-message"]');
    expect(box?.placeholder === "Message Support", "the placeholder is Chat's").toBe(true);
  });

  it("offers Stop, not Cancel, while the turn runs", () => {
    show(true);
    const action = (host!.querySelector('[data-testid="run-action"]')?.textContent ?? "").trim();
    expect(action === "Stop", "the running turn's button is Chat's Stop").toBe(true);
  });

  it("an empty Graph story says Chat's empty line where the agent takes a message", () => {
    expect(readyLine("Support", true) === "Say something to Support.", "the message empty line is Chat's").toBe(true);
    expect(readyLine("Support", false).includes("then Run"), "a form still says Run, the button it shows").toBe(true);
  });
});

describe("Ran with names the agent as the page does", () => {
  const reply: StudioChatAgentMessage = { role: "agent", turn: "t1", runId: "r1", status: "succeeded", text: "hello", error: null, toolCalls: [] };

  it("under a Chat reply, by the agent's display name, not its id", () => {
    const html = renderToStaticMarkup(<Transcript entryId="support-desk" messages={[reply]} navigation={[]} title="Support" loading={false} showTools={false}
      actions={false} onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />);
    expect(html.includes("Ran with Support&#x27;s own agent") || html.includes("Ran with Support's own agent"), "Chat names the display name").toBe(true);
  });

  it("on Graph's run line, by the same name", () => {
    expect(runSettingLabel({ entryId: "support-desk", preset: null }, "Support") === "Support's own agent", "the run line names the display name").toBe(true);
  });
});
