// The review and the remote board through the real client and the real server: what a decision does to the project's
// files, who may decide, and a hub's stream passed on without its address or token.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveSocietyMemberWorkDirectoryOptions,
  snapshotSocietyWorkDirectory,
  writeSocietyReview,
  type SocietyReviewVerdict,
} from "@omega/core";
import {
  followSwarmBoard,
  SocietyBoardModel,
  StudioClient,
  SwarmBoardRefusedError,
} from "@omega/studio-protocol";
import { listReceipts } from "@omega/studio-protocol/client";
import { startStudioServer, type StudioServerOptions } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function studio(options: Partial<StudioServerOptions> = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-studio-review-")));
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  const server = await startStudioServer({
    devStore,
    project: { name: "review", root, source: "manifest", secretValues: [], entries: [] },
    ...options,
  });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
    await rm(root, { recursive: true, force: true });
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  return { root, client, url: server.url, token: server.token };
}

/** A run whose staged copy changed one file for each result. */
async function leaveReview(
  root: string,
  results: Readonly<Record<string, SocietyReviewVerdict>>,
): Promise<void> {
  const runDirectory = path.join(root, ".omega/society-copies/run-1");
  const staged = path.join(runDirectory, "root");
  mkdirSync(staged, { recursive: true });
  for (const id of Object.keys(results)) {
    writeFileSync(path.join(root, `${id}.txt`), "before");
    writeFileSync(path.join(staged, `${id}.txt`), "after");
  }
  const options = resolveSocietyMemberWorkDirectoryOptions({
    parentDirectory: runDirectory,
    ignoreNames: [".omega"],
  });
  writeSocietyReview({
    runDirectory,
    runId: "run-1",
    options,
    recorded: {
      unfinished: [],
      steps: await Promise.all(
        Object.keys(results).map(async (id) => ({
          by: [id],
          path: `${id}.txt`,
          before: (await snapshotSocietyWorkDirectory(root, options)).entries.get(`${id}.txt`)!,
          after: (await snapshotSocietyWorkDirectory(staged, options)).entries.get(`${id}.txt`)!,
        })),
      ),
    },
    before: (await snapshotSocietyWorkDirectory(root, options)).entries,
    after: (await snapshotSocietyWorkDirectory(staged, options)).entries,
    entries: Object.entries(results).map(([id, verdict]) => ({
      id,
      memberId: `member-${id}`,
      verdict,
      decision: "pending" as const,
      rollup: id,
      changes: [{ path: `${id}.txt`, change: "changed" as const }],
    })),
  });
}

describe("reviewing a society's changes in Studio", () => {
  it("lists the run, accepts the verified results alone, and never applies a rejected one", async () => {
    const { root, client } = await studio();
    expect(await client.societyReviews()).toEqual({ reviews: [] });
    await leaveReview(root, { good: "verified", loose: "unverified", broken: "failed" });
    const read = (id: string): string => readFileSync(path.join(root, `${id}.txt`), "utf8");

    const { reviews } = await client.societyReviews();
    expect(reviews[0]!.entries.map((entry) => entry.id)).toEqual(["broken", "loose", "good"]);
    const bulk = await client.decideSocietyReview("run-1", { acceptVerified: true });
    expect(bulk.applied).toEqual(["good.txt"]);
    expect([read("good"), read("loose"), read("broken")]).toEqual(["after", "before", "before"]);

    await client.decideSocietyReview("run-1", { reject: ["loose"], accept: ["broken"] });
    expect([read("loose"), read("broken")]).toEqual(["before", "after"]);
    await expect(client.decideSocietyReview("run-1", { accept: ["loose"] })).rejects.toMatchObject({
      status: 409,
    });
    expect(read("loose")).toBe("before");
    expect(await client.societyReviews()).toEqual({ reviews: [] });
    const receipts = await listReceipts(client);
    expect(
      receipts.receipts.filter((receipt) => receipt.operationId === "decideSocietyReview").length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("refuses a bad body, an unknown run and a caller who is no approver", async () => {
    const { root, client } = await studio();
    await leaveReview(root, { good: "verified" });
    await expect(client.decideSocietyReview("run-1", {})).rejects.toMatchObject({ status: 400 });
    await expect(client.decideSocietyReview("run-1", { accept: ["nobody"] })).rejects.toMatchObject(
      { status: 400 },
    );
    await expect(
      client.decideSocietyReview("run-2", { acceptVerified: true }),
    ).rejects.toMatchObject({ status: 404 });

    const closed = await studio({ societyApprovers: ["somebody-else"] });
    await leaveReview(closed.root, { good: "verified" });
    await expect(
      closed.client.decideSocietyReview("run-1", { acceptVerified: true }),
    ).rejects.toMatchObject({ status: 403 });
    expect(readFileSync(path.join(closed.root, "good.txt"), "utf8")).toBe("before");
    expect(existsSync(path.join(closed.root, ".omega/society-copies/run-1"))).toBe(true);
  });
});

describe("the board of a remote swarm in Studio", () => {
  const event = (sequence: number, memberId: string) => ({
    protocol: "omega-society-tree-event/v0",
    runId: "swarm:alpha",
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind: "agent.task.progress",
    nodeId: "team",
    metadata: { memberId, taskId: memberId, pool: "vms", placement: "remote" },
  });
  const frame = (item: ReturnType<typeof event>): string =>
    `id: ${item.runId}:${item.sequence}\nevent: ${item.kind}\ndata: ${JSON.stringify(item)}\n\n`;

  async function hub(answer: (request: IncomingMessage, response: ServerResponse) => void) {
    const server = createServer(answer);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    return {
      serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      swarmId: "alpha",
      token: "swarm-secret",
    };
  }

  it("passes the hub's frames on and goes on from the last event after the hub dropped the stream", async () => {
    const asked: Array<{
      url: string | undefined;
      authorization: string | undefined;
      after: unknown;
    }> = [];
    const swarmHub = await hub((request, response) => {
      asked.push({
        url: request.url,
        authorization: request.headers.authorization,
        after: request.headers["last-event-id"],
      });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(frame(event(asked.length, `member-${asked.length}`)));
      if (asked.length === 1) response.end();
    });
    const { client } = await studio({ swarmHub });
    expect((await client.info()).capabilities).toContain("swarm-board");
    const model = new SocietyBoardModel();
    const stop = new AbortController();
    const following = followSwarmBoard({
      model,
      signal: stop.signal,
      retryMs: 1,
      onChange: () => undefined,
      connect: (lastEventId, signal) => client.openSwarmBoard(lastEventId, signal),
    });
    await vi.waitFor(() => expect(model.members.size).toBe(2), { timeout: 10_000 });
    stop.abort();
    await following;
    expect(model.members.get("member-2")).toMatchObject({ pool: "vms" });
    const url = "/swarm/v1/swarms/alpha/events?view=summary";
    expect(asked.slice(0, 2)).toEqual([
      { url, authorization: "Bearer swarm-secret", after: undefined },
      { url, authorization: "Bearer swarm-secret", after: "swarm:alpha:1" },
    ]);
  });

  it("ends the page's stream when the hub goes silent, so the page asks again", async () => {
    let asked = 0;
    const silent = await hub((_request, response) => {
      asked += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(frame(event(asked, `member-${asked}`)));
    });
    const { client } = await studio({ swarmHub: { ...silent, idleMs: 100 }, heartbeatMs: 20 });
    const model = new SocietyBoardModel();
    const stop = new AbortController();
    const connections: string[] = [];
    const following = followSwarmBoard({
      model,
      signal: stop.signal,
      retryMs: 1,
      onChange: () => undefined,
      onConnection: (connection) => connections.push(connection),
      connect: (lastEventId, signal) => client.openSwarmBoard(lastEventId, signal),
    });
    await vi.waitFor(() => expect(model.members.size).toBeGreaterThan(1), { timeout: 10_000 });
    stop.abort();
    await following;
    expect(connections.slice(0, 3)).toEqual(["connecting", "live", "reconnecting"]);
  });

  it("answers 404 without a hub, 403 to a caller who is no approver, 409 when the hub refuses and 502 when it is away", async () => {
    const status = async (
      options: Partial<StudioServerOptions>,
    ): Promise<{ status: number; body: string }> => {
      const { client } = await studio(options);
      const response = await client.openSwarmBoard(undefined, AbortSignal.timeout(10_000));
      return { status: response.status, body: await response.text() };
    };
    const refusing = await hub((_request, response) => response.writeHead(401).end("no"));
    expect((await status({})).status).toBe(404);
    expect((await status({ swarmHub: refusing, societyApprovers: [] })).status).toBe(403);
    const refused = await status({ swarmHub: refusing });
    expect(refused.status).toBe(409);
    expect(refused.body).not.toContain("swarm-secret");
    expect(refused.body).not.toContain(refusing.serverUrl);
    expect(
      (await status({ swarmHub: { ...refusing, serverUrl: "http://127.0.0.1:1" } })).status,
    ).toBe(502);
    const { client } = await studio({ swarmHub: refusing });
    await expect(
      followSwarmBoard({
        model: new SocietyBoardModel(),
        signal: AbortSignal.timeout(10_000),
        onChange: () => undefined,
        connect: (id, signal) => client.openSwarmBoard(id, signal),
      }),
    ).rejects.toBeInstanceOf(SwarmBoardRefusedError);
  });
});
