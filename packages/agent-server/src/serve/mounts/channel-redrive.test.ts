import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "@omega/studio-protocol/client";
import { ChannelInbox, type ChannelInboxItem } from "./channel-inbox.js";
import { recoverChannelRun } from "./channel-run-recovery.js";

type Redrive = { failed(item: ChannelInboxItem<{ text: string }>): void; close(): void };
type Factory = (schedule: (item: ChannelInboxItem<{ text: string }>) => void, options: {
  inbox: ChannelInbox; draining: () => boolean; stopped: () => boolean; hold?: (item: ChannelInboxItem<{ text: string }>) => boolean;
}) => Redrive;

// A missing implementation fails each named test, not import collection during RED.
async function load(): Promise<Factory> {
  const modulePath = "./channel-redrive.ts";
  const module = await import(modulePath).catch(() => undefined);
  expect(module?.createChannelRedrive, "channel re-drive must be implemented").toBeTypeOf("function");
  return module!.createChannelRedrive;
}

afterEach(() => { vi.useRealTimers(); });

function fixture() {
  const inbox = new ChannelInbox(), state = { draining: false, stopped: false };
  const admit = (eventId = "event-1", thread = "conversation-1") =>
    inbox.admit({ channel: "slack", installation: "fixture-installation", eventId, threadKey: thread, payload: { text: eventId } });
  return { inbox, state, admit };
}

describe("channel re-drive", () => {
  it("re-drives a failed admission after 30 s, then 2 min, then 10 min, and at most three times", async () => {
    const createChannelRedrive = await load();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { inbox, state, admit } = fixture(), scheduled: string[] = [];
    const redrive = createChannelRedrive(item => { scheduled.push(item.eventId); }, { inbox, draining: () => state.draining, stopped: () => state.stopped });
    const item = admit();
    try {
      redrive.failed(item);
      vi.advanceTimersByTime(29_999); expect(scheduled).toEqual([]);
      vi.advanceTimersByTime(1); expect(scheduled).toEqual(["event-1"]);
      redrive.failed(item);
      vi.advanceTimersByTime(119_999); expect(scheduled).toHaveLength(1);
      vi.advanceTimersByTime(1); expect(scheduled).toHaveLength(2);
      redrive.failed(item);
      vi.advanceTimersByTime(599_999); expect(scheduled).toHaveLength(2);
      vi.advanceTimersByTime(1); expect(scheduled).toHaveLength(3);
      // A fourth failure in the same process leaves the admission pending for the next start.
      redrive.failed(item);
      vi.advanceTimersByTime(24 * 60 * 60_000); expect(scheduled).toHaveLength(3);
      expect(inbox.get(item)?.state).toBe("admitted");
    } finally { redrive.close(); }
  });

  it("keeps one pending re-drive per admission and does not re-drive one that completed meanwhile", async () => {
    const createChannelRedrive = await load();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { inbox, state, admit } = fixture(), scheduled: string[] = [];
    const redrive = createChannelRedrive(item => { scheduled.push(item.eventId); }, { inbox, draining: () => state.draining, stopped: () => state.stopped });
    const one = admit("event-1"), two = admit("event-2", "conversation-2");
    try {
      redrive.failed(one); redrive.failed(one); redrive.failed(two);
      inbox.deliver(two);
      vi.advanceTimersByTime(30_000);
      expect(scheduled).toEqual(["event-1"]);
      // A delivered admission arms nothing.
      redrive.failed(two); vi.advanceTimersByTime(30 * 60_000);
      expect(scheduled).toEqual(["event-1"]);
    } finally { redrive.close(); }
  });

  it("close and drain cancel pending re-drives", async () => {
    const createChannelRedrive = await load();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { inbox, state, admit } = fixture(), scheduled: string[] = [];
    const redrive = createChannelRedrive(item => { scheduled.push(item.eventId); }, { inbox, draining: () => state.draining, stopped: () => state.stopped });
    const item = admit();
    redrive.failed(item);
    state.draining = true; vi.advanceTimersByTime(30_000);
    expect(scheduled).toEqual([]);
    // A failure while draining arms nothing either.
    redrive.failed(item); state.draining = false; vi.advanceTimersByTime(30 * 60_000);
    expect(scheduled).toEqual([]);
    redrive.failed(item); expect(vi.getTimerCount()).toBe(1);
    redrive.close(); expect(vi.getTimerCount()).toBe(0);
    redrive.failed(item); vi.advanceTimersByTime(30 * 60_000);
    expect(scheduled).toEqual([]); expect(inbox.get(item)?.state).toBe("admitted");
  });

  it("a re-drive due while the deployment is stopped goes to the stop hold, and without one stays pending", async () => {
    const createChannelRedrive = await load();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { inbox, state, admit } = fixture(), scheduled: string[] = [], held: string[] = [];
    const withHold = createChannelRedrive(item => { scheduled.push(item.eventId); },
      { inbox, draining: () => state.draining, stopped: () => state.stopped, hold: item => { held.push(item.eventId); return true; } });
    const without = createChannelRedrive(item => { scheduled.push(item.eventId); }, { inbox, draining: () => state.draining, stopped: () => state.stopped });
    try {
      withHold.failed(admit("event-1")); without.failed(admit("event-2", "conversation-2"));
      state.stopped = true; vi.advanceTimersByTime(30_000);
      expect(held).toEqual(["event-1"]); expect(scheduled).toEqual([]);
      expect(inbox.pending("slack", "fixture-installation").map(item => item.eventId)).toEqual(["event-1", "event-2"]);
    } finally { withHold.close(); without.close(); }
  });

  it("an attempted admission with no matching run is dead-lettered on re-drive, not run again", async () => {
    const createChannelRedrive = await load();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { inbox, state, admit } = fixture();
    const runOnThread = vi.fn(async () => { throw new Error("Studio unavailable"); });
    // Studio lists no run carrying this admission's stamp: the earlier POST never reached it, or its run is gone.
    const client = { threadRuns: async () => ({ runs: [] }), getRun: vi.fn(), runOnThread } as unknown as StudioClient;
    const failures: unknown[] = [];
    const attempt = (item: ChannelInboxItem<{ text: string }>) => recoverChannelRun(client, inbox, item,
      { threadId: "thread-1", entryId: "greet", input: item.payload.text, idempotencyKey: `key-${item.eventId}` });
    const redrive: Redrive = createChannelRedrive(item => {
      void attempt(item).catch(error => { failures.push(error); redrive.failed(item); });
    }, { inbox, draining: () => state.draining, stopped: () => state.stopped });
    const item = admit();
    try {
      // The first attempt records its run attempt, then the POST fails.
      await attempt(item).catch(error => { failures.push(error); redrive.failed(item); });
      expect(runOnThread).toHaveBeenCalledTimes(1); expect(inbox.get(item)?.runAttempted).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(inbox.get(item)?.state).toBe("dead-lettered"));
      expect(runOnThread).toHaveBeenCalledTimes(1); expect(failures).toHaveLength(2);
      // A dead-lettered admission is not re-driven again.
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(runOnThread).toHaveBeenCalledTimes(1); expect(failures).toHaveLength(2);
    } finally { redrive.close(); }
  });
});
