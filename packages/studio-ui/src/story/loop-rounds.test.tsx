// The rounds of a loop, each with its own call: the line of the story, the detail under it, and what the step view says it
// was called with. Quick rounds can begin and end in one millisecond.
import type {
  StudioNodeCall,
  StudioNodeToolCall,
  StudioRunView,
} from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { recordCalls } from "../inspector/step-calls.js";
import { calledWith } from "../inspector/step-words.js";
import { toolCallText } from "./call-meta.js";
import { StepRowView } from "./StepsGroup.js";
import type { StepRow } from "./step-rows.js";

const AT = "2026-12-26T01:59:00.005Z";
const call = (shelf: number, source: "node" | "model" = "node", at = AT): StudioNodeCall =>
  ({
    kind: "tool",
    seq: shelf,
    at,
    call: {
      callId: `call_${shelf}`,
      toolName: "count_shelf",
      source,
      tag: null,
      status: "succeeded",
      startedAt: at,
      durationMs: 0,
      progress: [],
      error: null,
      arguments: { shelf },
      result: { counted: shelf * 10 },
    } satisfies StudioNodeToolCall,
  }) as StudioNodeCall;
const step = (nodeId: string, shelf: number, at = AT) => ({
  nodeId,
  kind: "tool",
  status: "succeeded",
  startedAt: at,
  endedAt: at,
  input: { shelves: 3 },
  output: { counted: shelf * 10 },
});
const view = {
  id: "run",
  status: "succeeded",
  steps: [step("count", 1), step("more", 1), step("count", 2), step("more", 2), step("count", 3)],
} as unknown as StudioRunView;
const CALLS = [call(1), call(2), call(3)];

const line = (occurrence: number, calls: readonly StudioNodeCall[] = CALLS, of = view) =>
  renderToStaticMarkup(
    <StepRowView
      row={
        {
          key: `count:${occurrence}`,
          kind: "step",
          nodeId: "count",
          nodeKind: "tool",
          title: "Count a shelf",
          status: "done",
          occurrence,
        } as unknown as StepRow
      }
      runId="run"
      share={0}
      calls={calls}
      totals={undefined}
      view={of}
      level="steps"
      selected={false}
      onSelectNode={() => {}}
      repeated
    />,
  );

it("says on each round's line, and under it, what that round was called with", () => {
  for (const shelf of [1, 2, 3]) {
    const html = line(shelf);
    expect(html).toContain(`count_shelf(shelf: ${shelf})`);
    for (const other of [1, 2, 3].filter((one) => one !== shelf))
      expect(html).not.toContain(`count_shelf(shelf: ${other})`);
  }
});

it("says no call rather than another round's", () => {
  // One call was kept for two rounds: the time decides, and the second round began after it.
  const later = {
    ...view,
    steps: [step("count", 1), step("count", 2, "2026-12-26T01:59:01.000Z")],
  } as unknown as StudioRunView;
  expect(line(2, [call(1)], later)).not.toContain("count_shelf(");
  // A round that has no record yet.
  expect(line(4)).not.toContain("count_shelf(");
});

it("pairs the calls of a tool's step with its rounds in order, and those of an agent's step by time", () => {
  const rounds = view.steps.filter((one) => one.nodeId === "count");
  expect(rounds.map((round) => recordCalls(CALLS, view, round))).toEqual(CALLS.map((one) => [one]));
  const asked = CALLS.map((_one, index) => call(index + 1, "model"));
  expect(recordCalls(asked, view, rounds[1]!)).toEqual(asked);
});

it("tells the arguments of the call, not what the step before returned", () => {
  expect(calledWith([call(2)])).toBe("shelf: 2");
  expect(calledWith([call(2, "model")])).toBeUndefined();
  const none = call(2);
  expect(calledWith([{ ...none, call: { ...none.call, arguments: {} } } as StudioNodeCall])).toBe(
    "No arguments.",
  );
  expect(
    calledWith([{ ...none, call: { ...none.call, arguments: null } } as StudioNodeCall]),
  ).toBeUndefined();
});

it("shows the first part of arguments that were too long, in no word of the program", () => {
  const long = {
    toolName: "parse_page",
    arguments: { studioTruncated: true, preview: '{"body":"<html>', characters: 37_856 },
  };
  expect(toolCallText(long).full).toBe('parse_page({"body":"<html>… 37,856 characters)');
  expect(toolCallText({ toolName: "parse_page", arguments: { preview: "a" } }).full).toBe(
    'parse_page(preview: "a")',
  );
  // A call of an asked agent's run comes without its arguments.
  expect(toolCallText({ toolName: "ask" } as never).full).toBe("ask()");
});
