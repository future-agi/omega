// What the page says to who opened a shared link (`info.sharedLink`): every action is off with the server's own sentence, a
// refusal is said in that sentence alone, and the Runs page does not ask for the terminal chats.
import {
  StudioClientError,
  type StudioCallerAbility,
  type StudioClient,
  type StudioInfo,
} from "@omega/studio-protocol/client";
import { describe, expect, it, vi } from "vitest";
import { listRunsOnly } from "../runs/chat-session-rows.js";
import {
  CALLER_REFUSED_REASON,
  isRefusalWords,
  refusedOnAttempt,
  refusedReason,
  SHARED_LINK_REASON,
} from "./caller-may.js";

const info = { sharedLink: true } as unknown as StudioInfo;

describe("a shared link", () => {
  it("turns every action off with one sentence, whatever a caller's list says", () => {
    for (const ability of Object.keys(CALLER_REFUSED_REASON) as StudioCallerAbility[]) {
      expect(refusedReason(info, ability)).toBe("This is a shared link. It is for looking only.");
      expect(
        refusedReason(
          { ...info, caller: { name: "A", kind: "user", may: [ability] } } as StudioInfo,
          ability,
        ),
      ).toBe(SHARED_LINK_REASON);
      expect(refusedReason({} as StudioInfo, ability)).toBeNull();
    }
  });

  it("says a refusal that still happens in that sentence alone", () => {
    const refused = new StudioClientError(403, "host_forbidden", SHARED_LINK_REASON);
    expect(refusedOnAttempt(refused, "run", info)).toBe(SHARED_LINK_REASON);
    expect(isRefusalWords(SHARED_LINK_REASON)).toBe(true);
  });

  it("lists the runs without the terminal chats", async () => {
    const listRuns = vi.fn(async () => ({ runs: [], total: 0, nextOffset: null }));
    await listRunsOnly({ listRuns } as unknown as StudioClient, { limit: 20, offset: 0 });
    expect(listRuns).toHaveBeenCalledWith({ limit: 20, offset: 0 });
  });
});
