import { describe, expect, it, vi } from "vitest";
import { runAgent } from "./framework.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import { RuntimeCuriosity } from "./runtime-curiosity.js";
import { RuntimeForaging } from "./runtime-foraging.js";
import { SuccessfulCallMemory } from "./runtime-tool-guidance.js";
import { tool } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { JsonObject, JsonValue, Message, ModelProvider, ToolCall } from "./types.js";
import { RuntimePressure } from "./war-pressure.js";

const outcome = (args: JsonObject, content: JsonValue = "Email sent.", ok = true) => ({
  call: { id: "same-id", name: "send_mail", arguments: args },
  result: { id: "same-id", name: "send_mail", ok, content },
});

describe("SuccessfulCallMemory", () => {
  it("counts a successful call with new arguments once, whatever its answer and the order of its keys", () => {
    const memory = new SuccessfulCallMemory();
    expect(memory.observeTurn([outcome({ to: "a", mail: { subject: "Hi", text: "Hello" } })])).toBe(
      true,
    );
    expect(memory.observeTurn([outcome({ mail: { text: "Hello", subject: "Hi" }, to: "a" })])).toBe(
      false,
    );
    expect(memory.observeTurn([outcome({ to: "b", mail: { subject: "Hi", text: "Hello" } })])).toBe(
      true,
    );
    memory.clear();
    expect(memory.observeTurn([outcome({ to: "b", mail: { subject: "Hi", text: "Hello" } })])).toBe(
      true,
    );
  });

  it("does not count failures, also when the tool reports them in its answer, nor a suppressed repeat", () => {
    const memory = new SuccessfulCallMemory();
    expect(
      memory.observeTurn([
        outcome({ to: "a" }, null, false),
        outcome({ to: "b" }, { ok: false, error: "no such mailbox" }),
      ]),
    ).toBe(false);
    expect(memory.observeTurn([{ ...outcome({ to: "c" }), repeatSuppressed: true }])).toBe(false);
    expect(memory.observeTurn([outcome({ to: "a" })])).toBe(true);
  });

  it("records every call of a turn, not only the first new one", () => {
    const memory = new SuccessfulCallMemory();
    memory.observeTurn([outcome({ to: "a" }), outcome({ to: "b" })]);
    expect(memory.observeTurn([outcome({ to: "b" })])).toBe(false);
  });

  it("counts a call that finds the memory full as new, and still knows the calls it remembers", () => {
    const memory = new SuccessfulCallMemory(1);
    memory.observeTurn([outcome({ to: "a" })]);
    expect(memory.observeTurn([outcome({ to: "b" })])).toBe(true);
    expect(memory.observeTurn([outcome({ to: "b" })])).toBe(true);
    expect(memory.observeTurn([outcome({ to: "a" })])).toBe(false);
  });
});

/** Runs an agent whose stub model answers from its transcript, and counts what the tool did for each argument. */
async function run(
  next: (messages: readonly Message[], call: number) => ToolCall[],
  stuckRepeatCount = 4,
  answer: () => JsonValue = () => "Email sent.",
) {
  const sent = new Map<string, number>();
  let calls = 0;
  const provider: ModelProvider = {
    id: "stub",
    supports: ["text"],
    async generate({ messages }) {
      calls += 1;
      const toolCalls = next(messages, calls);
      return toolCalls.length > 0 ? { content: "", toolCalls } : { content: "All mails are sent." };
    },
  };
  const trace = new InMemoryTraceSink();
  await runAgent(
    {
      name: "Mailer",
      instructions: "Send one mail to each customer.",
      model: "stub",
      tools: [
        tool({
          name: "send_mail",
          description: "Send one mail.",
          inputSchema: { to: "string" },
          execute: ({ to }: { to: string }) => {
            sent.set(to, (sent.get(to) ?? 0) + 1);
            return answer();
          },
        }),
      ],
    },
    "Write to every customer.",
    {
      providers: [provider],
      trace,
      maxTurns: 100,
      contextManager: new RuntimeContextManager({
        thresholds: {
          compactAtTokenFraction: 0.7,
          consolidateAtEpisodicPressure: 1_000_000,
          stuckRepeatCount,
          stallTurns: 6,
          maxFreshStarts: 3,
        },
      }),
    },
  );
  const kinds = trace.events.map((event) => event.kind);
  return {
    sent,
    calls,
    freshStarts: kinds.filter((kind) => kind === "context.fresh_start").length,
    escalated: kinds.includes("context.escalated"),
  };
}

const customers = Array.from({ length: 9 }, (_, index) => `customer-${index + 1}`);
const doneIn = (messages: readonly Message[]) =>
  new Set(messages.flatMap((message) => message.toolCalls ?? []).map((call) => call.arguments.to));

describe("a run that does the same step for many different things", () => {
  it("sends one mail to each customer when the tool answers every call the same", async () => {
    const { sent, freshStarts } = await run((messages, call) => {
      const to = customers.find((customer) => !doneIn(messages).has(customer));
      return to === undefined ? [] : [{ id: `call-${call}`, name: "send_mail", arguments: { to } }];
    });
    expect([...sent]).toEqual(customers.map((customer) => [customer, 1]));
    expect(freshStarts).toBe(0);
  });

  it("stops a real loop as before: the same call with the same answer", async () => {
    const loop = (_: readonly Message[], call: number) => [
      { id: `call-${call}`, name: "send_mail", arguments: { to: "customer-1" } },
    ];
    // By the stall rule alone: the first call is progress, six more are not; three fresh starts, then the run stops.
    expect(await run(loop, 1_000)).toMatchObject({ calls: 28, freshStarts: 3, escalated: true });
    expect(await run(loop)).toMatchObject({ calls: 16, freshStarts: 3, escalated: true });
  });

  it("begins anew after a fresh start, whose brief names the finished steps", async () => {
    const briefs = new Set<string>();
    const { freshStarts, escalated } = await run((messages, call) => {
      const brief = messages
        .map(({ content }) => String(content))
        .find((t) => t.includes("[FRESH-START"));
      if (brief !== undefined) briefs.add(brief);
      const made = messages.flatMap((message) => message.toolCalls ?? []).length;
      const to = customers[brief === undefined ? Math.min(made, 6) : made];
      return to === undefined ? [] : [{ id: `call-${call}`, name: "send_mail", arguments: { to } }];
    });
    // Seven mails, then the last one again until the run counts as stuck. The seven are progress in the new attempt too.
    expect({ freshStarts, escalated }).toEqual({ freshStarts: 1, escalated: false });
    expect(briefs.size).toBe(1);
    const [, list = ""] = [...briefs][0]!.split("[STEPS ALREADY DONE]");
    for (const customer of customers.slice(0, 7))
      expect(list).toContain(`send_mail(to: ${customer})`);
    expect(list).not.toContain("customer-8");
  });

  it("stops a run that only fails, also with new arguments each time", async () => {
    const fail = (_: readonly Message[], call: number) => [
      { id: `call-${call}`, name: "send_mail", arguments: { to: `customer-${call}` } },
    ];
    expect(
      await run(fail, 4, () => {
        throw new Error("mail server is down");
      }),
    ).toMatchObject({ freshStarts: 3, escalated: true });
  });

  it("keeps a new answer to the same call as progress", async () => {
    let round = 0;
    const poll = (_: readonly Message[], call: number) =>
      call > 20 ? [] : [{ id: `call-${call}`, name: "send_mail", arguments: { to: "customer-1" } }];
    expect(await run(poll, 1_000, () => `${round++} of 20 delivered`)).toMatchObject({
      freshStarts: 0,
      escalated: false,
    });
  });

  it("is progress for curiosity, foraging and pressure too, and the same step again is not", async () => {
    const curiosity = new RuntimeCuriosity({ baseSeed: 7 });
    const foraging = new RuntimeForaging({ searchPort: { id: "none", search: async () => [] } });
    const pressure = new RuntimePressure();
    const observed = vi.spyOn(curiosity, "observeTurn");
    const foraged = vi.spyOn(foraging, "forageIfNeeded");
    const pressed = vi.spyOn(pressure, "observeTurn");
    const steps = ["customer-1", "customer-2", "customer-3", "customer-3"];
    let calls = 0;
    const provider: ModelProvider = {
      id: "stub",
      supports: ["text"],
      async generate() {
        const to = steps[calls++];
        return to === undefined
          ? { content: "All mails are sent." }
          : {
              content: "",
              toolCalls: [{ id: `call-${calls}`, name: "send_mail", arguments: { to } }],
            };
      },
    };
    const mail = tool({
      name: "send_mail",
      description: "Send one mail.",
      inputSchema: { to: "string" },
      execute: () => "Email sent.",
    });
    await runAgent(
      {
        name: "Mailer",
        instructions: "Send one mail to each customer.",
        model: "stub",
        tools: [mail],
      },
      "Write to every customer.",
      { providers: [provider], maxTurns: 10, curiosity, foraging, pressure },
    );
    expect(observed.mock.calls.map(([turn]) => turn.progressed)).toEqual([true, true, true, false]);
    expect(foraged.mock.calls.map(([turn]) => turn.fok)).toEqual([0.7, 0.7, 0.7, 0.2]);
    expect(pressed.mock.calls.map(([turn]) => turn.progressDelta)).toEqual([0.6, 0.6, 0.6, 0]);
  });
});
