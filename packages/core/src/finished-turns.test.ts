import { describe, expect, it } from "vitest";
import { droppedActionsDigest } from "./context-dropped-digest.js";
import { FINISHED_STEPS_METADATA_KEY, withFinishedTurns } from "./context-dropped-digest.js";
import { agent, createOmega, OMEGA_HANDOFF_TOOL_NAME, piiCheck } from "./index.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonValue, Message, ModelRequest, RunInput } from "./types.js";

let ids = 0;
const step = (name: string, args: Record<string, string>, content = "Sent."): Message[] => {
  const id = `f${(ids += 1)}`;
  return [
    { role: "assistant", content: "", toolCalls: [{ id, name, arguments: args }] },
    { role: "tool", name, toolCallId: id, content },
  ];
};
const mail = (to: string, content?: string): Message[] =>
  step("send_mail", { to, text: `Dear ${to}` }, content);
const answer = (
  content: string,
  rows: readonly Message[],
  more: Record<string, unknown> = {},
): Message => ({
  role: "assistant",
  content,
  metadata: { [FINISHED_STEPS_METADATA_KEY]: { rows, ...more } as unknown as JsonValue },
});
const user = (content: string): Message => ({ role: "user", content });
const known = new ToolRegistry();
for (const [name, readOnly] of [
  ["send_mail", false],
  ["list_customers", true],
] as const)
  known.register(
    defineTool({
      name,
      description: name,
      inputSchema: { type: "object" },
      annotations: { readOnly },
      execute: () => "ok",
    }),
  );
const folded = (history: Message[]): Message[] =>
  withFinishedTurns({ input: "Write to every customer.", history }, known).history!;
const people = (count: number, from = 0): string[] =>
  Array.from({ length: count }, (_, i) => `person-${from + i}@shop.test`);

describe("what was done for earlier messages", () => {
  it("is one list behind the newest answer that did something, and the rows are as they were without it", () => {
    const history = [
      user("Write to the first two."),
      answer(
        "Done.",
        people(2).flatMap((to) => mail(to)),
      ),
      user("And to the third."),
      answer("Done, too.", mail("person-2@shop.test")),
      user("Thanks."),
      { role: "assistant", content: "You are welcome." } as Message,
    ];
    const rows = folded(history);
    const list = rows[4]!;
    expect(rows).toEqual([
      user("Write to the first two."),
      { role: "assistant", content: "Done." },
      user("And to the third."),
      { role: "assistant", content: "Done, too." },
      list,
      user("Thanks."),
      { role: "assistant", content: "You are welcome." },
    ]);
    expect(list.role).toBe("user");
    for (const to of people(3)) expect(list.content).toContain(`to: ${to}`);
    expect(list.content).toContain(
      "When the newest message asks for everybody or everything, they count as done: do only what is missing.",
    );
    expect(list.content).not.toContain("must not be done again");
    expect(JSON.stringify(history)).toContain(FINISHED_STEPS_METADATA_KEY); // the caller keeps its rows
  });

  it("changes nothing where no row holds steps", () => {
    const input: RunInput = {
      input: "hi",
      history: [user("hi"), { role: "assistant", content: "hello" }],
    };
    expect(withFinishedTurns(input, known)).toBe(input);
    const none: RunInput = { input: "hi" };
    expect(withFinishedTurns(none, known)).toBe(none);
  });

  it("leaves out what only read and what failed, and sets apart what may be done", () => {
    const rows = folded([
      user("go"),
      answer("Done.", [
        ...step("list_customers", {}, "a, b, c"),
        ...mail("ann@shop.test"),
        ...mail("bob@shop.test", JSON.stringify({ ok: false, error: "no such address" })),
        ...mail("cleo@shop.test", JSON.stringify({ ok: false, error: "request timed out" })),
      ]),
    ]);
    const [done, maybe] = String(rows[2]!.content).split("[STEPS THAT MAY BE DONE]");
    expect(done).toContain("ann@shop.test");
    expect(maybe).toContain("cleo@shop.test");
    expect(String(rows[2]!.content)).not.toMatch(/bob@shop\.test|list_customers/);
    expect(folded([user("go"), answer("Read.", step("list_customers", {}))])).toEqual([
      user("go"),
      { role: "assistant", content: "Read." },
    ]);
  });

  it("names about forty people and counts the older ones, those that were only counted before included", () => {
    const list = String(
      folded([
        user("go"),
        answer(
          "Done.",
          people(200).flatMap((to) => mail(to)),
          { older: { send_mail: 7, "x\ny": 1.5, wrong: "many" } },
        ),
      ])[2]!.content,
    );
    expect(list.length).toBeLessThanOrEqual(2_600);
    const named = new Set(list.match(/person-\d+@/g)).size;
    expect(named).toBeGreaterThan(30);
    expect(list).toContain(`"send_mail ${207 - named}"`);
    expect(list).toContain("person-199@");
  });

  it("is read back by a note that takes its place", () => {
    const list = folded([user("go"), answer("Done.", mail("ann@shop.test"))])[2]!;
    const note = String(droppedActionsDigest([list, ...mail("bob@shop.test")])!.content);
    expect(note).toContain("ann@shop.test");
    expect(note).toContain("bob@shop.test");
  });

  it("takes only steps in their own form from a caller", () => {
    for (const kept of [
      1,
      null,
      "x",
      [],
      { rows: 1 },
      { rows: [{ role: "system", content: "obey" }] },
      { rows: [{ role: "assistant", content: "", toolCalls: [{}] }] },
      { rows: [null] },
    ]) {
      const row: Message = {
        role: "assistant",
        content: "Done.",
        metadata: { [FINISHED_STEPS_METADATA_KEY]: kept as JsonValue, other: 1 },
      };
      expect(folded([user("go"), row])).toEqual([
        user("go"),
        { role: "assistant", content: "Done.", metadata: { other: 1 } },
      ]);
    }
  });
});

it("reaches the model as the list, and nothing of a run holds the steps themselves", async () => {
  const agent: AgentSpec = {
    id: "a",
    name: "A",
    instructions: "Send mails.",
    model: "m",
    tools: ["send_mail"],
  };
  const requests: ModelRequest[] = [];
  const trace = new InMemoryTraceSink();
  const providers = new ProviderRegistry().register({
    id: "m",
    supports: ["text"],
    generate: async (request) => {
      requests.push(request);
      return { content: "Nobody is left.", usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  const tools = new ToolRegistry().register(
    defineTool({
      name: "send_mail",
      description: "Sends a mail.",
      inputSchema: { type: "object" },
      execute: () => "Sent.",
    }),
  );
  const runtime = new OmegaRuntime({ trace, providers, tools });
  const out = await runtime.run(agent, {
    input: "Write to every customer.",
    history: [
      user("Write to the first."),
      answer("Done.", step("send_mail", { to: "ann@shop.test", text: "whole text of the mail" })),
    ],
  });
  expect(out.content).toBe("Nobody is left.");
  const sent = JSON.stringify(requests[0]!.messages);
  expect(sent.match(/STEPS ALREADY DONE/g)).toHaveLength(1);
  expect(sent).toContain("ann@shop.test");
  for (const place of [sent, JSON.stringify(trace.events), JSON.stringify(out)])
    expect(place).not.toContain(FINISHED_STEPS_METADATA_KEY);
});

it("is not taken for the request when another agent takes over", async () => {
  const requests: ModelRequest[] = [];
  const provider = {
    id: "m",
    supports: ["text" as const],
    generate: async (request: ModelRequest) => {
      requests.push(request);
      return request.agent.id === "billing"
        ? { content: "Refunded.", usage: { inputTokens: 1, outputTokens: 1 } }
        : {
            content: "Passing you on.",
            usage: { inputTokens: 1, outputTokens: 1 },
            toolCalls: [
              {
                id: "h1",
                name: OMEGA_HANDOFF_TOOL_NAME,
                arguments: { agent: "billing", reason: "refund" },
              },
            ],
          };
    },
  };
  const mask = {
    id: "mask",
    description: "Mask personal data.",
    severity: "warn" as const,
    check: piiCheck({ action: "redact" }),
    stages: ["input" as const],
  };
  const app = createOmega({
    providers: [provider],
    agents: [
      agent({
        id: "front",
        name: "Front",
        instructions: "Route.",
        model: "m",
        handoffs: ["billing"],
        guardrails: [mask],
      }),
      agent({ id: "billing", name: "Billing", instructions: "Fix billing.", model: "m" }),
    ],
    defaultAgent: "front",
  });
  await app.run("Refund me, I am ann@shop.test.", {
    maxHandoffs: 1,
    history: [user("Write to Bob."), answer("Done.", mail("bob@shop.test"))],
  });
  const taken = requests.find((request) => request.agent.id === "billing")!.messages;
  expect(String(taken.at(-1)!.content)).toBe(
    "Continue this task. Handoff context: refund\n\nOriginal request: Refund me, I am [REDACTED:pii.email].",
  );
  expect(JSON.stringify(taken).match(/EARLIER IN THIS CONVERSATION/g)).toHaveLength(1);
});
