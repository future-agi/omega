// What a tab joining the shared change stream late starts from (changes-catch-up.ts): the project as the leader holds
// it, as the one snapshot a stream of its own would send, then `studio.replayed` once the leader's stream said it.
import { describe, expect, it } from "vitest";
import {
  applyStudioChangeFrame, EMPTY_STUDIO_PROJECT_STATE, parseStudioChangeFrame, STUDIO_CHANGE_DELTA, STUDIO_CHANGE_SNAPSHOT, studioChangeSnapshot,
  studioProjectState, type StudioSseFrame
} from "@omega/studio-protocol/client";
import { changesCatchUp } from "./changes-catch-up.js";

const thread = (id: string) => ({ id, name: id, entryId: "support", createdAt: "2026-10-17T10:00:00.000Z", runs: [] }) as never;
const run = (id: string, status: string) => ({ id, threadId: "t1", entryId: "support", status, toolCallWaiting: false, attempt: 1, lastCheckpointId: null,
  updatedAt: "2026-10-17T10:00:00.000Z" }) as never;
const snapshotFrame = (epoch: string, seq: number, threads: string[]): StudioSseFrame => ({
  id: `${epoch}:${seq}`, event: STUDIO_CHANGE_SNAPSHOT,
  data: JSON.stringify(studioChangeSnapshot(studioProjectState({ runs: [], threads: threads.map(thread), interrupts: [] }), epoch, seq))
});
const delta = (seq: number, body: Record<string, unknown>): StudioSseFrame => ({
  id: `e1:${seq}`, event: STUDIO_CHANGE_DELTA,
  data: JSON.stringify({ kind: STUDIO_CHANGE_DELTA, epoch: "e1", seq, runs: [], removedRunIds: [], threads: [], removedThreadIds: [], interrupts: [],
    removedInterruptIds: [], ...body })
});
const replayed: StudioSseFrame = { id: undefined, event: "studio.replayed", data: "{}" };

describe("the change stream's catch-up for a tab that joins late", () => {
  it("is nothing before the leader's snapshot came", () => {
    expect(changesCatchUp().frames()).toEqual([]);
  });

  it("is one snapshot of the project as every frame left it, numbered by the last change, then studio.replayed", () => {
    const kept = changesCatchUp();
    const frames = [snapshotFrame("e1", 2, ["t1", "t2"]), replayed, delta(3, { runs: [run("r1", "running")] }), delta(4, { removedThreadIds: ["t2"] }),
      delta(5, { runs: [run("r1", "succeeded")] })];
    for (const frame of frames) kept.push(frame);
    const [snapshot, marker, ...rest] = kept.frames();
    expect(rest).toEqual([]);
    expect(snapshot).toMatchObject({ id: "e1:5", event: STUDIO_CHANGE_SNAPSHOT });
    expect(marker).toMatchObject({ id: undefined, event: "studio.replayed" });
    expect(JSON.parse(marker!.data)).toMatchObject({ kind: "studio.replayed", lastEventId: "e1:5" });
    // A joiner applying the catch-up holds exactly what a tab that read every frame holds.
    let everyFrame = EMPTY_STUDIO_PROJECT_STATE;
    for (const frame of frames) { const change = parseStudioChangeFrame(frame); if (change !== undefined) everyFrame = applyStudioChangeFrame(everyFrame, change); }
    expect(applyStudioChangeFrame(EMPTY_STUDIO_PROJECT_STATE, parseStudioChangeFrame(snapshot!)!)).toEqual(everyFrame);
    expect(Object.keys(everyFrame.threads)).toEqual(["t1"]);
    expect(everyFrame.runs.r1?.status).toBe("succeeded");
  });

  it("a reconnect's snapshot starts it again: no studio.replayed until the new stream says it", () => {
    const kept = changesCatchUp();
    for (const frame of [snapshotFrame("e1", 2, ["t1"]), replayed, snapshotFrame("e2", 0, ["t9"])]) kept.push(frame);
    const frames = kept.frames();
    expect(frames.map((frame) => frame.event)).toEqual([STUDIO_CHANGE_SNAPSHOT]);
    expect(JSON.parse(frames[0]!.data)).toMatchObject({ epoch: "e2", seq: 0, threads: [{ id: "t9" }] });
  });
});
