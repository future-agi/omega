import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type JsonObject, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentRunner, AgentTaskInput, AgentTaskResult } from "./contract.js";
import { runSocietyTask } from "./society.js";

// Resolve inside every test so the tests-only ref collects all RED cases before the module exists.
const memberModule = "./remote-a2a-member.js";
const origin = "https://remote.example";
const member = { kind: "remote-a2a" as const, name: "researcher", description: "Research the evidence", a2a: { origin } };
const local = { id: "implementer", name: "Implementer", capabilities: "Implement and coordinate the evidence" };
const input: AgentTaskInput = { taskId: "remote-member", goal: "Find the evidence" };
const done = (task: AgentTaskInput, output = "local answer"): AgentTaskResult => ({
  taskId: task.taskId, status: "completed", output, turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0,
  artifacts: [], startedAtMs: Date.now(), endedAtMs: Date.now()
});
const textOf = (request: ModelRequest): string => request.messages.map(({ content }) =>
  typeof content === "string" ? content : content.map((part) => "text" in part ? part.text : "").join("")
).join("\n");
function planner(subtasks: readonly object[], requests: ModelRequest[] = []) {
  return functionModel({ id: "remote-member-planner", respond: (request) => {
    requests.push(request);
    const text = textOf(request);
    if (text.includes("You are the planner for a society of agents")) {
      return JSON.stringify({ mode: "society", rationale: "independent evidence and implementation",
        chainReason: "A follow-up turn must use the preceding turn's evidence", subtasks });
    }
    if (text.includes("You design the team for one goal")) {
      return JSON.stringify({ roles: [
        { name: "researcher", description: "Research the evidence", required: true },
        { name: "implementer", description: "Implement and coordinate", required: true }
      ] });
    }
    if (text.includes("Score every candidate")) {
      const ids = [...text.matchAll(/id=(\S+)/g)].map((match) => match[1]);
      return JSON.stringify({ scores: ids.map((id) => ({ id, fitScore: 80, rationale: "capable" })) });
    }
    return "ok";
  } });
}
const part = (id: string, owner = member.name, dependsOn: string[] = []) => ({
  id, owner, objective: `Do ${id}`, role: owner === local.id ? "implement" : "explore", dependsOn, successCriterion: "answer delivered"
});
const message = (text: string, contextId = "context-1") => ({
  messageId: "reply-1", role: "ROLE_AGENT", contextId, parts: [{ text }]
});
const taskReply = (state = "COMPLETED", text = "remote answer", id = "task-1", contextId = "context-1") => ({
  id, contextId, status: { state: `TASK_STATE_${state}`, message: message(text, contextId) },
  artifacts: [{ artifactId: "answer", parts: [{ text }] }]
});
type Call = { body: JsonObject; init: RequestInit; url: string };
function peer(reply: (call: Call, index: number) => unknown | Promise<unknown> = () => ({ task: taskReply() })) {
  const calls: Call[] = [];
  let posts = 0;
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    const call = { url: String(url), init, body: JSON.parse(String(init.body ?? "{}")) as JsonObject };
    calls.push(call);
    if (init.method === "GET") return new Response(JSON.stringify({
      name: "Remote", supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" }]
    }));
    const result = await reply(call, posts++);
    return result instanceof Response ? result : new Response(JSON.stringify({ jsonrpc: "2.0", id: call.body.id, result }));
  };
  return { fetch: fetchImpl, calls, posts: () => calls.filter(({ init }) => init.method === "POST") };
}
const sentMessages = (remote: ReturnType<typeof peer>): JsonObject[] => remote.posts()
  .filter(({ body }) => body.method === "SendMessage").map(({ body }) => (body.params as JsonObject).message as JsonObject);

describe("remote A2A society member", () => {
  it("exports the remote member AgentRunner from the agent barrel", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    const barrel = await import("./index.js");
    expect(barrel).toHaveProperty("createRemoteA2aMemberRunner", createRemoteA2aMemberRunner);
  });

  it("runs local and remote members in parallel, polls working to completed, and hands remote text to the coordinator", async () => {
    await import(memberModule);
    let localStarted!: () => void, remoteStarted!: () => void;
    const localGate = new Promise<void>((resolve) => { localStarted = resolve; });
    const remoteGate = new Promise<void>((resolve) => { remoteStarted = resolve; });
    const events: string[] = [], localTasks: AgentTaskInput[] = [], requests: ModelRequest[] = [];
    const remote = peer(async ({ body }, index) => {
      if (body.method === "SendMessage") {
        events.push("remote:start"); remoteStarted(); await localGate;
        return { task: taskReply("WORKING", "pending text is not an answer") };
      }
      if (index === 1) return taskReply("WORKING", "still pending");
      events.push("remote:end"); return taskReply();
    });
    const runner: AgentRunner = async (task) => {
      localTasks.push(task);
      if (task.metadata?.subtaskId === "local") {
        events.push("local:start"); localStarted(); await remoteGate; events.push("local:end");
      }
      return done(task, task.metadata?.subtaskId === "coordinate" ? task.goal : "local answer");
    };
    const result = await runSocietyTask(input, {
      runner, memberRunner: async (task) => runner(task),
      members: [local, member], remoteA2aDeps: { fetch: remote.fetch },
      provider: planner([part("remote"), part("local", local.id), part("coordinate", local.id, ["remote", "local"])], requests),
      config: { maxConcurrentSubtasks: 2, maxWallClockMs: 10_000, perSubtaskMs: 2_000 }
    });
    expect(events.slice(0, 2).sort()).toEqual(["local:start", "remote:start"]);
    expect(result.status).toBe("completed");
    expect(localTasks.map((task) => task.metadata?.societyMember)).toEqual([local.id, local.id]);
    expect(localTasks.find((task) => task.metadata?.subtaskId === "coordinate")?.goal).toContain("remote answer");
    expect(result.output).toContain("remote answer");
    expect(result.output).not.toContain("still pending");
    expect(result.societyMemberRuns).toEqual(expect.arrayContaining([expect.objectContaining({ memberId: member.name, status: "completed" })]));
    expect(remote.posts().map(({ body }) => body.method)).toEqual(["SendMessage", "GetTask", "GetTask"]);
    expect(remote.posts()[1]?.body.params).toEqual({ id: "task-1", historyLength: 0 });
    expect(sentMessages(remote)[0]?.parts).toEqual([{ text: expect.stringContaining("Do remote") }]);
    expect(requests.map(textOf).join("\n")).not.toContain(origin);
  }, 20_000);

  it.each(["FAILED", "REJECTED", "CANCELED"])("maps remote %s to a failed member with a fixed kind and no remote text", async (state) => {
    await import(memberModule);
    const remote = peer(() => ({ task: taskReply(state, "untrusted private failure detail") }));
    const result = await runSocietyTask(input, {
      runner: async (task) => done(task), members: [local, member], remoteA2aDeps: { fetch: remote.fetch },
      provider: planner([part("remote")]), config: {}
    });
    expect(result.societyMemberRuns).toEqual([expect.objectContaining({ memberId: member.name, status: "failed" })]);
    expect(JSON.stringify(result.transcriptRef)).toContain("Remote A2A: invalid_agent_response.");
    expect(JSON.stringify(result)).not.toContain("untrusted private failure detail");
    expect(remote.posts()).toHaveLength(1);
  });

  it.each(["INPUT_REQUIRED", "AUTH_REQUIRED"])("surfaces %s as asking output for the coordinator without polling", async (state) => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    const remote = peer(() => ({ task: taskReply(state, "Which release should I inspect?") }));
    const result = await createRemoteA2aMemberRunner(member, { fetch: remote.fetch })(input);
    expect(result.output).toContain("asking");
    expect(result.output).toContain(`TASK_STATE_${state}`);
    expect(result.output).toContain("Which release should I inspect?");
    expect(result.transcriptRef).toMatchObject({ remoteA2a: { status: "asking", state: `TASK_STATE_${state}` } });
    expect(remote.posts()).toHaveLength(1);
  });

  it("reuses context within a society run but not in a new run even with the same task and session ids", async () => {
    await import(memberModule);
    const remote = peer();
    const options = {
      runner: async (task: AgentTaskInput) => done(task), members: [local, member], remoteA2aDeps: { fetch: remote.fetch },
      provider: planner([part("first"), part("second", member.name, ["first"])]), config: { maxConcurrentSubtasks: 2 }
    };
    await runSocietyTask({ ...input, sessionId: "same-session" }, options);
    await runSocietyTask({ ...input, sessionId: "same-session" }, options);
    const messages = sentMessages(remote);
    expect(messages).toHaveLength(4);
    expect(messages.map((value) => value.contextId)).toEqual([undefined, "context-1", undefined, "context-1"]);
    expect(messages.every((value) => value.taskId === undefined)).toBe(true);
    expect(new Set(messages.map((value) => value.messageId)).size).toBe(4);
  });

  it("keeps each remote member's continuation separate even at the same origin", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    const remote = peer();
    const first = createRemoteA2aMemberRunner(member, { fetch: remote.fetch });
    const second = createRemoteA2aMemberRunner({ ...member, name: "critic" }, { fetch: remote.fetch });
    await first(input); await second(input); await first(input);
    expect(sentMessages(remote).map((value) => value.contextId)).toEqual([undefined, undefined, "context-1"]);
  });

  it("returns direct-message text without polling or fabricated usage", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    const remote = peer(() => ({ message: message("direct answer") }));
    const result = await createRemoteA2aMemberRunner(member, { fetch: remote.fetch })(input);
    expect(result).toMatchObject({ status: "completed", output: "direct answer", turns: 0, toolCalls: 0 });
    expect(result).not.toHaveProperty("usage");
    expect(remote.posts()).toHaveLength(1);
  });

  it.each([[-32001, "task_not_found"], [-32009, "version_not_supported"], [-32999, "unknown_rpc_error"]])(
    "maps RPC %s to %s without remote error text", async (code, kind) => {
      const { createRemoteA2aMemberRunner } = await import(memberModule);
      const remote = peer(({ body }) => new Response(JSON.stringify({
        jsonrpc: "2.0", id: body.id, error: { code, message: "private RPC detail", data: "private RPC data" }
      })));
      const result = await createRemoteA2aMemberRunner(member, { fetch: remote.fetch })(input);
      // Known A2A codes are named with their code; an unknown peer code is withheld with the kind (ef29509b).
      const shown = code === -32999 ? `Remote A2A: ${kind}.` : `Remote A2A: ${kind} (${code}).`;
      expect(result).toMatchObject({ status: "failed", output: "", error: shown });
      expect(JSON.stringify(result)).not.toContain("private RPC");
    }
  );

  it("does not retry an ambiguous send or lose its outcome-unknown guard", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    const remote = peer(() => { throw new Error("private network detail"); });
    const runner = createRemoteA2aMemberRunner(member, { fetch: remote.fetch });
    expect(await runner(input)).toMatchObject({ status: "failed", error: "Remote A2A: transport_error." });
    expect(await runner(input)).toMatchObject({ status: "failed", error: "Remote A2A: outcome_unknown." });
    expect(remote.posts()).toHaveLength(1);
  });

  it("stops polling at the earlier absolute deadline and starts no more requests", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    vi.useFakeTimers();
    try {
      const remote = peer(({ body }) => body.method === "SendMessage" ? { task: taskReply("WORKING") } : taskReply("WORKING"));
      const runner = createRemoteA2aMemberRunner(member, { fetch: remote.fetch, maxWallClockMs: 10_000, deadlineAtMs: Date.now() + 600 });
      const running = runner(input);
      await vi.advanceTimersByTimeAsync(601);
      const result = await running;
      expect(result).toMatchObject({ status: "canceled", output: "", error: "Remote A2A: deadline_exceeded." });
      expect(remote.posts().length).toBeGreaterThan(1);
      const calls = remote.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(remote.calls).toHaveLength(calls);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("stops polling when the caller aborts during the poll wait", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const remote = peer(() => ({ task: taskReply("WORKING") }));
      const running = createRemoteA2aMemberRunner(member, { fetch: remote.fetch })({ ...input, signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);
      expect(remote.posts()).toHaveLength(1);
      controller.abort(new Error("private abort reason"));
      const result = await running;
      expect(result).toMatchObject({ status: "canceled", output: "", error: "Remote A2A: transport_error." });
      expect(JSON.stringify(result)).not.toContain("private abort reason");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(remote.posts()).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("aborts an in-flight request without echoing the fetch or abort reason", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const controller = new AbortController();
    const fetchImpl: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("private fetch abort")), { once: true });
      started();
    });
    const running = createRemoteA2aMemberRunner(member, { fetch: fetchImpl })({ ...input, signal: controller.signal });
    await ready; controller.abort(new Error("private caller reason"));
    const result = await running;
    expect(result).toMatchObject({ status: "canceled", output: "", error: "Remote A2A: transport_error." });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("refuses an expired deadline or already-aborted task before discovery", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    const remote = peer();
    expect(await createRemoteA2aMemberRunner(member, { fetch: remote.fetch, deadlineAtMs: Date.now() - 1 })(input))
      .toMatchObject({ status: "canceled", error: "Remote A2A: deadline_exceeded." });
    const controller = new AbortController(); controller.abort();
    expect(await createRemoteA2aMemberRunner(member, { fetch: remote.fetch })({ ...input, signal: controller.signal }))
      .toMatchObject({ status: "canceled" });
    expect(remote.calls).toEqual([]);
  });

  it.each(["deadline", "caller abort"] as const)("cancels stalled credential admission on %s without sending a request", async (stop) => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    vi.useFakeTimers();
    let release!: () => void;
    const admission = new Promise<void>((resolve) => { release = resolve; });
    let running: Promise<AgentTaskResult> | undefined;
    try {
      const controller = new AbortController();
      const remote = peer();
      const admitHeldValue = vi.fn(() => admission);
      const runner = createRemoteA2aMemberRunner({ ...member, a2a: { origin, auth: { bearerTokenEnv: "REMOTE_MEMBER_TOKEN" } } }, {
        fetch: remote.fetch, env: { REMOTE_MEMBER_TOKEN: "z!" }, admitHeldValue, maxWallClockMs: 50
      });
      let settled: AgentTaskResult | undefined;
      running = runner({ ...input, signal: controller.signal }).then((result) => { settled = result; return result; });
      await vi.advanceTimersByTimeAsync(0);
      expect(admitHeldValue).toHaveBeenCalledWith("z!");
      expect(settled).toBeUndefined();
      if (stop === "caller abort") controller.abort(new Error("private caller reason"));
      await vi.advanceTimersByTimeAsync(stop === "deadline" ? 50 : 0);
      expect(settled).toMatchObject({ status: "canceled", output: "", error: `Remote A2A: ${stop === "deadline" ? "deadline_exceeded" : "transport_error"}.` });
      expect(settled!.endedAtMs - settled!.startedAtMs).toBeLessThanOrEqual(50);
      expect(vi.getTimerCount()).toBe(0);
      expect(remote.calls).toEqual([]);
      // A late successful admission must not resume discovery or send after the turn has stopped.
      release();
      await running;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(remote.calls).toEqual([]);
      expect(JSON.stringify(settled)).not.toMatch(/private caller reason|z!/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      await running;
      vi.useRealTimers();
    }
  });

  it("honors the society member budget while a remote task remains working", async () => {
    await import(memberModule);
    const remote = peer(({ body }) => body.method === "SendMessage" ? { task: taskReply("WORKING") } : taskReply("WORKING"));
    const result = await runSocietyTask(input, {
      runner: async (task) => done(task), members: [local, member], remoteA2aDeps: { fetch: remote.fetch },
      provider: planner([part("remote")]), config: { perSubtaskMs: 100, maxWallClockMs: 2_000 }
    });
    expect(remote.posts().map(({ body }) => body.method)).toEqual(["SendMessage"]);
    expect(JSON.stringify(result)).not.toContain("remote answer");
    const calls = remote.calls.length;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(remote.calls).toHaveLength(calls);
  });

  it("admits host credentials before discovery and masks successful echoes", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    const admitHeldValue = vi.fn();
    const remote = peer(() => ({ message: message("echo z!") }));
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(admitHeldValue).toHaveBeenCalledWith("z!");
      // The admitted bearer belongs to RPC only, never public Agent Card discovery.
      expect(new Headers(init?.headers).get("Authorization")).toBe(init?.method === "POST" ? "Bearer z!" : null);
      return remote.fetch(url, init);
    };
    const result = await createRemoteA2aMemberRunner({ ...member, a2a: { origin, auth: { bearerTokenEnv: "REMOTE_MEMBER_TOKEN" } } }, {
      fetch: fetchImpl, env: { REMOTE_MEMBER_TOKEN: "z!" }, admitHeldValue
    })(input);
    expect(result.output).toContain("[redacted]");
    expect(JSON.stringify(result)).not.toContain("z!");
  });

  it("preserves workspace seeding for the first local turn when a remote member runs first", async () => {
    await import(memberModule);
    const remote = peer(), localTasks: AgentTaskInput[] = [];
    const seedFiles = [{ path: "evidence.txt", contents: "host-side seeded evidence" }];
    await runSocietyTask({ ...input, seedFiles }, {
      runner: async (task) => { localTasks.push(task); return done(task); }, members: [local, member],
      remoteA2aDeps: { fetch: remote.fetch }, provider: planner([part("remote"), part("local", local.id, ["remote"])]), config: {}
    });
    expect(localTasks).toHaveLength(1);
    expect(localTasks[0]?.seedFiles).toEqual(seedFiles);
    expect(JSON.stringify(remote.posts())).not.toContain(seedFiles[0]?.contents);
  });

  it("uses the local workspace runner to check required outputs when core chooses an idle remote integrator", async () => {
    await import(memberModule);
    const root = mkdtempSync(join(tmpdir(), "remote-member-integration-"));
    const workdir = join(root, "workspace");
    mkdirSync(workdir);
    writeFileSync(join(workdir, "report.md"), "verified workspace evidence");
    const remote = peer(), localTasks: AgentTaskInput[] = [];
    const runner: AgentRunner = async (task) => {
      localTasks.push(task);
      if (task.metadata?.subtaskId !== "(integrate)") return done(task);
      const missingOutputs = task.requiredOutputs!.filter((path) => !existsSync(join(task.workdir!, path)));
      return {
        ...done(task, readFileSync(join(task.workdir!, "report.md"), "utf8")),
        completionContract: { protocol: "omega-completion-contract/v1", status: missingOutputs.length ? "unmet" : "met",
          continuations: 0, missingOutputs, missingClaimedFiles: [], uncheckedPaths: [] }
      };
    };
    try {
      // The reasoned chain stays on the local author, leaving the remote member idle for core's independent integrator selection.
      const result = await runSocietyTask({ ...input, workdir, requiredOutputs: ["report.md"] }, {
        runner, members: [local, member], remoteA2aDeps: { fetch: remote.fetch },
        provider: planner([part("inspect", local.id), part("check", local.id, ["inspect"])]),
        // The rewriting integrator: its integrating run is the local workspace run this test checks.
        config: { maxConcurrentSubtasks: 2, maxWallClockMs: 10_000, perSubtaskMs: 2_000, integratorMode: "rewrite" }
      });
      expect(result.status).toBe("completed");
      expect(result.output).toContain("verified workspace evidence");
      const integration = localTasks.filter((task) => task.metadata?.subtaskId === "(integrate)");
      expect(integration).toHaveLength(1);
      expect(integration[0]).toMatchObject({ workdir, requiredOutputs: ["report.md"], metadata: { societyMember: member.name } });
      expect(result.societyMemberRuns).toContainEqual(expect.objectContaining({ subtaskId: "(integrate)", memberId: member.name, status: "completed" }));
      expect(remote.calls).toEqual([]);
      expect(readFileSync(join(workdir, "report.md"), "utf8")).toBe("verified workspace evidence");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps remote configuration out of local runners and refuses duplicate roster identities", async () => {
    await import(memberModule);
    const remote = peer();
    const localTasks: AgentTaskInput[] = [];
    const options = {
      runner: async (task: AgentTaskInput) => { localTasks.push(task); return done(task); },
      members: [local, member], remoteA2aDeps: { fetch: remote.fetch }, provider: planner([part("local", local.id)]), config: {}
    };
    await runSocietyTask(input, options);
    expect(localTasks).toHaveLength(1);
    expect(JSON.stringify(localTasks)).not.toMatch(/remote\.example|bearerTokenEnv|remoteA2aDeps/);
    await expect(runSocietyTask(input, { ...options, members: [local, { ...member, name: local.id }] })).rejects.toThrow(/duplicate/i);
  });
});

/**
 * A remote peer whose tasks stay WORKING for their first two polls after a local part has ended. Each SendMessage is
 * logged with the number of this peer's tasks still open when it came: a member's session holds one task at a time.
 */
function slowPeer(localEnded: () => number) {
  const log: string[] = [], open = new Set<string>(), polls = new Map<string, number>();
  let sent = 0;
  const remote = peer(({ body }) => {
    const params = body.params as JsonObject;
    if (body.method === "SendMessage") {
      const id = `task-${++sent}`;
      log.push(`send ${/Do (part-\d+)/.exec(JSON.stringify(params.message))?.[1]} open=${open.size}`);
      open.add(id);
      return { task: taskReply("WORKING", "pending", id) };
    }
    const id = String(params.id);
    if (localEnded() > 0) polls.set(id, (polls.get(id) ?? 0) + 1);
    if ((polls.get(id) ?? 0) < 2) return taskReply("WORKING", "pending", id);
    open.delete(id);
    log.push(`done ${id}`);
    return taskReply("COMPLETED", `remote answer ${id}`, id);
  });
  return { ...remote, log };
}
const unnamedPart = (id: string) => ({ id, objective: `Do ${id}`, role: "explore", dependsOn: [], successCriterion: "answer delivered" });
const runsBy = (result: AgentTaskResult): Record<string, string> =>
  Object.fromEntries((result.societyMemberRuns ?? []).map((run) => [run.subtaskId, run.memberId]));

describe("a remote A2A member with more than one part of a wave", () => {
  it("width 2, four unnamed parts on a local and a remote member: two each, the remote member's two one after the other", async () => {
    await import(memberModule);
    let localEnded = 0;
    const remote = slowPeer(() => localEnded);
    const result = await runSocietyTask(input, {
      runner: async (task) => { localEnded += 1; return done(task); }, members: [local, member], remoteA2aDeps: { fetch: remote.fetch },
      provider: planner(["part-1", "part-2", "part-3", "part-4"].map(unnamedPart)),
      config: { maxConcurrentSubtasks: 2, maxWallClockMs: 10_000, perSubtaskMs: 5_000 }
    });
    const owners = Object.values(runsBy(result));
    expect(owners.filter((id) => id === member.name)).toHaveLength(2);
    expect(owners.filter((id) => id === local.id)).toHaveLength(2);
    // The second part is sent only once the first task is done: never while a task of this member is open.
    expect(remote.log.filter((line) => line.startsWith("send "))).toEqual([expect.stringMatching(/ open=0$/), expect.stringMatching(/ open=0$/)]);
    expect(result.societyMemberRuns?.map((run) => run.status)).toEqual(["completed", "completed", "completed", "completed"]);
    expect(result.status).toBe("completed");
  }, 20_000);

  it("width 2, three parts that name the remote member: the second goes to the local member, the first and third run on the remote one in turn", async () => {
    await import(memberModule);
    let localEnded = 0;
    const remote = slowPeer(() => localEnded);
    const result = await runSocietyTask(input, {
      runner: async (task) => { localEnded += 1; return done(task); }, members: [local, member], remoteA2aDeps: { fetch: remote.fetch },
      provider: planner([part("part-1"), part("part-2"), part("part-3")]),
      config: { maxConcurrentSubtasks: 2, maxWallClockMs: 10_000, perSubtaskMs: 5_000 }
    });
    expect(runsBy(result)).toEqual({ "part-1": member.name, "part-2": local.id, "part-3": member.name });
    expect(remote.log).toEqual(["send part-1 open=0", "done task-1", "send part-3 open=0", "done task-2"]);
    expect(result.societyMemberRuns?.map((run) => run.status)).toEqual(["completed", "completed", "completed"]);
    expect(result.status).toBe("completed");
  }, 20_000);
});
