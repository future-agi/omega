import { describe, expect, it, vi } from "vitest";
import { ChannelInbox } from "./channel-inbox.js";
import { createChannelStopHold } from "./channel-stop-hold.js";

describe("channel stop hold", () => {
  it("after the stop lifts, a new admission for a conversation with a held one waits behind it and is re-driven after it", async () => {
    const inbox = new ChannelInbox(), state = { stopped: true }, redriven: string[] = [];
    const admit = (eventId: string, threadKey: string) =>
      inbox.admit({ channel: "slack", installation: "fixture-installation", eventId, threadKey, payload: { text: eventId } });
    const stopHold = createChannelStopHold<{ text: string }>(() => state.stopped, item => { redriven.push(item.eventId); });
    try {
      expect(stopHold.hold(admit("a", "conversation-one"))).toBe(true);
      state.stopped = false;
      // Admitted after the resume, before the next check: it must not overtake the held message of its conversation.
      expect(stopHold.hold(admit("b", "conversation-one"))).toBe(true);
      // Another conversation has nothing held, so it runs at once.
      expect(stopHold.hold(admit("c", "conversation-two"))).toBe(false);
      await vi.waitFor(() => expect(redriven).toEqual(["a", "b"]), { timeout: 15_000, interval: 100 });
      // Nothing is held any more: the conversation runs at once again.
      expect(stopHold.hold(admit("d", "conversation-one"))).toBe(false);
    } finally { stopHold.close(); }
  }, 40_000);
  it("records when an admission was held while stopped and when the stop lifted, once, for the run it starts", async () => {
    const inbox = new ChannelInbox(), state = { stopped: true }, redriven: string[] = [];
    let clock = 1_000;
    const admit = (eventId: string, threadKey: string) =>
      inbox.admit({ channel: "slack", installation: "fixture-installation", eventId, threadKey, payload: { text: eventId } });
    const stopHold = createChannelStopHold<{ text: string }>(() => state.stopped, item => { redriven.push(item.eventId); }, () => false, () => clock);
    try {
      expect(stopHold.hold(admit("a", "conversation-one"))).toBe(true);
      // Not stopped: held only behind "a", so nothing says it waited for the stop.
      state.stopped = false;
      expect(stopHold.hold(admit("b", "conversation-one"))).toBe(true);
      // Before the stop lifts nothing is released.
      expect(stopHold.released("a")).toBeUndefined();
      clock = 9_000;
      await vi.waitFor(() => expect(redriven).toEqual(["a", "b"]), { timeout: 15_000, interval: 100 });
      expect(stopHold.released("a")).toEqual({ heldAt: 1_000, releasedAt: 9_000 });
      // Taken once: a later start of the same admission (a retry) says nothing more.
      expect(stopHold.released("a")).toBeUndefined();
      expect(stopHold.released("b")).toBeUndefined();
      expect(stopHold.released("c")).toBeUndefined();
    } finally { stopHold.close(); }
  }, 40_000);
});
