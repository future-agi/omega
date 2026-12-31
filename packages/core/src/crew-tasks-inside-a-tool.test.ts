import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import { defineCrew, type CrewRunOptions } from "./crew-tasks.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { agent, createOmega, tool, type OmegaApp, type OmegaAppRunOptions } from "./framework.js";
import { runNestedToolCall } from "./nested-tool-call.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import { workflowInterrupt } from "./workflow-tool-interrupt.js";

const sent = (messages: readonly { role: string }[]): number =>
  messages.filter((message) => message.role === "assistant").length;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs one job at a time, whoever adds it: the next job starts where the one before it ended. */
function sharedQueue() {
  const jobs: (() => Promise<void>)[] = [];
  let busy = false;
  return <T>(job: () => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      jobs.push(() => job().then(resolve, reject));
      if (busy) return;
      busy = true;
      void (async () => {
        for (let next = jobs.shift(); next !== undefined; next = jobs.shift()) await next();
        busy = false;
      })();
    });
}

type Kickoff = (city?: string, options?: CrewRunOptions) => Promise<string>;

/**
 * A lead whose `escalate` tool starts a crew of one `clerk`, who books one visit. `turns`: how often the lead escalates.
 * `clerkMs`: how long the clerk takes for an answer.
 */
function desk(
  input: {
    readonly journal?: InMemoryOmegaDurableTaskJournalStore;
    readonly turns?: number;
    readonly clerkMs?: number;
    readonly timeoutMs?: number;
    readonly options?: (context: ToolExecutionContext) => CrewRunOptions;
    readonly escalate?: (
      kickoff: Kickoff,
      context: ToolExecutionContext,
    ) => Promise<unknown> | string;
    readonly sink?: InMemoryTraceSink;
  } = {},
) {
  const booked: { customer: string; org: string | undefined }[] = [];
  const failures: unknown[] = [];
  const book = tool({
    name: "book",
    description: "Books a visit.",
    inputSchema: { type: "object" },
    execute: (_input: JsonObject, context) => {
      booked.push({ customer: context.userId ?? "nobody", org: context.orgId });
      return `visit ${booked.length}`;
    },
  });
  const escalate = tool({
    name: "escalate",
    description: "Gives the case to the team.",
    inputSchema: { type: "object" },
    ...(input.timeoutMs === undefined ? {} : { annotations: { timeoutMs: input.timeoutMs } }),
    execute: async (_input: JsonObject, context) => {
      const crew = defineCrew({
        app,
        tasks: [
          {
            id: "visit",
            agent: "clerk",
            description: "Book a visit in {city}.",
            expectedOutput: "The visit.",
          },
        ],
      });
      const kickoff: Kickoff = async (city = "Lyon", options) =>
        String(
          (
            await crew.kickoff(
              { city },
              { ...(input.options?.(context) ?? { within: context }), ...options },
            )
          ).output,
        );
      try {
        return String(await (input.escalate ?? ((run) => run()))(kickoff, context));
      } catch (error) {
        failures.push(error);
        throw error;
      }
    },
  });
  // Every call of the lead has the same id, as a model that numbers its calls per answer sends it.
  const lead = functionModel({
    id: "lead-model",
    respond: ({ messages }) =>
      sent(messages) < (input.turns ?? 1)
        ? { toolCalls: [{ id: "call_0", name: "escalate", arguments: {} }] }
        : "done",
  });
  const clerk = functionModel({
    id: "clerk-model",
    respond: async ({ messages }) => {
      if (input.clerkMs !== undefined) await pause(input.clerkMs);
      if (sent(messages) === 0) {
        return { toolCalls: [{ id: "call_0", name: "book", arguments: {} }] };
      }
      const city = /visit in (\w+)/.exec(JSON.stringify(messages))?.[1];
      return `${city}: ${JSON.parse(String(messages.at(-1)!.content))}`;
    },
  });
  const app: OmegaApp = createOmega({
    providers: [lead, clerk],
    agents: [
      agent({
        id: "lead",
        name: "Lead",
        instructions: "Escalate.",
        model: lead.id,
        tools: [escalate],
      }),
      agent({ id: "clerk", name: "Clerk", instructions: "Book.", model: clerk.id, tools: [book] }),
    ],
    ...(input.sink === undefined ? { autoTracing: false } : { trace: input.sink }),
    ...(input.journal === undefined ? {} : { journal: { store: input.journal, runId: "served" } }),
  });
  return {
    app,
    booked,
    failures,
    run: (options?: OmegaAppRunOptions) => app.run("lead", "The visit was missed.", options),
  };
}

const retryOnce = {
  toolRetry: { maxRetries: 1, initialDelayMs: 0, tools: ["escalate"] },
} satisfies OmegaAppRunOptions;

describe("a crew kicked off within a tool call", () => {
  it("needs no executionId on an app with a journal", async () => {
    const { run, booked, failures } = desk({ journal: new InMemoryOmegaDurableTaskJournalStore() });
    const result = await run({ userId: "ada" });
    expect(failures).toEqual([]);
    expect(result.toolResults).toMatchObject([
      { name: "escalate", ok: true, content: "Lyon: visit 1" },
    ]);
    expect(booked).toHaveLength(1);
  });

  it("is told how to say so when the app has a journal", async () => {
    const { run, booked, failures } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      options: () => ({}),
    });
    await run({ userId: "ada" });
    expect(failures).toMatchObject([
      {
        code: "invalid_input",
        message:
          'Crew task "visit" attempt 0: A journal-enabled app requires executionId on kickoff. ' +
          "Inside a tool, pass the context the tool received instead: kickoff(inputs, { within: context }).",
      },
    ]);
    expect(booked).toEqual([]);
  });

  it("refuses a within that is no context", async () => {
    for (const within of ["ada", null, []]) {
      const { run, failures } = desk({ options: () => ({ within: within as never }) });
      await run();
      expect(failures).toMatchObject([
        { code: "invalid_input", message: expect.stringContaining("within must be the context") },
      ]);
    }
  });

  it("acts for the customer of the call, and for exactly whom the caller names", async () => {
    const inherited = desk();
    await inherited.run({ userId: "ada", orgId: "acme", sessionId: "chat-1" });
    expect(inherited.booked).toEqual([{ customer: "ada", org: "acme" }]);
    const named = desk({ options: (context) => ({ within: context, userId: "bob" }) });
    await named.run({ userId: "ada", orgId: "acme" });
    expect(named.booked).toEqual([{ customer: "bob", org: undefined }]);
  });

  it("takes every customer id that a run takes", async () => {
    for (const userId of ["u".repeat(300), "  "]) {
      const { run, booked } = desk();
      await run({ userId });
      expect(booked).toEqual([{ customer: userId, org: undefined }]);
    }
  });

  it("takes nothing from the call when the context is not handed over", async () => {
    const stop = new AbortController();
    const { run, booked, failures } = desk({
      options: () => ({}),
      escalate: async (kickoff) => {
        const working = kickoff();
        stop.abort(new Error("The customer left."));
        return await working;
      },
    });
    await expect(run({ userId: "ada", signal: stop.signal })).rejects.toThrow("The customer left.");
    expect(failures).toEqual([]);
    expect(booked).toEqual([{ customer: "nobody", org: undefined }]);
  });

  it("keeps two customers apart whose tools share one queue", async () => {
    const queue = sharedQueue();
    const sink = new InMemoryTraceSink();
    const firstLeaves = new AbortController();
    const answers: Record<string, string> = {};
    const { run, booked, failures } = desk({
      sink,
      clerkMs: 20,
      escalate: async (kickoff, context) => {
        const answer = await queue(() => kickoff(context.userId));
        answers[context.userId!] = answer;
        // The call of ada is still running, and is stopped, while the crew of bob works.
        if (context.userId === "ada") {
          firstLeaves.abort(new Error("The first customer left."));
          await pause(80);
        }
        return answer;
      },
    });
    const traceIds = { ada: "a".repeat(32), bob: "b".repeat(32) };
    const start = (userId: "ada" | "bob", signal?: AbortSignal) =>
      run({
        userId,
        traceParent: { traceId: traceIds[userId], spanId: "b7ad6b7169203331", sampled: true },
        ...(signal === undefined ? {} : { signal }),
      });
    const [ada, bob] = await Promise.allSettled([start("ada", firstLeaves.signal), start("bob")]);
    expect(ada).toMatchObject({
      status: "rejected",
      reason: { message: "The first customer left." },
    });
    expect(bob).toMatchObject({ status: "fulfilled" });
    expect(failures).toEqual([]);
    expect(answers).toEqual({ ada: "ada: visit 1", bob: "bob: visit 2" });
    expect(booked.map((visit) => visit.customer)).toEqual(["ada", "bob"]);
    const started = sink.events.filter((event) => event.kind === "run.started");
    expect(started.map((event) => event.traceId).sort()).toEqual([
      traceIds.ada,
      traceIds.ada,
      traceIds.bob,
      traceIds.bob,
    ]);
  });

  it("never answers one kickoff with the recorded work of another", async () => {
    // Two in one call, in each of two calls that carry the same id.
    const { run, booked } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      turns: 2,
      escalate: async (kickoff) => [await kickoff(), await kickoff()].join(" / "),
    });
    const result = await run();
    expect(booked).toHaveLength(4);
    expect(result.toolResults.map((entry) => entry.content)).toEqual([
      "Lyon: visit 1 / Lyon: visit 2",
      "Lyon: visit 3 / Lyon: visit 4",
    ]);
  });

  it("does not repeat finished work when the same call is tried again", async () => {
    let tries = 0;
    const { run, booked } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      escalate: async (kickoff) => {
        const answer = await kickoff();
        if (++tries === 1) throw new Error("The connection dropped.");
        return answer;
      },
    });
    const result = await run(retryOnce);
    expect(tries).toBe(2);
    expect(result.toolResults).toMatchObject([
      { name: "escalate", ok: true, content: "Lyon: visit 1" },
    ]);
    expect(booked).toHaveLength(1);
  });

  it("gives each kickoff its own recorded work when the next try starts them in another order", async () => {
    const answers: string[][] = [];
    const { run, booked } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      escalate: async (kickoff) => {
        const later = async (ms: number, city: string, options?: CrewRunOptions) => {
          await pause(ms);
          return kickoff(city, options);
        };
        const [first, last] = answers.length === 0 ? [0, 60] : [60, 0];
        answers.push(
          await Promise.all([
            later(first, "Lyon"),
            later(last, "Turin"),
            // Two that differ only in what the caller names.
            later(first + 120, "Oslo", { metadata: { floor: 1 } }),
            later(last + 120, "Oslo", { metadata: { floor: 2 } }),
            later(first + 240, "Rome", { userId: "ada" }),
            later(last + 240, "Rome", { userId: "bob" }),
          ]),
        );
        if (answers.length === 1) throw new Error("The connection dropped.");
        return "ok";
      },
    });
    await run(retryOnce);
    expect(answers[0]).toEqual([
      "Lyon: visit 1",
      "Turin: visit 2",
      "Oslo: visit 3",
      "Oslo: visit 4",
      "Rome: visit 5",
      "Rome: visit 6",
    ]);
    expect(answers[1]).toEqual(answers[0]);
    expect(booked.map((visit) => visit.customer).slice(4)).toEqual(["ada", "bob"]);
    expect(booked).toHaveLength(6);
  });

  it("does not repeat a kickoff because the next try leaves out the one before it", async () => {
    let tries = 0;
    const { run, booked } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      escalate: async (kickoff) => {
        if (++tries === 1) await kickoff("Lyon");
        const answer = await kickoff("Turin");
        if (tries === 1) throw new Error("The connection dropped.");
        return answer;
      },
    });
    const result = await run(retryOnce);
    expect(result.toolResults).toMatchObject([{ ok: true, content: "Turin: visit 2" }]);
    expect(booked).toHaveLength(2);
  });

  it("finds the work of the tools a tool calls again, in whatever order it calls them", async () => {
    const answers: unknown[][] = [];
    const { run, booked } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      escalate: async (kickoff, context) => {
        const branch = tool({
          name: "branch",
          description: "Asks one branch.",
          inputSchema: { city: "string" },
          execute: ({ city }: { city: string }, inner) => kickoff(city, { within: inner }),
        });
        const ask = async (ms: number, city: string) => {
          await pause(ms);
          const outcome = await runNestedToolCall(context, branch, { city }, () => "ran alone");
          return "content" in outcome ? outcome.content : outcome;
        };
        const [first, last] = answers.length === 0 ? [0, 60] : [60, 0];
        // The last one is equal to the first, and still a visit of its own.
        answers.push([
          ...(await Promise.all([ask(first, "Lyon"), ask(last, "Turin")])),
          await ask(0, "Lyon"),
        ]);
        if (answers.length === 1) throw new Error("The connection dropped.");
        return "ok";
      },
    });
    await run(retryOnce);
    expect(answers[0]).toEqual(["Lyon: visit 1", "Turin: visit 2", "Lyon: visit 3"]);
    expect(answers[1]).toEqual(answers[0]);
    expect(booked).toHaveLength(3);
  });

  it("keeps an executionId the caller gives", async () => {
    const { run, booked } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      turns: 2,
      options: (context) => ({ within: context, executionId: "one-visit" }),
    });
    await run();
    expect(booked).toHaveLength(1);
  });

  it("stops with the run", async () => {
    const stop = new AbortController();
    const { run, booked, failures } = desk({
      clerkMs: 10,
      escalate: async (kickoff) => {
        const working = kickoff();
        stop.abort(new Error("The customer left."));
        return await working;
      },
    });
    await expect(run({ signal: stop.signal })).rejects.toThrow("The customer left.");
    expect(failures).toMatchObject([{ name: "CrewTaskError", code: "cancelled" }]);
    expect(booked).toEqual([]);
  });

  it("leaves nothing on the run's signal when it ends", async () => {
    const counts: number[] = [];
    const { run } = desk({
      escalate: async (kickoff, context) => {
        const count = () => counts.push(getEventListeners(context.signal!, "abort").length);
        count();
        const working = kickoff();
        count();
        const answer = await working;
        count();
        return answer;
      },
    });
    await run({ signal: new AbortController().signal });
    const [before, during, after] = counts;
    expect(during).toBe(before! + 1);
    expect(after).toBe(before);
  });

  it("stops when the tool runs out of time, also when it had not started yet", async () => {
    let late: Promise<unknown> | undefined;
    const { run, booked } = desk({
      timeoutMs: 20,
      clerkMs: 40,
      escalate: (kickoff) => {
        const working = kickoff();
        late = Promise.allSettled([working, pause(60).then(() => kickoff())]);
        return working;
      },
    });
    const result = await run();
    expect(result.toolResults).toMatchObject([{ ok: false }]);
    expect(await late).toMatchObject([
      { status: "rejected", reason: { code: "cancelled" } },
      { status: "rejected", reason: { code: "cancelled" } },
    ]);
    expect(booked).toEqual([]);
  });

  it("finishes after the tool has answered, whatever happens to the run's signal then", async () => {
    const reply = new AbortController();
    const crews: Promise<string>[] = [];
    const { run, booked } = desk({
      clerkMs: 10,
      escalate: (kickoff) => {
        crews.push(kickoff());
        crews.push(pause(30).then(() => kickoff("Turin")));
        return "The team has started.";
      },
    });
    await run({ userId: "ada", signal: reply.signal });
    // As a web handler does that stops its run when the connection closes.
    reply.abort();
    expect((await Promise.all(crews)).map((answer) => answer.split(":")[0])).toEqual([
      "Lyon",
      "Turin",
    ]);
    expect(booked.map((visit) => visit.customer)).toEqual(["ada", "ada"]);
  });

  it("does not repeat its work when a workflow step pauses in its tool", async () => {
    const { app, booked } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      escalate: async (kickoff) => `${await kickoff()}, ${String(workflowInterrupt("Tell them?"))}`,
    });
    const workflow: AgentWorkflow = {
      id: "case",
      name: "Case",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "team", kind: "tool", config: { tool: "escalate", arguments: {} } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.team.content" } },
      ],
      edges: [
        { id: "input-team", source: "input", target: "team" },
        { id: "team-final", source: "team", target: "final" },
      ],
    };
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const waiting = await runner.run(workflow, { input: "go", userId: "ada" });
    expect(waiting.status).toBe("waiting");
    const done = await runner.resume(
      workflow,
      { input: "go", userId: "ada", metadata: { workflowResumes: { "team:interrupt:0": "yes" } } },
      { checkpoint: waiting.checkpoints.at(-1)! },
    );
    expect(done).toMatchObject({ status: "succeeded", output: "Lyon: visit 1, yes" });
    expect(booked).toEqual([{ customer: "ada", org: undefined }]);
  });

  it("does not repeat its work when a workflow step is tried again, with an executionId", async () => {
    let tries = 0;
    const { app, booked } = desk({
      journal: new InMemoryOmegaDurableTaskJournalStore(),
      options: (context) => ({ within: context, executionId: "case-7" }),
      escalate: async (kickoff) => {
        const answer = await kickoff();
        if (++tries === 1) throw new Error("The connection dropped.");
        return answer;
      },
    });
    const workflow: AgentWorkflow = {
      id: "case",
      name: "Case",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        {
          id: "team",
          kind: "tool",
          config: {
            tool: "escalate",
            arguments: {},
            retry: { maxAttempts: 2, initialDelayMs: 0 },
          },
        },
        { id: "final", kind: "output", config: { inputFrom: "nodes.team.content" } },
      ],
      edges: [
        { id: "input-team", source: "input", target: "team" },
        { id: "team-final", source: "team", target: "final" },
      ],
    };
    const done = await new AgentWorkflowRunner({ runtime: app.runtime }).run(workflow, {
      input: "go",
      userId: "ada",
    });
    expect(done).toMatchObject({ status: "succeeded", output: "Lyon: visit 1" });
    expect(tries).toBe(2);
    expect(booked).toHaveLength(1);
  });

  it("joins the trace of the tool call", async () => {
    const sink = new InMemoryTraceSink();
    const caller = {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      sampled: true,
    };
    await desk({ sink }).run({ traceParent: caller });
    const started = sink.events.filter((event) => event.kind === "run.started");
    expect(started).toHaveLength(2);
    expect(new Set(started.map((event) => event.traceId))).toEqual(new Set([caller.traceId]));
  });
});
