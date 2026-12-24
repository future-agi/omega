/**
 * The chat's history keeps a turn without its tool calls. After a turn that was stopped or failed, the next turn's
 * model request names the steps that turn finished, so "go on" does not do them a second time.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collector,
  createPressureController,
  lastBusyFrame,
  runSettleCleanups,
  settleTurn,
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

describe("TUI: /rewind after a turn that did not finish", () => {
  it.each(["stopped", "failed"])(
    "takes a %s turn away whole, its files and its words",
    async (end) => {
      const { controller, provider, workspaceRoot } = await createPressureController({
        autoFold: false,
        trusted: true,
      });
      const c = collector();
      const usage = { inputTokens: 100, outputTokens: 5 };
      let isLastStep = false;
      const fixture = provider as unknown as { reply: () => Promise<unknown> };
      fixture.reply = async () => {
        const sent = JSON.stringify(provider.requests.at(-1)!.messages);
        const file = sent.includes("write two") ? "two.txt" : "one.txt";
        if (sent.includes("go on") || (file === "one.txt" && sent.includes("call-one.txt")))
          return { content: "ok", usage };
        if (!sent.includes(`call-${file}`)) {
          return {
            content: "",
            toolCalls: [
              {
                id: `call-${file}`,
                name: "file_write",
                arguments: { path: file, content: "text\n" },
              },
            ],
            usage,
          };
        }
        isLastStep = true;
        if (end === "failed") throw new Error("500 Internal Server Error: fixture turn failure");
        return new Promise(() => {});
      };
      await controller.start({
        ...c.handlers,
        onApproval: (request) => void controller.resolveApproval(request.id, "once"),
      });
      controller.setWorkflowMode?.("direct");
      const at = (file: string): string => path.join(workspaceRoot, file);
      const shown = (from: number): string =>
        c.messages
          .slice(from)
          .map(({ text }) => text)
          .join("\n");

      await settleTurn(controller, c, "write one");
      controller.submit("write two");
      await vi.waitFor(() => expect(isLastStep).toBe(true), { timeout: 30_000 });
      if (end === "stopped") await controller.interrupt();
      await vi.waitFor(() => expect(lastBusyFrame(c.status)?.busy).toBe(false), {
        timeout: 30_000,
      });
      expect([existsSync(at("one.txt")), existsSync(at("two.txt"))]).toEqual([true, true]);

      let from = c.messages.length;
      controller.dispatchSlash!("/rewind 1 --both --dry-run");
      await vi.waitFor(() => expect(shown(from)).toMatch(/would rewind 1 turn\(s\)/u), {
        timeout: 30_000,
      });
      const left = /; (\d+) message\(s\) would remain/u.exec(shown(from))![1];
      from = c.messages.length;
      controller.dispatchSlash!("/rewind 1 --both --yes");
      await vi.waitFor(() => expect(shown(from)).toMatch(/Rewound 1 turn\(s\)/u), {
        timeout: 30_000,
      });
      expect(shown(from)).toContain(`${left} message(s) remain.`);
      expect([existsSync(at("one.txt")), existsSync(at("two.txt"))]).toEqual([true, false]);

      const before = provider.requests.length;
      controller.submit("go on");
      await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before), {
        timeout: 30_000,
      });
      const sent = JSON.stringify(provider.requests[before]!.messages);
      expect(sent).toContain("write one");
      expect(sent).not.toContain("write two");
      expect(sent).not.toContain(NOTE);
    },
    90_000,
  );
});
