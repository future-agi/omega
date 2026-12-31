// `omega society run --swarm` against a real `/swarm/v1` hub over HTTP: the planner, the hub and a worker each talk
// only through the hub's routes, and the hub goes away and comes back while a member runs.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startLoopbackSwarmHub, type LoopbackSwarmHub } from "@omega/agent-server";
import type { SwarmDispatchRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSwarmHubClient } from "../omega-server-client.js";
import { createSwarmRelayClient, runSwarmWorker, type SwarmMemberRunner } from "../swarm-worker.js";
import { connectSwarmHub, createSwarmHubController } from "./swarm-hub.js";

const OPERATOR = "serve-token-for-tests";
const SWARM_TOKEN = "swarm-token-for-tests";

let directory: string;
let hub: LoopbackSwarmHub;
let port: number;
const open = async (): Promise<void> => {
  hub = await startLoopbackSwarmHub({
    operatorToken: OPERATOR,
    databasePath: path.join(directory, "hub.sqlite"),
    ownerId: `hub-${Math.random()}`,
    ...(port === 0 ? {} : { port }),
  });
  port = Number(new URL(hub.url).port);
};
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-planner-"));
  port = 0;
  await open();
});
afterEach(async () => {
  await hub.close();
  await rm(directory, { recursive: true, force: true });
});

const connect = (swarmId = "alpha") =>
  connectSwarmHub(
    { serverUrl: hub.url, swarmId, operatorToken: OPERATOR, swarmToken: SWARM_TOKEN },
    { retryMs: 50 },
  );
const request = (subtaskId: string, signal?: AbortSignal): SwarmDispatchRequest => ({
  kind: "society.subtask",
  swarmId: "alpha",
  nodeId: "node one",
  subtaskId,
  idempotencyKey: `alpha/node one/${subtaskId}`,
  requires: { role: "explore" },
  maxAttempts: 3,
  payload: { objective: `do ${subtaskId}` },
  ...(signal === undefined ? {} : { signal }),
});
const work = (runMember: SwarmMemberRunner, maxRuns = 1) =>
  runSwarmWorker({
    hub: createSwarmHubClient({ serverUrl: hub.url, swarmId: "alpha", token: SWARM_TOKEN }),
    workerId: "w",
    slots: 1,
    watch: true,
    maxRuns,
    runMember,
  });

describe("the planner's swarm hub client", () => {
  it("in local-only mode sends nothing to a hub on another machine, and does not wait for it", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const fetchImpl = vi.fn<typeof fetch>();
    try {
      await expect(
        connectSwarmHub(
          {
            serverUrl: "https://hub.example",
            swarmId: "alpha",
            operatorToken: OPERATOR,
            swarmToken: SWARM_TOKEN,
          },
          { fetchImpl },
        ),
      ).rejects.toThrow("A remote Omega server is off in local-only mode (OMEGA_LOCAL_ONLY=1)");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("in local-only mode a watching worker ends too, instead of asking such a hub again and again", async () => {
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    const hub = createSwarmHubClient({
      serverUrl: "https://hub.example",
      swarmId: "alpha",
      token: SWARM_TOKEN,
    });
    try {
      await expect(
        runSwarmWorker({ hub, workerId: "w", slots: 2, watch: true, runMember: vi.fn() }),
      ).rejects.toThrow("A remote Omega server is off in local-only mode (OMEGA_LOCAL_ONLY=1)");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("opens the swarm, hands over a member and gets its answer and its token use back", async () => {
    const client = await connect();
    await client.enqueue(request("a"));
    const answer = client.waitForResult(request("a"));
    await work(async (lease) => ({
      output: `did: ${String(lease.item.payload.objective)}`,
      transcript: "",
      usage: { inputTokens: 5, outputTokens: 2 },
    }));
    await expect(answer).resolves.toEqual({
      artifact: "did: do a",
      usage: { inputTokens: 5, outputTokens: 2 },
      sequence: 1,
    });
  });

  it("waits for a hub that is away: the enqueue lands once and the answer arrives after its return", async () => {
    const client = await connect();
    await hub.close();
    const queued = client.enqueue(request("a"));
    const answer = client.waitForResult(request("a"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await open();
    await queued;
    const worker = await work(async () => ({ output: "A", transcript: "" }));
    await expect(answer).resolves.toMatchObject({ artifact: "A" });
    expect(worker.runs).toHaveLength(1);
    expect(hub.hub.results("alpha")).toHaveLength(1);
  }, 60_000);

  it("knows the model error members wait with, until the model answers", async () => {
    const client = await connect();
    await client.enqueue(request("a"));
    const answer = client.waitForResult(request("a"));
    let tries = 0;
    let known: string | undefined;
    await work(async () => {
      tries += 1;
      if (tries === 1) throw Object.assign(new Error("bad gateway"), { status: 502 });
      await expect.poll(() => (known = client.modelAway!()), { timeout: 5_000 }).toBeDefined();
      return { output: "A", transcript: "" };
    });
    expect(known).toBe("bad gateway");
    await expect(answer).resolves.toMatchObject({ artifact: "A" });
    expect(client.modelAway!()).toBeUndefined();
  }, 30_000);

  it("ends the item on the hub when the planner stops waiting", async () => {
    const client = await connect();
    await client.enqueue(request("a"));
    await client.cancel!(request("a"));
    expect(hub.hub.demand("alpha")).toEqual([]);
    expect(hub.hub.results("alpha")).toMatchObject([
      { status: "failed", error: "stopped_by_operator" },
    ]);
  });

  it("passes a member's question from its worker through the hub to the planner, and the answer back", async () => {
    const client = await connect();
    expect(client.relaysOverHub).toBe(true);
    const asked = request("a");
    const stop = client.serveRelay!(asked.idempotencyKey, async ({ memberId, question }) => ({
      memberId,
      reply: `${question} PELICAN`,
    }));
    const relay = { ask: true, delegate: false, hub: true };
    const payload = { ...asked.payload, relay, askMemberPeers: [{ id: "cy", role: "critic" }] };
    await client.enqueue({ ...asked, payload });
    const answer = client.waitForResult(asked);
    const target = { serverUrl: hub.url, swarmId: "alpha", token: SWARM_TOKEN };
    await runSwarmWorker({
      hub: { ...createSwarmHubClient(target), ...createSwarmRelayClient(target) },
      workerId: "w",
      slots: 1,
      watch: true,
      maxRuns: 1,
      runMember: async ({ ask }) => ({
        output: JSON.stringify(await ask.askMember!("cy", "Which codeword?")),
        transcript: "",
      }),
    });
    expect(JSON.stringify(await answer)).toContain("Which codeword? PELICAN");
    stop();
  });

  it("exposes the remote control adapter and records member, squad and swarm receipts", async () => {
    const client = await connect();
    await client.enqueue(request("member-a"));
    await client.enqueue({ ...request("member-b"), requires: { squad: "red" } });
    const paused = await client.control.pause("member-a", {
      nodeId: "node one",
      reason: "inspect before continuing",
    });
    expect(paused.status).toBe("delivered");
    expect(paused.receipt).toMatchObject({
      action: "pause",
      scope: "member",
      targetId: "member-a",
      actor: "operator",
    });
    expect(client.controller).toBe(client.control);
    expect(client.swarmControl).toBe(client.control);
    expect(typeof client.controller.pause).toBe("function");
    expect(typeof client.controller.resume).toBe("function");
    expect(typeof client.controller.stop).toBe("function");
    expect(typeof client.controller.steer).toBe("function");

    await client.control.resume("member-a", { nodeId: "node one" });
    expect((await client.control.pauseSquad("red")).status).toBe("delivered");
    await client.enqueue(request("member-c"));
    const steered = await client.control.steer("member-c", "check the next input", {
      nodeId: "node one",
    });
    expect(steered.status).toBe("queued");
    const stopped = await client.control.stop("member-c", { nodeId: "node one", reason: "done" });
    expect(stopped.status).toBe("delivered");
    await client.control.hold("maintenance");
    await client.control.release("maintenance complete");
    await client.control.hold("maintenance");
    const receipts = await client.control.receipts();
    expect(receipts.map((receipt) => receipt.action)).toEqual([
      "pause",
      "resume",
      "pause",
      "steer",
      "stop",
      "hold",
      "release",
      "hold",
    ]);
    expect(receipts.every((receipt) => receipt.hash.startsWith("sha256:"))).toBe(true);

    const unauthorized = createSwarmHubController({
      serverUrl: hub.url,
      swarmId: "alpha",
      operatorToken: "wrong-token",
      swarmToken: SWARM_TOKEN,
    });
    await expect(unauthorized.pause("missing-member")).rejects.toThrow("HTTP 401");
  });

  it("keeps the chain of control receipts when the mounted hub restarts", async () => {
    const client = await connect();
    await client.enqueue(request("member-a"));
    await client.control.pause("member-a", { nodeId: "node one", reason: "restart check" });
    await hub.close();
    await open();

    const receipts = await client.control.receipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      action: "pause",
      targetId: "member-a",
      reason: "restart check",
    });
    const restartedControl = createSwarmHubController({
      serverUrl: hub.url,
      swarmId: "alpha",
      operatorToken: OPERATOR,
      swarmToken: SWARM_TOKEN,
    });
    await expect(
      restartedControl.controlWithReceipt({
        scope: "member",
        action: "pause",
        memberId: "member-a",
        nodeId: "node one",
        reason: "restart check",
      }),
    ).resolves.toMatchObject({ receipt: { previousHash: receipts[0]!.hash } });
    expect(await restartedControl.receipts()).toHaveLength(2);
  });

  it("stops retrying an enqueue when the run ends, and says at once why a hub cannot be used", async () => {
    const client = await connect();
    await hub.close();
    const stop = new AbortController();
    const queued = client.enqueue(request("a", stop.signal));
    setTimeout(() => stop.abort(new Error("time is up")), 120);
    await expect(queued).rejects.toThrow("time is up");
    await expect(connect()).rejects.toThrow("no swarm hub answered at");
    await open();
    await expect(
      connectSwarmHub({
        serverUrl: hub.url,
        swarmId: "alpha",
        operatorToken: "wrong",
        swarmToken: SWARM_TOKEN,
      }),
    ).rejects.toThrow("refused the credential in OMEGA_SERVER_API_KEY (401)");
    await expect(connect("not a swarm id")).rejects.toThrow("HTTP 400");
  });
});
