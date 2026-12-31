// A part that joins very many others, through a real `/swarm/v1` hub over HTTP and beside the same plan without one.
import {
  EchoModelProvider,
  clipArtifactWithMarker,
  createMockDecompositionProvider,
  createSwarmDispatchExecutor,
  type ModelProvider,
  type ModelRequest,
  type SwarmDispatchHubClient,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { startLoopbackSwarmHub } from "@omega/agent-server";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSwarmHubClient } from "../omega-server-client.js";
import { runSwarmWorker, swarmMemberInput } from "../swarm-worker.js";
import { runSociety } from "./run-society.js";
import { connectSwarmHub } from "./swarm-hub.js";

const OPERATOR = "serve-token-for-tests";
const SWARM_TOKEN = "swarm-token-for-tests";
const closing: (() => unknown)[] = [];
// A swarm that did not finish leaves its plan in the working directory, and a later run of the same swarm id goes on with
// it: each test has a directory of its own.
beforeEach(() => {
  const home = process.cwd();
  const dir = mkdtempSync(path.join(tmpdir(), "omega-swarm-join-"));
  process.chdir(dir);
  closing.push(() => {
    process.chdir(home);
    rmSync(dir, { recursive: true, force: true });
  });
});
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/** `parts` independent parts and one that joins them all. */
const plan = (parts: number) => {
  const ids = Array.from({ length: parts }, (_, index) => `subtask-${index + 1}`);
  const part = (id: string) => ({
    id,
    objective: `write ${id}`,
    role: "researcher",
    dependsOn: [],
    successCriterion: id,
  });
  const join = { ...part("subtask-0"), objective: "join them", dependsOn: ids };
  return createMockDecompositionProvider([...ids.map(part), join]);
};
/** The answer to a member: text of its own that is `size` long, or the joined answer. */
const answerTo = (objective: string, size: number): string => {
  if (objective.startsWith("join")) return "JOINED";
  const lines = Array.from(
    { length: Math.ceil(size / 20) },
    (_, line) => `${objective}, line ${line}`,
  );
  return lines.join("\n").slice(0, size);
};
/** The other members' answers in a member's input, as the runtime wrote them. */
const handedOver = (input: string): string =>
  /Prior completed subtask artifacts:\n[\s\S]*?(?=\n\n(?:Shared memory|SHARED MEMORY)|\n\[\/society|$)/u.exec(
    input,
  )?.[0] ?? "";

const society = (parts: number, extra: Partial<Parameters<typeof runSociety>[1]>) =>
  runSociety(
    { text: "compare them" },
    {
      provider: new EchoModelProvider(),
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: plan(parts),
      depth: 1,
      budget: { maxAgents: Number.POSITIVE_INFINITY },
      ...extra,
    },
    () => {},
  );

/** A real hub, the planner's client on it, and a worker with 32 slots that answers `size` characters to each part. */
async function swarm(size: number) {
  const hub = await startLoopbackSwarmHub({ operatorToken: OPERATOR });
  closing.push(() => hub.close());
  const target = { serverUrl: hub.url, swarmId: "alpha" };
  const seen = { asked: [] as string[], joined: "", largestBody: 0 };
  const client = await connectSwarmHub(
    { ...target, operatorToken: OPERATOR, swarmToken: SWARM_TOKEN },
    {
      fetchImpl: (url, init) => {
        seen.largestBody = Math.max(seen.largestBody, String(init?.body ?? "").length);
        return fetch(url, init);
      },
    },
  );
  const stop = new AbortController();
  const worker = runSwarmWorker({
    hub: createSwarmHubClient({ ...target, token: SWARM_TOKEN }),
    workerId: "w",
    slots: 32,
    watch: true,
    signal: stop.signal,
    runMember: async (lease) => {
      const objective = String(lease.item.payload.objective);
      seen.asked.push(objective);
      if (objective.startsWith("join")) seen.joined = handedOver(swarmMemberInput(lease));
      return { output: answerTo(objective, size), transcript: "" };
    },
  });
  closing.unshift(() => (stop.abort(), worker));
  return { swarmHub: { client, swarmId: "alpha" }, seen };
}

describe("a part that joins very many others", { timeout: 120_000 }, () => {
  it.each([
    [300, 4_000, 150_000],
    [12, 200_000, 700_000], // the runtime also recalls three answers uncut, and those travel as text
  ])("joins %i answers of %i characters as a run without a hub does", async (parts, size, body) => {
    const asked: string[] = [];
    let joined = "";
    const provider: ModelProvider = {
      id: "local",
      supports: ["text"],
      generate: async (request: ModelRequest) => {
        const input = request.messages.map((message) => String(message.content)).join("\n");
        const objective = /^(?:write subtask-\d+|join them)$/mu.exec(input)?.[0];
        if (objective === undefined) return { content: "" };
        asked.push(objective);
        if (objective.startsWith("join")) joined = handedOver(input);
        return { content: answerTo(objective, size) };
      },
    };
    await society(parts, { provider, maxConcurrentSubtasks: 64 });
    const { swarmHub, seen } = await swarm(size);
    const result = await society(parts, { swarmHub });

    expect(result.stoppedEarly).toBeUndefined();
    expect(result.text).toContain("JOINED");
    expect(asked).toHaveLength(parts + 1);
    expect(seen.asked.sort()).toEqual(asked.sort());
    expect(joined.length).toBeGreaterThan(parts * 1_990);
    expect(seen.joined).toBe(joined);
    expect(seen.largestBody).toBeLessThan(body); // the answers stay on the hub
  });

  it.each([
    [1_000, 4_000],
    [2_000, 1_000],
  ])("hands %i answers of %i characters to the part that joins them", async (parts, size) => {
    const { swarmHub, seen } = await swarm(size);
    const execute = createSwarmDispatchExecutor(swarmHub.client, { swarmId: "alpha" });
    const run = (id: string, objective: string, answers: ReadonlyMap<string, string>) => {
      const handoffs = [...answers].map(([depId, artifact]) => ({
        depId,
        state: "done",
        artifact,
      }));
      const texts = [...answers].map(
        ([id, answer]) => `Dependency ${id} artifact:\n${clipArtifactWithMarker(answer, 2_400)}`,
      );
      const dependencyContext = `Prior completed subtask artifacts:\n${texts.join("\n\n---\n\n")}`;
      const meshInbox = answers.size === 0 ? "" : `PRIOR SUBTASK HANDOFF:\n${dependencyContext}`;
      const subtask = {
        id,
        role: "researcher",
        successCriterion: id,
        dependsOn: [...answers.keys()],
      };
      const none = { meshInbox: "", recalledMemory: "", adoptedCapabilities: "" };
      const context = { ...none, subtask, dependencyHandoffs: handoffs, dependencyContext };
      const member = {
        subtaskId: id,
        objective,
        assignee: "m",
        societyId: "one",
        meshInbox,
        context,
      };
      return { answer: execute(member as Parameters<typeof execute>[0]), dependencyContext };
    };
    const ids = Array.from({ length: parts }, (_, index) => `subtask-${index + 1}`);
    const answered = await Promise.all(
      ids.map(async (id) => [id, await run(id, `write ${id}`, new Map()).answer] as const),
    );
    const join = run("subtask-0", "join them", new Map(answered));

    await expect(join.answer).resolves.toBe("JOINED");
    expect(seen.asked).toHaveLength(parts + 1);
    expect(seen.joined).toBe(join.dependencyContext);
    expect(seen.largestBody).toBeLessThan(parts * 400);
  });

  it("ends with the answers it has when the hub refuses the joining part, and asks for none again", async () => {
    const asked: string[] = [];
    const client: SwarmDispatchHubClient = {
      enqueue: ({ payload }) => {
        asked.push(String(payload.objective));
        if (String(payload.objective).startsWith("join")) throw new Error("HTTP 413 too large");
      },
      waitForResult: async ({ subtaskId }) => ({ artifact: `the answer of ${subtaskId}` }),
    };
    const result = await society(20, { swarmHub: { client, swarmId: "alpha" } });
    expect(asked.filter((objective) => objective.startsWith("write"))).toHaveLength(20);
    expect(new Set(asked).size).toBe(21);
    expect(result.stoppedEarly).toContain("the swarm hub refused subtask-0: HTTP 413 too large");
    for (let part = 1; part <= 20; part += 1)
      expect(result.text).toContain(`the answer of subtask-${part}`);
  });
});

describe("the same swarm id again", { timeout: 60_000 }, () => {
  const parts = (city: string) =>
    createMockDecompositionProvider(
      ["one", "two"].map((id) => ({
        id,
        objective: `write ${id} ${city}`,
        role: "researcher",
        dependsOn: [],
        successCriterion: id,
      })),
    );

  it("with --replan runs every part whose work changed, also one that was finished", async () => {
    const { swarmHub, seen } = await swarm(200);
    const lost: SwarmDispatchHubClient = {
      ...swarmHub.client,
      waitForResult: async (request) => {
        const result = await swarmHub.client.waitForResult(request);
        if (request.subtaskId === "two") throw new Error("the planner lost it");
        return result;
      },
    };
    const first = { ...swarmHub, client: lost };
    await society(0, { swarmHub: first, depth: 0, decompositionProvider: parts("paris") });
    const next = { swarmHub, depth: 0, decompositionProvider: parts("london") };
    await expect(society(0, next)).rejects.toThrow("add --replan");
    const result = await society(0, { ...next, replan: true });
    expect(seen.asked).toEqual(expect.arrayContaining(["write one london", "write two london"]));
    expect(result.text).toContain("write one london");
    expect(result.text).not.toContain("paris");
  });

  it("starts anew after a run that a helper team finished", async () => {
    let failed = false;
    const client: SwarmDispatchHubClient = {
      enqueue: () => undefined,
      waitForResult: async ({ subtaskId, nodeId }) => {
        if (nodeId === "alpha" && subtaskId === "two" && !failed) {
          failed = true;
          throw new Error("worker lost");
        }
        return { artifact: `the answer of ${subtaskId}` };
      },
    };
    const swarmHub = { client, swarmId: "alpha" };
    const first = await society(0, { swarmHub, depth: 2, decompositionProvider: parts("paris") });
    expect(failed).toBe(true);
    expect(first.stoppedEarly).toBeUndefined();
    const second = await society(0, { swarmHub, depth: 2, decompositionProvider: parts("rome") });
    expect(second.stoppedEarly).toBeUndefined();
  });
});
