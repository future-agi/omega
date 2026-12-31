// A worker that joins with its one-use token, against a real hub that takes signed requests only.
import {
  createMemorySwarmIdentityStore,
  createMemorySwarmStopStore,
  createSwarmSecurity,
  startLoopbackSwarmHub,
  type SwarmSecurity,
} from "@omega/agent-server";
import { afterEach, expect, it } from "vitest";
import { createSwarmHubClient } from "../omega-server-client.js";
import { runSwarmWorker } from "../swarm-worker.js";
import { enrollSwarmWorker, requestSwarmJoinToken } from "./join-token.js";

const OPERATOR = "serve-token-for-tests";
const ORG = "org-a";
const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

async function open() {
  let security!: SwarmSecurity;
  const local = await startLoopbackSwarmHub({
    operatorToken: OPERATOR,
    security: (host) =>
      (security = createSwarmSecurity(host, {
        orgId: ORG,
        identityStore: createMemorySwarmIdentityStore(),
        stopStore: createMemorySwarmStopStore(),
        workersIn: () => [],
        onDestroySandbox: () => undefined,
      })),
  });
  closing.push(
    () => security.close(),
    () => local.close(),
  );
  local.hub.createSwarm("alpha", "swarm-token-for-tests");
  for (const subtaskId of ["one", "two"])
    local.hub.enqueue({ swarmId: "alpha", nodeId: "n", subtaskId, kind: "work", payload: {} });
  const hub = { hubUrl: local.url, swarmId: "alpha" };
  const placement = { workerId: "w1", squadId: "red", role: "coder", sandboxRef: "sbx" };
  const { joinToken } = await requestSwarmJoinToken({ ...hub, operatorToken: OPERATOR, placement });
  const credential = await enrollSwarmWorker({ ...hub, joinToken });
  const client = createSwarmHubClient({
    serverUrl: local.url,
    swarmId: "alpha",
    token: "not-a-swarm-token",
    fetchImpl: credential.fetch,
  });
  return { local, security, credential, client, hub, joinToken };
}

it("runs its members with signed requests, and its join token is good once", async () => {
  const { local, credential, client, hub, joinToken } = await open();
  const { workerId } = credential;
  const runMember = async () => ({ output: "done", transcript: "what it did" });
  const result = await runSwarmWorker({ hub: client, workerId, slots: 2, runMember });
  expect(result.runs).toHaveLength(2);
  expect(local.hub.results("alpha").map(({ status }) => status)).toEqual(["done", "done"]);
  await credential.renew();
  await expect(enrollSwarmWorker({ ...hub, joinToken })).rejects.toThrow("401");
});

it("ends when an operator stops the swarm", async () => {
  const { security, credential, client, local } = await open();
  const scope = { level: "swarm", orgId: ORG, swarmId: "alpha" } as const;
  await security.kill.stop({ scope, by: { id: "asha", kind: "human" }, confirmed: true });
  const { workerId } = credential;
  const runMember = async () => ({ output: "done", transcript: "" });
  const result = await runSwarmWorker({ hub: client, workerId, slots: 1, watch: true, runMember });
  expect(result).toMatchObject({ stoppedReason: "unauthorized", runs: [] });
  expect(local.hub.results("alpha")).toEqual([]);
});
