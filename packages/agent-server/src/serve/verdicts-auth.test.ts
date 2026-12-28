// Real front, persisted thread ownership and forwarding; no replacement authorization.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGroundTruthReceipt, createPromotionDecision } from "@omega/core";
import { recordStudioVerdict, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { startsRun } from "./front-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "e".repeat(43),
  at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

const AUTHENTICATE = `authenticate: ({ headers }) => headers['x-fixture-user'] === undefined ? null : ({ kind: 'user', id: headers['x-fixture-user'] })`;
/** The same ownership, said three ways: a filter, a check of the run's context, and a rule on the path of a run's own read. */
const POLICIES = {
  filter: `{ '*': request => ({ allow: true, filter: { owner: request.principal.id } }) }`,
  context: `{ '*': ({ resourceContext: context, principal }) => context.state === 'linked' && context.metadata.owner === principal.id
    ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' } }`,
  path: `{ '*': ({ pathname, principal }) => pathname.startsWith('/studio/v1/runs/') && !pathname.includes('/' + principal.id + '-')
    ? { allow: false, status: 403, reason: 'Not your run' } : { allow: true } }`,
} as const;

async function fixture(policy: keyof typeof POLICIES | "none") {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "verdicts-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(
    path.join(dir, "omega.studio.json"),
    JSON.stringify({
      entries: [
        { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      ],
      ...(policy === "none" ? {} : { auth: { path: "./auth.mjs:auth" } }),
    }),
  );
  if (policy !== "none")
    await writeFile(
      path.join(dir, "auth.mjs"),
      `export const auth = { ${AUTHENTICATE}, auth: ${POLICIES[policy]} };\n`,
    );
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  const workflow = {
    id: "greet",
    name: "Greet",
    entryNodeIds: ["in"],
    outputNodeId: "out",
    nodes: [
      { id: "in", kind: "input" },
      { id: "out", kind: "output" },
    ],
    edges: [{ id: "e", source: "in", target: "out" }],
  };
  for (const owner of ["alice", "bob"]) {
    seed.threads.create({
      id: `thread-${owner}`,
      entryId: "greet",
      name: owner,
      metadata: { owner, "omega:stamped": ["owner"] },
      createdAt: at,
      updatedAt: at,
    });
    for (const run of [`${owner}-v0`, `${owner}-v1`]) {
      await seed.runStore.index.start(
        {
          id: run,
          workflowId: "greet",
          status: "running",
          executionId: `x-${run}`,
          traceId: "",
          createdAt: at,
          startedAt: at,
          workflow,
          input: {},
          steps: [],
          checkpoints: [],
        } as unknown as Parameters<typeof seed.runStore.index.start>[0],
        undefined,
      );
      seed.threads.link({
        runId: run,
        threadId: `thread-${owner}`,
        entryId: "greet",
        createdAt: at,
      });
    }
  }
  const record = (id: string, candidateRunId: string, baselineRunId: string) =>
    recordStudioVerdict(seed, {
      candidateRunId,
      baselineRunId,
      metric: "accuracy",
      decision: createPromotionDecision({
        id,
        decision: "promote",
        subject: { kind: "release", id: "v1" },
        reason: "Clears the bar.",
        groundTruthReceipts: [
          createGroundTruthReceipt({
            subject: { kind: "release", id: "v1" },
            verifier: { id: "exam", kind: "execution", trustTier: "strong", independent: true },
            checks: [{ id: "accuracy", status: "passed", assertions: ["accuracy >= 0.85"] }],
          }),
        ],
        candidateVerdict: {
          candidateId: "v1",
          score: 0.9137,
          bar: 0.85,
          baseline: { id: "v0", score: 0.8246 },
          won: true,
        },
      }),
    });
  record("promo-own", "alice-v1", "alice-v0");
  record("promo-foreign-baseline", "alice-v1", "bob-v0");
  record("promo-foreign-candidate", "bob-v1", "alice-v0");
  seed.close();
  const server = await startAgentServer({
    projectPath: dir,
    port: 0,
    token: TOKEN,
    storePath,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
  });
  cleanups.push(() => server.close());
  return (id: string, headers: Record<string, string> = { "x-fixture-user": "alice" }) =>
    fetch(`${server.url}/studio/v1/verdicts/${id}`, { headers });
}

it("classifies the read as runs:read and starts no run", () => {
  expect(serveActionOf("getVerdict")).toEqual({ resource: "runs", action: "read" });
  expect(startsRun("GET", "/studio/v1/verdicts/promo-own")).toBe(false);
});

it.each(["filter", "context", "path"] as const)(
  "answers only a caller who may read both runs, and everyone else as for an unknown verdict (%s policy)",
  async (policy) => {
    const read = await fixture(policy);
    const forward = vi.spyOn(proxy, "forwardRequest");
    const own = await read("promo-own");
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({
      verdictId: "promo-own",
      candidateRunId: "alice-v1",
      baselineRunId: "alice-v0",
      metric: "accuracy",
      candidateScore: 0.9137,
      baselineScore: 0.8246,
      bar: 0.85,
      decision: "promoted",
      reason: "Clears the bar.",
    });
    expect(forward).toHaveBeenCalledOnce();
    forward.mockClear();
    const unknown = await read("promo-none");
    const body = await unknown.text();
    expect(unknown.status).toBe(404);
    for (const id of ["promo-foreign-baseline", "promo-foreign-candidate", "%E0%A4%A"]) {
      const hidden = await read(id);
      expect(hidden.status, id).toBe(404);
      expect(await hidden.text(), id).toBe(body);
    }
    for (const secret of ["bob", "0.8246", "0.9137", "promo-"]) expect(body).not.toContain(secret);
    expect(forward).not.toHaveBeenCalled();
  },
  60_000,
);

it("answers 401 without a signed-in caller", async () => {
  const read = await fixture("filter");
  const response = await read("promo-own", {});
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain("0.8246");
}, 60_000);

it("asks only for the server's token where the project has no authorization", async () => {
  const read = await fixture("none");
  expect((await read("promo-own", {})).status).toBe(401);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  expect((await read("promo-foreign-baseline", bearer)).status).toBe(200);
  expect((await read("promo-none", bearer)).status).toBe(404);
}, 60_000);
