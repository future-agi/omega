// An answer sent the moment its question arrives, at each moment of the run's way to "waiting". The run's status is what Studio has recorded.
import { describe, expect, it } from "vitest";
import { answerWhenItWaits } from "./answer-when-it-waits.js";

class Refused extends Error {}

/** A run that Studio still records as running. `on` is called at each step, so a test can let the run settle exactly there. */
function thread(on: (step: "refused" | "looked", count: number) => void, settleMs = 5_000) {
  const now = { status: "running", tries: 0, looks: 0, taken: 0, left: false };
  const answer = async () => {
    now.tries += 1;
    if (now.status === "waiting") {
      now.taken += 1;
      return "taken";
    }
    on("refused", now.tries);
    throw new Refused("no run waits");
  };
  const sent = () =>
    answerWhenItWaits(answer, {
      tooEarly: (error) => error instanceof Refused,
      runs: async () => {
        const runs = now.status === "running";
        now.looks += 1;
        on("looked", now.looks);
        return runs;
      },
      gone: () => now.left,
      settleMs,
    });
  return { now, sent };
}

describe("an answer that comes a moment too early", () => {
  it("is taken when the run begins to wait between the refused try and the look for a running run", async () => {
    const { now, sent } = thread((step) => {
      if (step === "refused") now.status = "waiting";
    });
    await expect(sent()).resolves.toBe("taken");
    expect([now.tries, now.looks, now.taken]).toEqual([2, 1, 1]);
  });

  it("waits while the run is still on its way, and is taken once", async () => {
    const { now, sent } = thread((step, count) => {
      if (step === "looked" && count === 2) now.status = "waiting";
    });
    await expect(sent()).resolves.toBe("taken");
    expect([now.tries, now.taken]).toEqual([3, 1]);
  });

  it("is refused at once, after one more try, when the run has ended and nothing waits", async () => {
    const { now, sent } = thread(() => {
      now.status = "succeeded";
    });
    const began = Date.now();
    await expect(sent()).rejects.toBeInstanceOf(Refused);
    expect([now.tries, now.looks, now.taken]).toEqual([2, 2, 0]);
    expect(Date.now() - began).toBeLessThan(1_000);
  });

  it("gives up with its time, when the client leaves, and on any other error", async () => {
    const slow = thread(() => undefined, 250);
    await expect(slow.sent()).rejects.toBeInstanceOf(Refused);
    expect(slow.now.tries).toBeLessThan(5);
    const left = thread(() => {
      left.now.left = true;
    });
    await expect(left.sent()).rejects.toBeInstanceOf(Refused);
    expect(left.now.tries).toBe(1);
    let tries = 0;
    const broken = answerWhenItWaits(
      async () => {
        tries += 1;
        throw new Error("the store is gone");
      },
      {
        tooEarly: (error) => error instanceof Refused,
        runs: async () => true,
        gone: () => false,
        settleMs: 5_000,
      },
    );
    await expect(broken).rejects.toThrow("the store is gone");
    expect(tries).toBe(1);
  });
});
