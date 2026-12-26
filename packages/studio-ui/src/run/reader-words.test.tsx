// How the page names its reader. At omega dev it is "you", in every list, step and call. Who opened a shared link can only look:
// no place says there that something waits for them or that they decided it, and the connection knows which page it is before it is shown.
import type { StudioInfo } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalWords, TOOL_STATUS_WORDS } from "../calls/call-words.js";
import { statusWords } from "../calls/trace-rows.js";
import { runResult } from "../chat/graph-runs.js";
import { StudioConnection } from "../connection/connection.js";
import { TOOL_CALL_LOOK } from "../graph/map-tool-calls.js";
import { elsewhereWords } from "../interrupts/DecisionCard.js";
import { decidedSentence } from "../render/decided-sentence.js";
import { NewStepsPill } from "../story/NewStepsPill.js";
import { decisionWords } from "../story/step-rows.js";
import { groupLine, groupWait } from "../story/StepsGroup.js";
import { runLine, timeWords } from "../story/run-line.js";
import { SpawnDecided } from "../subagents/spawn-decided.js";
import { subagentChipTitle, subagentChipWords } from "../subagents/subagent-chip.js";
import { subagentNoneWords } from "../subagents/subagent-rows.js";
import { STATUS_FILTERS } from "../threads/thread-words.js";
import { starterWho } from "./StartedBy.js";
import { NODE_STATUS_LOOK, runStatusLook } from "./status.js";
import { onlyLooks, setLooksOnly } from "./reader-words.js";

afterEach(() => {
  setLooksOnly(false);
  vi.unstubAllGlobals();
});

type Wait = Parameters<typeof statusWords>[0];
const wait = (status: string) =>
  ({ kind: "wait", status, withdrawn: false, decision: null }) as unknown as Wait;
const run = (steps: object[]) =>
  ({ status: "waiting", output: null, steps }) as unknown as Parameters<typeof runResult>[0];
const totals = { wallMs: 5000, agentMs: 2000, humanWaitMs: 3000, idleMs: 0 } as never;

/** What each place of the page says about something that waits, or waited, for a person. */
const said = (): string[] => [
  NODE_STATUS_LOOK.waiting.word,
  runStatusLook("waiting").word,
  TOOL_CALL_LOOK.waiting.word,
  TOOL_STATUS_WORDS.waiting,
  STATUS_FILTERS.find((filter) => filter.value === "waiting")!.label,
  runLine({ status: "waiting", totals: undefined }).word,
  statusWords(wait("waiting")),
  runResult(run([])),
  runResult(run([{ nodeId: "gate", kind: "agent", status: "waiting" }])),
  groupLine("Desk", [], undefined, false, "waiting"),
  timeWords(totals),
  groupWait(totals, false)!,
  subagentChipWords({ total: 0, running: 0, waiting: 1 } as never),
  subagentChipWords({ total: 3, running: 0, waiting: 1 } as never),
  renderToStaticMarkup(<NewStepsPill count={0} waiting onFollow={() => undefined} />),
  statusWords(wait("waited")),
  TOOL_STATUS_WORDS.waited,
];

describe("what waits for a person", () => {
  it("waits for you at omega dev", () => {
    for (const words of said()) expect(words).toMatch(/[Ww]ait(?:ing|ed) for you/);
    expect(runResult(run([{ nodeId: "gate", kind: "agent", status: "waiting" }]))).toMatch(
      /^Waiting for you at /,
    );
  });

  it("waits for an answer, and never for the reader, on a shared link", () => {
    setLooksOnly(true);
    for (const words of said()) {
      expect(words).toMatch(/[Ww]ait(?:ing|ed) for an answer/);
      expect(words).not.toMatch(/\byou\b/);
    }
  });

  it("was decided, stopped and started by you at omega dev, by the owner on a shared link", () => {
    const rejected = { total: 0, refused: 0, notStarted: 1, rejected: 1 } as never;
    const words = () => [
      decisionWords("approve", "local"),
      elsewhereWords({ decision: "reject", actor: "local" } as never),
      approvalWords({ reviewerId: "local" } as never),
      decidedSentence({ kind: "approval", nodeId: "gate", approved: true })!,
      decidedSentence({ kind: "wait", nodeId: "gate", value: "yes" })!,
      starterWho({ kind: "person" } as never)!,
      subagentChipWords(rejected),
      subagentChipTitle(rejected, []),
      subagentNoneWords({ count: 1, rejected: 1, reasons: [] } as never),
      renderToStaticMarkup(<SpawnDecided toolName="spawn" rejected reason={null} />),
    ];
    for (const said of words()) expect(said).toMatch(/\b[Yy]ou\b/);
    setLooksOnly(true);
    for (const said of words()) {
      expect(said).toMatch(/\b[Tt]he owner\b/);
      expect(said).not.toMatch(/\b[Yy]ou\b/);
    }
  });

  it("is told by the server's first answer, before the page shows anything", async () => {
    const heard: (string | boolean)[] = [];
    const answer = (more: object) =>
      vi.stubGlobal("fetch", async () =>
        Response.json({ supported: ["1.0"], server: { name: "omega dev" }, ...more }),
      );
    const open = async (more: object) => {
      answer(more);
      const connection = new StudioConnection("http://127.0.0.1:4190", "k");
      connection.subscribe(() => heard.push(onlyLooks(), NODE_STATUS_LOOK.waiting.word));
      expect((await connection.probe()).kind).toBe("ready");
      return connection.info as StudioInfo;
    };
    await open({ sharedLink: true });
    await open({});
    expect(heard).toEqual([true, "Waiting for an answer", false, "Waiting for you"]);
  });
});
