/**
 * The chat's history keeps a turn without its tool calls. After a turn that was stopped or failed, the next turn's
 * model request names the steps that turn finished, so "go on" does not do them a second time.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  lastBusyFrame,
  runSettleCleanups,
  startPressureController,
} from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

const FACT = "The parcel for the north office went out";
const NOTE = "[unfinished turn]";
interface Sent {
  readonly role: string;
  readonly text: string;
}

/** One finished `remember` call, then `second`; the turns after it answer with "ok". */
async function afterOneStep(second: () => Promise<unknown>) {
  const { controller, provider, c } = await startPressureController(false);
  // The controller holds the provider's own methods, so the fixture's private reply step is replaced.
  const fixture = provider as unknown as { reply: () => Promise<unknown> };
  const reply = fixture.reply.bind(provider);
  let calls = 0;
  let ended = false;
  fixture.reply = async () => {
    calls += 1;
    if (ended) return reply();
    return calls === 1
      ? {
          content: "",
          toolCalls: [{ id: "t1", name: "remember", arguments: { fact: FACT } }],
          usage: { inputTokens: 100, outputTokens: 5 },
        }
      : second();
  };
  controller.submit("send the parcels");
  await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2), { timeout: 30_000 });
  const goOn = async (): Promise<Sent[]> => {
    await vi.waitFor(() => expect(lastBusyFrame(c.status)?.busy).toBe(false), { timeout: 30_000 });
    ended = true;
    const before = provider.requests.length;
    controller.submit("go on");
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before), {
      timeout: 30_000,
    });
    return provider.requests[before]!.messages.map(({ role, content }) => ({
      role,
      text: typeof content === "string" ? content : JSON.stringify(content),
    }));
  };
  return { controller, goOn };
}

function expectTheStepOnce(messages: Sent[]): void {
  const notes = messages.filter(({ text }) => text.includes(NOTE));
  expect(notes).toHaveLength(1);
  expect(notes[0]!.text).toContain("[STEPS ALREADY DONE]");
  expect(notes[0]!.text).toMatch(/- "remember\(fact: The parcel for the north office went out/);
  // The assistant says it, so that user and assistant go on taking turns.
  expect(notes[0]!.role).toBe("assistant");
  const talk = messages.filter(({ role }) => role === "user" || role === "assistant");
  expect(talk.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
  expect(talk.at(-1)!.text).toContain("go on");
}

describe("TUI: the finished steps of a turn that did not finish", () => {
  it("a stopped turn: the next request names them", async () => {
    const { controller, goOn } = await afterOneStep(() => new Promise(() => {}));
    await controller.interrupt();
    expectTheStepOnce(await goOn());
  }, 90_000);

  it("a failed turn: the next request names them", async () => {
    const { goOn } = await afterOneStep(async () => {
      throw new Error("500 Internal Server Error: fixture turn failure");
    });
    expectTheStepOnce(await goOn());
  }, 90_000);
});
