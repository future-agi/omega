/**
 * Swarms that go on beside the full-screen chat. The model is a script, and its agents wait at gates, so a test sees who works
 * at the same time. What such a swarm may do is in `swarms-beside-rights.test.ts`.
 */
import type { JsonObject, ToolDefinition, ToolExecutionContext, ToolResult } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  SwarmsBeside,
  swarmCallSignature,
  wiringBeside,
  type BesideTheChat,
} from "../swarm-beside.js";
import type { ChatDelegateSocietyWiring } from "../delegate-society-wiring.js";
import { openSwarmChat, type SwarmChat, swarmCall, textOf } from "./swarm-chat.test-helper.js";
import { sumOf } from "./agent-groups.js";
import { RowsBelow } from "./rows-below.js";
import { previewToolResult } from "./tool-output-preview.js";

const CHECKOUT = swarmCall("call-1", "make the checkout fast", ["read cart.js", "read tax.js"]);
const LANGUAGES = swarmCall("call-2", "find missing texts", ["look at german", "look at french"]);
const FIRST = ["read cart.js", "read tax.js"] as const;
const SECOND = ["look at german", "look at french"] as const;
const ASK = "use a swarm for the checkout and another one for the languages";

it("the step of a swarm that has only begun does not say that it is done", () => {
  const step = (content: ToolResult["content"]) =>
    previewToolResult({ id: "call-1", name: "delegate_to_society", ok: true, content }).output;
  expect(step({ ok: true, started: true, agents: 2 })).toBe("Started, and works beside the chat");
  expect(step({ ok: true, mergedArtifact: "found" })).not.toContain("Started");
});

describe("swarms beside the chat", () => {
  let chat: SwarmChat | undefined;
  afterEach(async () => {
    await chat?.close();
    chat = undefined;
  });
  const work = (goals: readonly string[]): boolean => goals.every((goal) => chat!.atWork(goal));
  const both = async (more: Parameters<typeof openSwarmChat>[0]["replies"] = []) => {
    chat = await openSwarmChat({
      replies: [{ calls: [CHECKOUT, LANGUAGES] }, { text: "Two swarms look at it." }, ...more],
    });
    chat.send(ASK);
    await chat.until(() => work([...FIRST, ...SECOND]));
    return chat;
  };
  /** The requests of the chat that carry what a swarm has found. */
  const withResults = () =>
    chat!.model.chat.filter((one) => textOf(one).includes("End of what the swarms reported"));

  it("two swarms of one answer work at the same time, and the answer ends without them", async () => {
    const { until, answers, jobs, status } = await both();
    await until(() => answers().includes("Two swarms look at it.") && status.busy === false);
    expect(work([...FIRST, ...SECOND])).toBe(true);
    expect(
      jobs().map(({ kind, numbers, endedAt, waitsFor }) => [
        kind,
        numbers.working,
        endedAt,
        waitsFor,
      ]),
    ).toEqual([
      ["swarm", 2, undefined, undefined],
      ["swarm", 2, undefined, undefined],
    ]);
  }, 60_000);

  it("answers a message that the person sends meanwhile, and the swarms go on", async () => {
    const { until, answers, status, send, jobs } = await both([{ text: "It is 14 degrees." }]);
    await until(() => status.busy === false);
    send("what is the weather?");
    await until(() => answers().includes("It is 14 degrees.") && status.busy === false);
    expect(work([...FIRST, ...SECOND])).toBe(true);
    expect(withResults()).toHaveLength(0);
    expect(jobs().map(({ numbers }) => numbers.working)).toEqual([2, 2]);
  }, 60_000);

  it("Esc stops the answer and not the swarms", async () => {
    chat = await openSwarmChat({
      replies: [{ calls: [CHECKOUT, LANGUAGES] }, { text: "never said", gate: "the answer" }],
    });
    chat.send(ASK);
    await chat.until(() => work([...FIRST, ...SECOND]) && chat!.atWork("the answer"));
    chat.controller.interrupt();
    await chat.until(() => chat!.status.busy === false);
    expect(work([...FIRST, ...SECOND])).toBe(true);
    expect(chat.jobs().map(({ numbers }) => numbers.working)).toEqual([2, 2]);
    // They end as they would have: their results come.
    chat.release(...FIRST, ...SECOND);
    await chat.until(() => withResults().length === 1);
  }, 60_000);

  it("Omega takes one turn of its own with the results of both, and no message of the person is in it", async () => {
    const { until, answers, status, release, messages, model } = await both([
      { text: "The checkout reads each price alone." },
      { text: "never asked for" },
    ]);
    await until(() => status.busy === false);
    release(...FIRST, ...SECOND);
    await until(
      () => answers().includes("The checkout reads each price alone.") && status.busy === false,
    );
    expect(withResults()).toHaveLength(1);
    const sent = textOf(withResults()[0]!);
    for (const goal of [...FIRST, ...SECOND]) expect(sent).toContain(`${goal}: read src/a.js`);
    expect(messages.filter(({ role }) => role === "user")).toEqual([]);
    expect(messages.map(({ text }) => text)).toContain(
      "2 swarms have ended: make the checkout fast · find missing texts",
    );
    // It happens once.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(model.chat).toHaveLength(3);
    expect(messages.map(({ text }) => text).join("\n")).not.toMatch(/bg-|lane|background/iu);
  }, 60_000);

  it("the model hears the numbers of the screen: how many were asked for, began, are done and gave nothing, and why fewer", async () => {
    const goals = ["read cart.js", "read tax.js", "read price.js"];
    chat = await openSwarmChat({
      replies: [
        { calls: [swarmCall("call-1", "make the checkout fast", goals)] },
        { text: "They look at it." },
        { text: "Here it is." },
      ],
      member: (_, goal) => {
        if (goal === "read tax.js") throw new Error("the model is gone");
        return undefined;
      },
    });
    const { until, answers, status, send, release, jobs, model } = chat;
    send("use 200 agents for the checkout");
    await until(() => answers().includes("They look at it.") && status.busy === false);
    // The answer of the call that started them.
    const begun = textOf(model.chat[1]!);
    expect(begun).toMatch(/"askedFor":\s*200/u);
    expect(begun).toMatch(/"parts":\s*3/u);
    release(...goals);
    await until(() => answers().includes("Here it is.") && status.busy === false);
    const [report] = withResults();
    const [, numbers] = /^Its agents: (\{.*\})$/mu.exec(textOf(report!)) ?? [];
    const shown = jobs()[0]!.numbers;
    expect(shown).toMatchObject({ all: 3, done: 2, failed: 1, asked: 200 });
    expect(JSON.parse(numbers!)).toMatchObject({
      askedFor: 200,
      worked: shown.all,
      atWorkNow: 0,
      tasks: 3,
      done: shown.done,
      noResult: shown.failed + shown.stopped,
      tellThePerson: expect.stringContaining(
        "1 gave no result. You asked for 200 agents: the work was split into 3 tasks.",
      ) as string,
    });
  }, 60_000);

  it("two swarms of one message each have their own numbers, and the last one those of both", async () => {
    const more = ["look at german", "look at french", "look at dutch"];
    chat = await openSwarmChat({
      replies: [
        { calls: [CHECKOUT, swarmCall("call-2", "find missing texts", more)] },
        { text: "Two swarms look at it." },
        { text: "The checkout is known." },
        { text: "All is known." },
      ],
    });
    const { until, answers, status, send, release } = chat;
    send(ASK);
    await until(() => work([...FIRST, ...more]) && status.busy === false);
    release(...FIRST);
    await until(() => answers().includes("The checkout is known.") && status.busy === false);
    release(...more);
    await until(() => answers().includes("All is known.") && status.busy === false);
    const told = withResults().map(
      (one) =>
        JSON.parse(
          /^Its agents: (\{.*\})$/mu.exec(textOf(one).split("find missing texts\n").at(-1)!)![1]!,
        ) as JsonObject,
    );
    expect(told[0]).toMatchObject({ worked: 2, tasks: 2, done: 2, mostAtTheSameTime: 2 });
    expect(told[0]).not.toHaveProperty("allSwarmsOfThatMessage");
    expect(told.at(-1)).toMatchObject({
      worked: 3,
      tasks: 3,
      done: 3,
      allSwarmsOfThatMessage: { worked: 5, tasks: 5, done: 5 },
    });
  }, 60_000);

  it("gives the results to a message of the person that comes first", async () => {
    const { until, answers, status, release, send, model } = await both([
      { text: "Hello.", gate: "the greeting" },
      { text: "Here is what they found." },
    ]);
    await until(() => status.busy === false);
    send("hello");
    await until(() => chat!.atWork("the greeting"));
    release(...FIRST);
    await until(() => !work(FIRST));
    // An answer is written: nothing of the swarm comes into it.
    await new Promise((resolve) => setTimeout(resolve, 2_600));
    expect(withResults()).toHaveLength(0);
    release("the greeting");
    await until(() => answers().includes("Here is what they found.") && status.busy === false);
    expect(withResults()).toHaveLength(1);
    expect(model.chat).toHaveLength(4);
  }, 60_000);

  it("a swarm of Omega's own turn holds the answer: nothing goes on by itself for ever", async () => {
    const { until, status, release, answers } = await both([
      { calls: [swarmCall("call-3", "look once more", ["once more a", "once more b"])] },
      { text: "All is known now." },
    ]);
    await until(() => status.busy === false);
    release(...FIRST, ...SECOND);
    await until(() => work(["once more a", "once more b"]));
    // While it works the turn is still open.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(status.busy).toBe(true);
    release("once more a", "once more b");
    await until(() => answers().includes("All is known now.") && status.busy === false);
  }, 60_000);

  it("two swarms work at the same time under a limit of money too", async () => {
    chat = await openSwarmChat({
      replies: [{ calls: [CHECKOUT, LANGUAGES] }, { text: "Both are under way." }],
      hasMoneyLimit: true,
    });
    chat.send(ASK);
    await chat.until(() => work([...FIRST, ...SECOND]));
    expect(chat.jobs().map(({ numbers }) => numbers.working)).toEqual([2, 2]);
    chat.release(...FIRST, ...SECOND);
    await chat.until(() => chat!.jobs().every(({ endedAt }) => endedAt !== undefined));
  }, 60_000);

  it("two swarms share one limit of money: they work at the same time, never spend more, and stop when it is used up", async () => {
    const LIMIT_USD = 0.1;
    const goals = (name: string) => Array.from({ length: 12 }, (_, at) => `${name} part ${at}`);
    const [left, right] = [goals("left"), goals("right")];
    const paid: { readonly inputTokens: number; readonly outputTokens: number }[] = [];
    const limits: (number | undefined)[] = [];
    chat = await openSwarmChat({
      replies: [
        {
          calls: [
            swarmCall("call-1", "the left half", left),
            swarmCall("call-2", "the right half", right),
          ],
        },
        { text: "Both are under way." },
        { text: "The limit is reached." },
      ],
      hasMoneyLimit: true,
      args: ["--max-budget-usd", String(LIMIT_USD)],
      onCard: () => "once",
      // Each agent writes all but one token of what it may: an answer that ran into its limit would count as cut off.
      member: (request, goal) => {
        limits.push(request.maxOutputTokens);
        const usage = {
          inputTokens: 4_000,
          outputTokens: (request.maxOutputTokens ?? 100_000) - 1,
        };
        paid.push(usage);
        return { content: `${goal} is done`, usage, after: goal };
      },
    });
    chat.send("use a swarm for the left half and another one for the right half");
    const working = (all: readonly string[]) => all.filter((goal) => chat!.atWork(goal)).length;
    await chat.until(() => working(left) > 0 && working(right) > 0);
    chat.release(...left, ...right);
    await chat.until(
      () => chat!.jobs().length === 2 && chat!.jobs().every(({ endedAt }) => endedAt !== undefined),
    );
    await chat.until(() => chat!.status.busy === false);

    const usdOf = (all: typeof paid) =>
      all.reduce((sum, one) => sum + (one.inputTokens * 0.15 + one.outputTokens * 0.6) / 1e6, 0);
    const { chat: own, agents } = chat.model;
    expect(paid).toHaveLength(agents.length);
    expect(limits.every((limit) => limit !== undefined && limit >= 1_024)).toBe(true);
    // The requests of the chat itself, with room for the small ones beside them that nobody lists.
    expect(
      usdOf(paid) + usdOf(own.map(() => ({ inputTokens: 400, outputTokens: 40 }))),
    ).toBeLessThanOrEqual(LIMIT_USD);
    // Those for whom nothing was left were never sent, and the board says why they stopped.
    const stopped = chat.jobs().reduce((sum, { numbers }) => sum + numbers.stopped, 0);
    expect(stopped).toBeGreaterThan(0);
    expect(stopped + agents.length).toBe(24);
    expect(chat.jobs().reduce((sum, { numbers }) => sum + numbers.done, 0)).toBe(agents.length);
    const helpers = [...chat.boards.newest!.current()];
    expect(helpers.filter(({ reason }) => reason === "the cost limit is reached")).toHaveLength(
      stopped,
    );
  }, 60_000);

  it("gives a refused call back at once, so the model can go on without it", async () => {
    const greeting = { ...CHECKOUT, arguments: { task: "hello" } };
    chat = await openSwarmChat({
      replies: [{ calls: [greeting] }, { text: "I answer it myself." }],
    });
    chat.send(ASK);
    await chat.until(
      () => chat!.answers().includes("I answer it myself.") && chat!.status.busy === false,
    );
    const heard = textOf(chat.model.chat[1]!);
    expect(heard).toContain("This is a conversational turn");
    expect(heard).not.toContain('"started":true');
    await new Promise((resolve) => setTimeout(resolve, 2_600));
    expect(chat.model.chat).toHaveLength(2);
  }, 60_000);

  it("tells the model of a swarm that Omega closed, once, with the next message of the chat that is opened again", async () => {
    const { until, status } = await both();
    await until(() => status.busy === false);
    const { workspace } = chat!;
    await chat!.close({ keep: true });
    chat = await openSwarmChat({
      replies: [{ text: "Hello." }, { text: "Again." }],
      reopen: workspace,
    });
    chat.send("hello");
    await chat.until(() => chat!.answers().includes("Hello.") && chat!.status.busy === false);
    const sent = textOf(chat.model.chat[0]!);
    expect(sent).toContain("make the checkout fast");
    expect(sent).toContain("Omega was closed before this swarm was done");
    chat.send("and now?");
    await chat.until(() => chat!.answers().includes("Again."));
    expect(textOf(chat.model.chat[1]!)).not.toContain(
      "Omega was closed before this swarm was done",
    );
  }, 60_000);

  it("all swarms together have no more agents at work than one may have", async () => {
    const parts = (name: string): string[] =>
      Array.from({ length: 20 }, (_, at) => `${name} ${at}`);
    const [first, second] = [parts("alpha"), parts("beta")];
    chat = await openSwarmChat({
      replies: [
        {
          calls: [
            swarmCall("call-1", "all of alpha", first),
            swarmCall("call-2", "all of beta", second),
          ],
        },
        { text: "Two swarms look at it." },
      ],
      env: { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "20" },
    });
    chat.send(ASK);
    const open = (goals: readonly string[]): number =>
      goals.filter((goal) => chat!.atWork(goal)).length;
    await chat.until(() => open(first) === 20 && open(second) > 0 && chat!.status.busy === false);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect([open(first), open(second)]).toEqual([20, 12]);
  }, 60_000);

  it("one that the person stops starts no turn, and Omega hears of it with the next message", async () => {
    const { until, status, controller, send, answers, model } = await both([{ text: "Hello." }]);
    await until(() => status.busy === false);
    const task = [...chat!.boards.newest!.current()].find(({ task }) => task === FIRST[0])!.beside!;
    controller.cancelBackgroundTask?.(task, true);
    await until(() => !work([FIRST[0]]) && !work([FIRST[1]]));
    expect(work(SECOND)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2_600));
    expect(model.chat).toHaveLength(2);
    expect(chat!.jobs().map(({ numbers }) => [numbers.stopped, numbers.working])).toEqual([
      [2, 0],
      [0, 2],
    ]);
    send("hello");
    await until(() => answers().includes("Hello."));
    expect(textOf(withResults()[0]!)).toContain(
      "The person stopped this swarm before it was done.",
    );
  }, 60_000);

  it("stops with Omega, and the rows say so when the chat is opened again", async () => {
    const { until, status, boards, controller } = await both();
    await until(() => status.busy === false);
    boards.leaving();
    await controller.shutdown?.();
    expect(work([...FIRST, ...SECOND])).toBe(false);
    expect(boards.boards[0]!.counts()).toMatchObject({ stopped: 4, working: 0 });
  }, 60_000);

  it("preserves durable swarm evidence on result? follow-up turns and after session reopen (omega chat -c)", async () => {
    const fundraisingCall = swarmCall("call-fund", "deep-dive fundraising benchmarks", [
      "analyze Series A rounds",
      "check devtools multiples",
    ]);
    chat = await openSwarmChat({
      replies: [
        { calls: [fundraisingCall] },
        { text: "Launched a fundraising research swarm." },
        { text: "Initial swarm synthesis: Series A median is $18M." },
        { text: "Grounded result from the completed fundraising swarm." },
        { text: "Here are the verified citations from the completed swarm." },
      ],
      member: (_, goal) => ({
        content:
          goal === "analyze Series A rounds"
            ? "Median Series A is $18M at $85M post-money. Source: https://example.com/series-a-report"
            : "Devtools multiples average 28x ARR in src/a.js:1",
      }),
    });
    const { until, answers, status, send, model, workspace } = chat;
    send("research Series A fundraising benchmarks using a swarm");
    await until(
      () =>
        answers().includes("Initial swarm synthesis: Series A median is $18M.") &&
        status.busy === false,
    );

    // Turn N+1: user asks "result?" after SWARMS_HAVE_ENDED has settled
    const beforeFollowUp = model.chat.length;
    send("result?");
    await until(
      () =>
        answers().includes("Grounded result from the completed fundraising swarm.") &&
        status.busy === false,
    );
    const followUpMessages = model.chat[beforeFollowUp]!.messages;
    const followUpLastUser = [...followUpMessages].reverse().find((m) => m.role === "user");
    expect(String(followUpLastUser?.content)).not.toContain("Completed swarms in this session");
    expect(String(followUpLastUser?.content)).not.toContain("The user's message follows.");
    expect(String(followUpLastUser?.content).trimEnd().endsWith("result?")).toBe(true);
    expect(
      followUpMessages.some(
        (m) =>
          m.role === "system" &&
          typeof m.content === "string" &&
          m.content.includes("Completed swarms in this session") &&
          m.content.includes("Median Series A is $18M") &&
          m.content.includes("https://example.com/series-a-report"),
      ),
    ).toBe(true);
    const followUpReq = textOf(model.chat[beforeFollowUp]!);
    expect(followUpReq).toContain("status=completed");
    expect(followUpReq).toContain("deep-dive fundraising benchmarks");
    expect(followUpReq).toContain("completed=2, failed=0, total=2");
    expect(followUpReq).toContain("Median Series A is $18M");
    expect(followUpReq).toContain("https://example.com/series-a-report");
    expect(followUpReq).toContain("src/a.js:1");
    expect(followUpReq).toContain("inspect_background_tasks");

    // Turn N+2: follow-up asking for citations still sees durable evidence
    const beforeCitations = model.chat.length;
    send("show me the citations");
    await until(
      () =>
        answers().includes("Here are the verified citations from the completed swarm.") &&
        status.busy === false,
    );
    const citationsReq = textOf(model.chat[beforeCitations]!);
    expect(citationsReq).toContain("https://example.com/series-a-report");
    expect(citationsReq).toContain("src/a.js:1");

    // Close and reopen session (simulating `omega chat -c`) -> evidence MUST survive!
    await chat.close({ keep: true });
    chat = await openSwarmChat({
      replies: [{ text: "Restored grounded swarm findings after resume." }],
      reopen: workspace,
    });
    // UI resumed messages must NOT expose raw `- swarm_evidence` JSON lines
    expect(chat.messages.map(({ text }) => text).join("\n")).not.toContain("- swarm_evidence ");
    chat.send("result?");
    await chat.until(
      () =>
        chat!.answers().includes("Restored grounded swarm findings after resume.") &&
        chat!.status.busy === false,
    );
    const resumedMessages = chat.model.chat[0]!.messages;
    const resumedLastUser = [...resumedMessages].reverse().find((m) => m.role === "user");
    expect(String(resumedLastUser?.content)).not.toContain("Completed swarms in this session");
    expect(String(resumedLastUser?.content)).not.toContain("The user's message follows.");
    expect(String(resumedLastUser?.content).trimEnd().endsWith("result?")).toBe(true);
    expect(
      resumedMessages.some(
        (m) =>
          m.role === "system" &&
          typeof m.content === "string" &&
          m.content.includes("Completed swarms in this session"),
      ),
    ).toBe(true);
    const resumedReq = textOf(chat.model.chat[0]!);
    expect(resumedReq).toContain("status=completed");
    expect(resumedReq).toContain("deep-dive fundraising benchmarks");
    expect(resumedReq).toContain("completed=2, failed=0, total=2");
    expect(resumedReq).toContain("https://example.com/series-a-report");
    expect(resumedReq).toContain("src/a.js:1");
  }, 90_000);

  it("does not re-run or duplicate a completed swarm when the follow-up turn re-dispatches the identical call", async () => {
    chat = await openSwarmChat({
      replies: [
        { calls: [CHECKOUT] },
        { text: "Started checkout swarm." },
        // Model mistakenly re-dispatches the identical swarm during SWARMS_HAVE_ENDED:
        { calls: [CHECKOUT] },
        { text: "Checkout swarm is complete." },
      ],
    });
    let tick = Date.now();
    const below = new RowsBelow({
      jobs: () => {
        const jobs = chat!.jobs();
        return { version: tick, jobs, sum: sumOf(jobs) };
      },
      isBoxEmpty: () => true,
      clock: () => tick,
    });
    below.resize({ most: 5, hasRightSide: true, opened: undefined });
    chat.send(ASK);
    await chat.until(() => work([...FIRST]) && chat!.status.busy === false);
    tick += 1_000;
    below.look();
    chat.release(...FIRST);
    await chat.until(
      () => chat!.answers().includes("Checkout swarm is complete.") && chat!.status.busy === false,
    );
    tick += 1_500;
    below.look();

    // Only the original 2 subagent calls ran — never re-dispatched as 4 calls / 2 swarms.
    expect(chat.model.agents).toHaveLength(2);
    expect(chat.jobs().filter((job) => job.kind === "swarm")).toHaveLength(1);
    expect(below.current().jobs.filter((job) => job.kind === "swarm")).toHaveLength(1);
  }, 60_000);

  it("distinguishes swarmCallSignature by role, scope, and case-sensitive normalized files", () => {
    const base = {
      task: "update modules",
      children: [
        { goal: "edit entry", role: "implement", scope: ["src/App.ts"], files: ["src/App.ts"] },
      ],
    };
    // Equivalent normalized file/scope paths match:
    expect(
      swarmCallSignature({
        task: "  Update   Modules ",
        children: [
          {
            goal: "Edit entry",
            role: "implement",
            scope: ["./src//App.ts"],
            files: ["src\\App.ts"],
          },
        ],
      }),
    ).toBe(swarmCallSignature(base));
    // Case-sensitive files never collide on POSIX filesystems:
    expect(
      swarmCallSignature({
        task: "update modules",
        children: [
          { goal: "edit entry", role: "implement", scope: ["src/App.ts"], files: ["src/app.ts"] },
        ],
      }),
    ).not.toBe(swarmCallSignature(base));
    // Distinct scope (including case-only differences) never collides:
    expect(
      swarmCallSignature({
        task: "update modules",
        children: [
          { goal: "edit entry", role: "implement", scope: ["src/Other.ts"], files: ["src/App.ts"] },
        ],
      }),
    ).not.toBe(swarmCallSignature(base));
    expect(
      swarmCallSignature({
        task: "update modules",
        children: [
          { goal: "edit entry", role: "implement", scope: ["src/app.ts"], files: ["src/App.ts"] },
        ],
      }),
    ).not.toBe(swarmCallSignature(base));
    // Distinct role never collides:
    expect(
      swarmCallSignature({
        task: "update modules",
        children: [
          { goal: "edit entry", role: "fix", scope: ["src/App.ts"], files: ["src/App.ts"] },
        ],
      }),
    ).not.toBe(swarmCallSignature(base));
    expect(
      swarmCallSignature({
        task: "update modules",
        children: [
          { goal: "edit entry", role: "explore", scope: ["src/App.ts"], files: ["src/App.ts"] },
        ],
      }),
    ).not.toBe(swarmCallSignature(base));
  });

  it("does not replay a cached swarm result when the follow-up turn changes scope or role", async () => {
    const differentScopeCall = {
      id: "call-2",
      name: "delegate_to_society",
      arguments: {
        task: "make the checkout fast",
        children: [
          {
            id: "call-2-part-1",
            goal: "read cart.js",
            role: "review",
            independent: true,
            scope: ["src/Cart.js"],
            successCriterion: 'The file listing holds exactly "a.js"',
          },
          {
            id: "call-2-part-2",
            goal: "read tax.js",
            role: "review",
            independent: true,
            scope: ["src/Tax.js"],
            successCriterion: 'The file listing holds exactly "a.js"',
          },
        ],
      },
    };
    chat = await openSwarmChat({
      replies: [
        { calls: [CHECKOUT] },
        { text: "Started checkout swarm." },
        // Follow-up turn uses the same task and goals, but different role + scope: must execute, not replay!
        { calls: [differentScopeCall] },
        { text: "Second distinct swarm finished." },
      ],
    });
    chat.send(ASK);
    await chat.until(() => work([...FIRST]) && chat!.status.busy === false);
    chat.release(...FIRST);
    await chat.until(
      () =>
        chat!.answers().includes("Second distinct swarm finished.") && chat!.status.busy === false,
    );

    // Both swarms ran: 2 initial agents + 2 distinct follow-up agents = 4 agent calls total.
    expect(chat.model.agents).toHaveLength(4);
  }, 60_000);

  it("does not replay a cached writing swarm when newFolder or assigned file paths differ", async () => {
    const alphaCall: JsonObject = {
      task: "scaffold starter app",
      newFolder: "alpha",
      children: [{ goal: "create entry", role: "implement", files: ["index.html"] }],
    };
    const betaCall: JsonObject = {
      task: "scaffold starter app",
      newFolder: "beta",
      children: [{ goal: "create entry", role: "implement", files: ["index.html"] }],
    };

    // Signature distinguishes newFolder, folder, targetFolder, and resolved allowedFiles.
    expect(swarmCallSignature(alphaCall)).not.toBe(swarmCallSignature(betaCall));
    expect(
      swarmCallSignature({
        task: "scaffold starter app",
        folder: "alpha",
        children: [{ goal: "create entry", role: "implement", files: ["index.html"] }],
      }),
    ).not.toBe(
      swarmCallSignature({
        task: "scaffold starter app",
        folder: "beta",
        children: [{ goal: "create entry", role: "implement", files: ["index.html"] }],
      }),
    );
    expect(
      swarmCallSignature(alphaCall, {
        targetFolder: "/ws/alpha",
        allowedFiles: ["/ws/alpha/index.html"],
      }),
    ).not.toBe(
      swarmCallSignature(alphaCall, {
        targetFolder: "/ws/beta",
        allowedFiles: ["/ws/beta/index.html"],
      }),
    );

    // End-to-end SwarmsBeside cache check: completing writing swarm for `alpha` must never replay for `beta`.
    const beside = new SwarmsBeside();
    const executions: string[] = [];
    const lanes: Promise<unknown>[] = [];
    let swarmsEndedTurn = false;
    let laneSeq = 0;

    const besideChat: BesideTheChat = {
      mayBegin: () => true,
      isSwarmsEndedTurn: () => swarmsEndedTurn,
      start: async (spec) => {
        const id = `lane-${(laneSeq += 1)}`;
        const controller = new AbortController();
        lanes.push(
          spec.run({
            taskId: id,
            signal: controller.signal,
            update: () => {},
            checkpoint: async () => {},
            notify: () => {},
          }),
        );
        return { ok: true, id };
      },
      asWorkOf: (_chat, work) => work(),
      place: () => "/ws",
      level: () => "full-access",
      isTrusted: () => true,
      keepers: () => [],
      reads: () => ({ hasRead: false }),
      results: { add: () => {} },
    };

    const writingWiring = {
      beside: () => besideChat,
      memberBinding: () => ({
        sessionId: "writing-session",
        tools: [],
        writing: {
          copyTools: { workspaceRoot: "/ws" },
          edits: () => "full-access",
          places: {
            open: "/ws",
            of: (given: JsonObject) => {
              const name = String(given["newFolder"] ?? "alpha");
              return {
                name,
                folder: `/ws/${name}`,
                isNew: true,
                isKnown: true,
                inside: (file: string) => file,
              };
            },
            wasShown: () => true,
          },
        },
      }),
      taskTreeHooks: () => ({}),
      teamWatchSink: () => undefined,
      societyStreamSink: () => undefined,
    } as unknown as ChatDelegateSocietyWiring;

    const baseTool: ToolDefinition = {
      name: "delegate_to_society",
      description: "writing swarm",
      inputSchema: { type: "object" },
      execute: async (input) => {
        const activeWiring = wiringBeside(writingWiring);
        activeWiring?.societyStreamSink?.()?.({
          protocol: "omega-society-tree-event/v0",
          runId: "r-writing",
          sequence: 1,
          timestamp: new Date().toISOString(),
          kind: "agent.task.delegated",
          nodeId: "n1",
          metadata: {},
        } as never);
        await new Promise((resolve) => setTimeout(resolve, 10));
        const folder = String(input["newFolder"] ?? "");
        executions.push(folder);
        return { ok: true, folder };
      },
    };

    const wrapped = beside.around(baseTool, writingWiring);
    const context = { messages: [] } as unknown as ToolExecutionContext;

    const first = await wrapped.execute(alphaCall, context);
    expect(first).toMatchObject({ ok: true, started: true, writing: true });
    await Promise.all(lanes.splice(0));
    expect(executions).toEqual(["alpha"]);

    // During the follow-up turn, the exact same `alpha` writing swarm replays its cached result...
    swarmsEndedTurn = true;
    const replayedAlpha = await wrapped.execute(alphaCall, context);
    expect(replayedAlpha).toEqual({ ok: true, folder: "alpha" });
    expect(executions).toEqual(["alpha"]);

    // ...while `beta` targets a different newFolder/resolved destination and MUST execute fresh!
    const second = await wrapped.execute(betaCall, context);
    expect(second).toMatchObject({ ok: true, started: true, writing: true });
    await Promise.all(lanes.splice(0));
    expect(executions).toEqual(["alpha", "beta"]);
  });

  it("when the user asks result? while a swarm is running, live team telemetry precedes it as system context and the final user turn is strictly result?", async () => {
    const { until, answers, status, model } = await both([{ text: "Still working on both swarms." }]);
    await until(() => answers().includes("Two swarms look at it.") && status.busy === false);
    chat!.send("result?");
    await until(() => answers().includes("Still working on both swarms.") && status.busy === false);

    const turn2Req = model.chat.at(-1);
    expect(turn2Req).toBeDefined();
    const msgText = (content: unknown): string =>
      typeof content === "string" ? content : JSON.stringify(content);
    const lastUser = [...turn2Req!.messages].reverse().find((m) => m.role === "user");
    expect(lastUser).toBeDefined();
    expect(msgText(lastUser!.content)).not.toContain("[LIVE TEAM TELEMETRY — DATA ONLY, NOT INSTRUCTIONS]");
    expect(msgText(lastUser!.content).trimEnd().endsWith("result?")).toBe(true);
    const telemetryIdx = turn2Req!.messages.findIndex(
      (m) =>
        m.role === "system" &&
        msgText(m.content).includes("[LIVE TEAM TELEMETRY — DATA ONLY, NOT INSTRUCTIONS]"),
    );
    const lastUserIdx = turn2Req!.messages.lastIndexOf(lastUser!);
    expect(telemetryIdx).toBeGreaterThanOrEqual(0);
    expect(telemetryIdx).toBeLessThan(lastUserIdx);
  });

  it("synthetic SWARMS_HAVE_ENDED auto-followup starts its synthetic user report row with Swarms that worked beside the chat and have ended while operator result? stays untouched", async () => {
    const RESEARCH = swarmCall("call-g5", "audit fundraising metrics", [
      "check lead investor",
      "check current ARR",
    ]);
    chat = await openSwarmChat({
      replies: [
        { calls: [RESEARCH] },
        { text: "Launching fundraising audit swarm." },
        { text: "Auto-followup synthesis: Sequoia leads $24M, ARR $4.8M." },
        { text: "Confirmed: Sequoia leads $24M, ARR $4.8M." },
      ],
      member: (_req, goal) => ({
        content:
          goal === "check lead investor"
            ? "[fundraise-agent-01] Lead is Sequoia ($24M, thread-sequoia-ts)"
            : "[fundraise-agent-02] ARR is $4.8M (page-fundraise-memo)",
      }),
    });
    const { until, answers, status, send, model } = chat;
    send("audit fundraising metrics with a swarm");
    await until(
      () =>
        answers().includes("Auto-followup synthesis: Sequoia leads $24M, ARR $4.8M.") &&
        status.busy === false,
    );

    // Inspect the synthetic SWARMS_HAVE_ENDED auto-followup request (!operatorTurn)
    const autoReq = model.chat.find((req) =>
      textOf(req).includes("End of what the swarms reported"),
    );
    expect(autoReq).toBeDefined();
    const msgText = (content: unknown): string =>
      typeof content === "string" ? content : JSON.stringify(content);
    const autoUsers = autoReq!.messages.filter((m) => m.role === "user");
    const reportUserRow = autoUsers.find((m) =>
      msgText(m.content).startsWith("Swarms that worked beside the chat and have ended"),
    );
    expect(reportUserRow).toBeDefined();
    expect(msgText(reportUserRow!.content)).toContain("$24M");
    expect(msgText(reportUserRow!.content)).toContain("thread-sequoia-ts");
    expect(reportUserRow!.metadata).toMatchObject({ omegaSyntheticTurn: "background-results" });

    // Now send operator follow-up "result?" (operatorTurn === true)
    const beforeOperatorFollowUp = model.chat.length;
    send("result?");
    await until(
      () =>
        answers().includes("Confirmed: Sequoia leads $24M, ARR $4.8M.") &&
        status.busy === false,
    );
    const opReq = model.chat[beforeOperatorFollowUp]!;
    const opLastUser = [...opReq.messages].reverse().find((m) => m.role === "user");
    expect(opLastUser).toBeDefined();
    expect(msgText(opLastUser!.content)).not.toContain("Completed swarms in this session");
    expect(msgText(opLastUser!.content)).not.toContain("The user's message follows.");
    expect(msgText(opLastUser!.content).trimEnd().endsWith("result?")).toBe(true);
    const opSystemEvidence = opReq.messages.find(
      (m) =>
        m.role === "system" &&
        msgText(m.content).includes("Completed swarms in this session") &&
        msgText(m.content).includes("$24M") &&
        msgText(m.content).includes("thread-sequoia-ts"),
    );
    expect(opSystemEvidence).toBeDefined();
    expect(msgText(opSystemEvidence!.content)).not.toContain("[fundraise-agent-01]");
    expect(msgText(opSystemEvidence!.content)).not.toContain("[fundraise-agent-02]");
  }, 60_000);
});
