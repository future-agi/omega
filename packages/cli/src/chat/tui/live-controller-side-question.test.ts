/**
 * The questions beside the chat (`/btw`) and the instructions for it (`/side`), on the REAL controller: what the model is asked, and what of it
 * reaches the chat.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  lastUserText,
  runSettleCleanups,
  settleTurn,
  startPressureController,
  systemText,
} from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

const words = (request: { readonly messages: unknown }): string => JSON.stringify(request.messages);

describe("a question beside the chat", () => {
  it("is one real model request with the question, the chat so far and no tools, and a follow-up knows the thread", async () => {
    const { controller, provider, c } = await startPressureController(false);
    await settleTurn(controller, c, "the zebra rollout ships Friday");
    const [before, said] = [provider.requests.length, c.messages.length];

    const answer = await controller.askBeside!("SIDE-ONE what is a monad?", { thread: [] });
    expect(answer.length).toBeGreaterThan(0);
    const asked = provider.requests.slice(before);
    expect(asked).toHaveLength(1);
    expect(lastUserText(asked[0]!)).toContain("SIDE-ONE what is a monad?");
    expect(words(asked[0]!)).toContain("the zebra rollout ships Friday");
    expect(asked[0]!.tools).toEqual([]);

    await controller.askBeside!("SIDE-TWO and in one line?", {
      thread: [{ question: "SIDE-ONE what is a monad?", answer }],
    });
    const followUp = provider.requests.at(-1)!;
    expect(lastUserText(followUp)).toContain("SIDE-TWO and in one line?");
    expect(words(followUp)).toContain("SIDE-ONE what is a monad?");
    expect(followUp.tools).toEqual([]);

    // Neither the screen of the chat nor its next turn has heard of it.
    expect(c.messages).toHaveLength(said);
    await settleTurn(controller, c, "and after Friday?");
    const main = provider.requests.find((request) =>
      lastUserText(request).includes("and after Friday?"),
    );
    expect(words(main!)).toContain("the zebra rollout ships Friday");
    expect(words(main!)).not.toMatch(/SIDE-ONE|SIDE-TWO/u);
  }, 60_000);

  it("says why there is no answer, and leaves the chat as it was", async () => {
    const { controller, c } = await startPressureController(false);
    const said = c.messages.length;
    const stop = new AbortController();
    stop.abort(new Error("nobody waits any more"));
    await expect(
      controller.askBeside!("why?", { thread: [], signal: stop.signal }),
    ).rejects.toThrow();
    expect(c.messages).toHaveLength(said);
  }, 60_000);
});

describe("/side <note>", () => {
  it("reaches the model with the next message, as an instruction", async () => {
    const { controller, provider, c } = await startPressureController(false);
    const before = provider.requests.length;
    controller.dispatchSlash!("/side always answer in French");
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(/side note added/u), {
      timeout: 10_000,
    });
    expect(provider.requests).toHaveLength(before);

    await settleTurn(controller, c, "hello there");
    const turn = provider.requests.find((request) => lastUserText(request).includes("hello there"));
    expect(words(turn!)).toContain("always answer in French");
  }, 60_000);
});
