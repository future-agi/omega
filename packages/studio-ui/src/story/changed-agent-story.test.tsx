// @vitest-environment jsdom
// A turn that was cut off, in the story: the page asks the server whether Continue can still take it up, and hands Run again of
// that very turn to the composer when it cannot. Of a turn that ended it asks nothing. The bar's words: input/composer-bar-changed.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComposerProps } from "../input/Composer.js";
import { record, show, storyProps, unmountStory } from "./story.test-helpers.js";
import { turnsOf } from "./turn-model.js";
import type { Conversation } from "./useConversation.js";

const state = vi.hoisted(() => ({
  conversation: undefined as unknown,
  continues: undefined as boolean | undefined,
  asked: [] as string[],
  composer: undefined as unknown,
}));
vi.mock("../connection/ConnectionProvider.js", () => {
  const api = {
    runDrift: (runId: string) => {
      state.asked.push(runId);
      return Promise.resolve({ runId, continues: state.continues });
    },
  };
  const held = {
    connection: {
      pageLink: (hash: string) => hash,
      call: (request: (client: typeof api) => unknown) => Promise.resolve(request(api)),
    },
    epoch: 0,
    gate: { kind: "ready" },
  };
  return { useConnection: () => held, useOptionalConnection: () => undefined };
});
vi.mock("../drift/DevEvents.js", () => ({
  useDevState: () => ({ restarts: [], fullHistory: true, generation: 2 }),
}));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("../input/Composer.js", () => ({
  Composer: (props: ComposerProps) => {
    state.composer = props;
    return null;
  },
}));
vi.mock("../annotation-queues/ReviewSummary.js", () => ({ ReviewSummary: () => null }));
vi.mock("./useConversation.js", () => ({ useConversation: () => state.conversation }));
vi.mock("./StopAllTurns.js", () => ({ StopAllTurns: () => null }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("./TurnView.js", () => ({ TurnView: () => null }));

vi.setConfig({ testTimeout: 30_000 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noop = () => undefined;

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    addEventListener: noop,
    removeEventListener: noop,
  }));
  state.asked = [];
});
afterEach(() => {
  unmountStory();
  vi.unstubAllGlobals();
});

async function composerOf(status: "interrupted" | "succeeded", continues: boolean | undefined) {
  state.continues = continues;
  const run = record("run_1", "Refund A-1042");
  state.conversation = {
    ready: true,
    totals: false,
    turns: turnsOf([{ id: "run_1", createdMs: 0 }]),
    runs: new Map([
      [
        "run_1",
        { ...run, status, view: run.view === undefined ? undefined : { ...run.view, status } },
      ],
    ]),
  } satisfies Conversation;
  const again = vi.fn();
  await show(storyProps("run_1", { onRunAgain: again }));
  await act(async () => {
    await Promise.resolve();
  });
  return { props: state.composer as ComposerProps, again };
}

it("offers to run a cut-off turn again when the server says that it cannot go on", async () => {
  const { props, again } = await composerOf("interrupted", false);
  expect(state.asked).toEqual(["run_1"]);
  expect(props.phase).toMatchObject({ kind: "interrupted", changed: true });
  props.onRunAgain?.();
  expect(again).toHaveBeenCalledWith("run_1");
});

it.each([true, undefined])(
  "leaves Continue where it can go on, and with an older server (%s)",
  async (continues) => {
    const { props } = await composerOf("interrupted", continues);
    expect(props.phase).toMatchObject({ kind: "interrupted", changed: false });
  },
);

it("asks nothing of a turn that ended", async () => {
  const { props } = await composerOf("succeeded", false);
  expect(state.asked).toEqual([]);
  expect(props.phase).toEqual({ kind: "idle" });
});
