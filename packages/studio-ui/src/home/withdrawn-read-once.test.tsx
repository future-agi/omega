// @vitest-environment jsdom
// However many conversations were cut off, the start page asks for their questions once.
import type { StudioInterrupt, StudioProjectState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useWithdrawnQuestions } from "./withdrawn-questions.js";

const send = vi.hoisted(() => vi.fn());
vi.mock("../connection/ConnectionProvider.js", () => {
  const value = {
    connection: { call: (ask: (api: unknown) => unknown) => ask({ send }) },
    epoch: 1,
    gate: { kind: "ready" },
  };
  return { useConnection: () => value };
});
afterEach(() => vi.unstubAllGlobals());

const NOW = Date.now(),
  AT = new Date(NOW - 60_000).toISOString();
/** `count` conversations that stand at a run which was cut off. */
const project = (count: number): StudioProjectState => {
  const ids = Array.from({ length: count }, (_, index) => `t${index}`);
  return {
    threads: Object.fromEntries(
      ids.map((id) => [id, { id, lastRunId: `run_${id}`, lastRunStatus: "interrupted" }]),
    ),
    runs: Object.fromEntries(
      ids.map((id) => [`run_${id}`, { id: `run_${id}`, status: "interrupted", updatedAt: AT }]),
    ),
    interrupts: {},
  } as unknown as StudioProjectState;
};
const question = (id: string) =>
  ({
    id: `ask_${id}`,
    runId: `run_${id}`,
    threadId: id,
    kind: "tool",
    status: "withdrawn",
    createdAt: AT,
    updatedAt: AT,
  }) as unknown as StudioInterrupt;

it("asks once for two hundred, and for the next one alone", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let shown: readonly StudioInterrupt[] = [];
  const Page = ({ count }: { readonly count: number }) => {
    shown = useWithdrawnQuestions(project(count), NOW);
    return null;
  };
  send.mockImplementation(async (_method: string, path: string) => ({
    interrupts: path.includes("runId") ? [question("t200")] : [question("t7"), question("t40")],
  }));
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Page count={200} />));
  expect(send.mock.calls.map(([, path]) => path)).toEqual([
    "/studio/v1/interrupts?status=withdrawn",
  ]);
  expect(shown.map((item) => item.id)).toEqual(["ask_t7", "ask_t40"]);
  // Nothing was found for the others: they are not asked about again.
  await act(async () => root.render(<Page count={201} />));
  expect(send.mock.calls.map(([, path]) => path).slice(1)).toEqual([
    "/studio/v1/interrupts?status=withdrawn&runId=run_t200",
  ]);
  expect(shown.map((item) => item.id)).toContain("ask_t200");
  act(() => root.unmount());
});
