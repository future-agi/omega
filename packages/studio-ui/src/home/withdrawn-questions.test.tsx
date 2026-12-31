// Which withdrawn questions the start page tells, and how: only of conversations that stand at a run cut off lately, only the
// question that ended with that run, and quietly beside what still waits.
import type { StudioInterrupt, StudioProjectState } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WaitingSection } from "./HomeSections.js";
import { cutOffRuns, questionOf } from "./withdrawn-questions.js";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const project = (
  ...rows: readonly (readonly [thread: string, status: string, minutes: number])[]
): StudioProjectState =>
  ({
    threads: Object.fromEntries(
      rows.map(([id, status]) => [id, { id, lastRunId: `run_${id}`, lastRunStatus: status }]),
    ),
    runs: Object.fromEntries(
      rows.map(([id, status, minutes]) => [
        `run_${id}`,
        { id: `run_${id}`, status, updatedAt: at(minutes) },
      ]),
    ),
    interrupts: {},
  }) as unknown as StudioProjectState;
const question = (more: Partial<StudioInterrupt> = {}): StudioInterrupt =>
  ({
    id: "ask_1",
    runId: "run_a",
    threadId: "a",
    entryId: "shop",
    kind: "tool",
    tool: { toolName: "send_refund" },
    status: "withdrawn",
    createdAt: at(9),
    updatedAt: at(5),
    ...more,
  }) as unknown as StudioInterrupt;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

describe("withdrawn questions on the start page", () => {
  it("looks only at conversations that stand at a run cut off since yesterday", () => {
    const state = project(
      ["old", "interrupted", 25 * 60],
      ["a", "interrupted", 5],
      ["b", "interrupted", 2],
      ["c", "running", 1],
      ["d", "failed", 1],
    );
    expect(cutOffRuns(state, NOW).map((run) => run.threadId)).toEqual(["b", "a"]);
  });

  it("takes the question that ended with the run, the first of several", () => {
    const run = { threadId: "a", runId: "run_a", at: at(5) };
    expect(
      questionOf(run, [
        question({ id: "later", createdAt: at(8) }),
        question(),
        question({ id: "earlier stop", updatedAt: at(7), createdAt: at(10) }),
        question({ id: "another run", runId: "run_b", createdAt: at(20) }),
        question({ id: "pause", kind: "breakpoint", createdAt: at(20) }),
      ])?.id,
    ).toBe("ask_1");
    expect(questionOf(run, [question({ updatedAt: at(7) })])).toBeNull();
  });

  it("tells it with the reason, below what waits, and opens the conversation", () => {
    const draw = (items: readonly StudioInterrupt[], live = true) =>
      renderToStaticMarkup(
        <WaitingSection
          items={items}
          withdrawn={[{ item: question(), why: "Withdrawn: your code reloaded" }]}
          agentOf={() => "Shop"}
          titleOfThread={() => "Order 17"}
          now={NOW}
          live={live}
        />,
      );
    const alone = draw([]);
    expect(text(alone)).toBe(
      "Withdrawn questions Shop had asked to run send_refund “ Order 17 ” Withdrawn: your code reloaded 5 min ago Open",
    );
    expect(alone).toContain('href="#/t/a?run=run_a"');
    expect(draw([], false)).not.toMatch(/<a\b/u);
    const both = text(draw([question({ id: "ask_2", threadId: "b", runId: "run_b" })]));
    expect(both).toMatch(
      /^Waiting for you Shop wants to run send_refund .* Shop had asked to run send_refund/u,
    );
  });
});
