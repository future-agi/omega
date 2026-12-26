// Which questions a conversation shows: the change stream says what waits, and the list read beside it adds the decided ones.
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { expect, it } from "vitest";
import { decisionsOf } from "./useConversation.js";

const ask = (
  id: string,
  second: number,
  status: StudioInterrupt["status"] = "pending",
  runId = "run-a",
) =>
  ({
    id,
    runId,
    status,
    updatedAt: `2026-12-26T10:00:0${second}.000Z`,
  }) as unknown as StudioInterrupt;
const shown = (items: readonly StudioInterrupt[]) =>
  items.map((item) => `${item.id} ${item.status}`).sort();

it("shows a question that is asked again only when the stream knows it, together with the end of the one before", () => {
  const before = ask("refund#1", 1);
  const listed = [
    ask("refund#1", 2, "withdrawn"),
    ask("refund#2", 2),
    ask("discount#1", 2, "resolved"),
  ];
  const store = { known: { "refund#1": before }, pending: [before] };
  expect(shown(decisionsOf(["run-a"], listed, { ...store, live: true }))).toEqual([
    "discount#1 resolved",
    "refund#1 pending",
  ]);
  const after = ask("refund#2", 2);
  const known = { "refund#1": ask("refund#1", 2, "withdrawn"), "refund#2": after };
  expect(shown(decisionsOf(["run-a"], listed, { known, pending: [after], live: true }))).toEqual([
    "discount#1 resolved",
    "refund#1 withdrawn",
    "refund#2 pending",
  ]);
  // While the stream is away, the list is all there is.
  expect(shown(decisionsOf(["run-a"], listed, { ...store, live: false }))).toEqual([
    "discount#1 resolved",
    "refund#1 withdrawn",
    "refund#2 pending",
  ]);
});

it("shows an own decision at once, and no other run's questions", () => {
  const waits = ask("refund#1", 1);
  const known = {
    "refund#1": ask("refund#1", 2, "resolved"),
    other: ask("other", 1, "pending", "b"),
  };
  expect(shown(decisionsOf(["run-a"], [], { known, pending: [waits], live: true }))).toEqual([
    "refund#1 resolved",
  ]);
});
