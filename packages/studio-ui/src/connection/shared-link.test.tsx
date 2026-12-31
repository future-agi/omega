// What the page says to who opened a shared link (`info.sharedLink`): every action is off with the server's own sentence, a
// refusal is said in that sentence alone, and the Runs page does not ask for the terminal chats.
import {
  StudioClientError,
  type StudioCallerAbility,
  type StudioClient,
  type StudioInfo,
} from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadProblemWords } from "../failure/load-problem.js";
import { notTakenWords } from "../interrupts/useDecide.js";
import { setLooksOnly } from "../run/reader-words.js";
import { listRunsOnly } from "../runs/chat-session-rows.js";
import {
  CALLER_REFUSED_REASON,
  isRefusalWords,
  refusedOnAttempt,
  refusedReason,
  SHARED_LINK_REASON,
} from "./caller-may.js";

const info = { sharedLink: true } as unknown as StudioInfo;
afterEach(() => setLooksOnly(false));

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

  it("says so when a decision or the run record is refused, and names no program that they do not run", () => {
    expect(notTakenWords(new StudioClientError(403, "host_forbidden", SHARED_LINK_REASON))).toBe(
      SHARED_LINK_REASON,
    );
    expect(notTakenWords(new StudioClientError(500, "run_failed", "it broke"))).toBe(
      "omega dev did not take the decision: it broke",
    );
  });

  it("promises neither Send nor a file to save on the card of an agent that does not load", () => {
    const error = {
      code: "module_failed" as const,
      message: "This agent did not load.",
      hint: null,
    };
    const next = () => loadProblemWords(error, "./a.ts", { hadTurns: true }).next;
    expect(next()).toContain("Send comes back");
    setLooksOnly(true);
    expect(next()).toBe("This card updates itself as soon as it loads.");
  });

  it("lists the runs without the terminal chats", async () => {
    const listRuns = vi.fn(async () => ({ runs: [], total: 0, nextOffset: null }));
    await listRunsOnly({ listRuns } as unknown as StudioClient, { limit: 20, offset: 0 });
    expect(listRuns).toHaveBeenCalledWith({ limit: 20, offset: 0 });
  });
});
