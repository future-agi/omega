import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-analytics-auth-token-00000000000000000";
const RUNS = "/studio/v1/runs";
const ANALYTICS = `${RUNS}/analytics?bucket=day&by=status`;
const MODEL = "serve-fixture-greeter";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

/** The shared table: runs:search and runs:read are separate grants, and analytics needs both. */
const SHARED_AUTH = `const KEYS5 = { k1: 'a', k2: 'a', k3: 'a', k4: 'a', k5: 'a' };
  const KEYS4 = { r1: 'a', r2: 'a', r3: 'a', r4: 'a' };
  const SEARCH = { denied: { allow: false, status: 403, reason: 'no run search' }, admin: { allow: true }, unread: { allow: true },
    team: { allow: true, filter: { team: 'red' } }, peeker: { allow: true }, clash: { allow: true, filter: { tenant: 'alice' } },
    wide: { allow: true, filter: KEYS5 }, broken: { allow: true } };
  // Analytics needs a runs:read filter: admin's covers every run (all are team red), alice's repeats her runs:search one.
  const READ = { unread: { allow: false, status: 403, reason: 'no run read' }, team: { allow: true, filter: { team: 'red', tenant: 'alice' } },
    admin: { allow: true, filter: { team: 'red' } }, alice: { allow: true, filter: { tenant: 'alice' } },
    peeker: { allow: true, filter: { tenant: 'alice' } }, clash: { allow: true, filter: { tenant: 'bob' } },
    wide: { allow: true, filter: KEYS4 }, broken: { allow: true, filter: { tenant: { id: 'alice' } } } };
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: {
      'threads:create': ({ principal }) => ({ allow: true, metadata: { tenant: principal.id, team: 'red' } }),
      'runs:search': ({ principal }) => SEARCH[principal.id] ?? { allow: true, filter: { tenant: principal.id } },
      'runs:read': ({ principal }) => READ[principal.id] ?? { allow: true },
      '*': () => ({ allow: true })
    }
  };`;

/**
 * A table whose threads carry their creator as owner, with an unfiltered runs:search and a runs:read that refuses (404) a run
 * whose owner it can see is another principal. `unsupported` is the runs:read decision for a request with no run in view
 * (analytics); `extra` adds table entries.
 */
function ownerAuth(unsupported: string, extra = ""): string {
  return `export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: {
      'threads:create': ({ principal }) => ({ allow: true, metadata: { owner: principal.id } }),
      'runs:search': () => ({ allow: true }),
      'runs:read': ({ principal, resourceContext: ctx }) => ctx?.kind === 'run' && ctx.state === 'linked'
        ? (ctx.metadata.owner !== principal.id ? { allow: false, status: 404, reason: 'not yours' } : { allow: true })
        : (${unsupported}),
      ${extra}
      '*': () => ({ allow: true })
    }
  };`;
}

const NEEDS_FILTER = "Run analytics needs a runs:read filter or a getRunAnalytics handler.";

/** A served copy of the fixture; `authSource` is its auth.mjs, or null for a project with no auth table (bearer token only). */
async function serve(authSource: string | null = SHARED_AUTH) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-analytics-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(authSource === null ? {} : { auth: { path: "./auth.mjs:auth" } })
  }));
  if (authSource !== null) await writeFile(path.join(dir, "auth.mjs"), authSource);
  // A table the loader refuses (an auth key it does not know) is an assertion failure, not a thrown start.
  const started = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN,
    storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } })
    .then(server => ({ server }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
  expect("error" in started ? started.error : "started", "the server starts with this auth table").toBe("started");
  if (!("server" in started)) throw new Error("unreachable");
  const { server } = started;
  cleanups.push(() => server.close());
  return (route: string, user: string, body?: unknown) => fetch(server.url + route, {
    method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user,
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

describe("GET /studio/v1/runs/analytics authorization", { timeout: 90_000 }, () => {
  it("denies analytics to a principal denied runs:search", async () => {
    const call = await serve();
    expect((await call(RUNS, "denied")).status).toBe(403);
    expect((await call(ANALYTICS, "denied")).status).toBe(403);
  });

  it("aggregates only visible runs and their feedback for a filtered principal", async () => {
    const call = await serve();
    await seed(call);
    const list = await call(RUNS, "alice");
    expect(list.status).toBe(200);
    expect((await list.json()).total).toBe(1);
    const filtered = await call(ANALYTICS, "alice");
    expect(filtered.status).toBe(200);
    const scoped = await filtered.json();
    expect(scoped).toMatchObject({ read: 1, total: { runs: 1, statuses: { succeeded: 1 },
      feedback: [{ key: "alice-score", count: 1, mean: 1 }] } });
    // A hidden feedback key must not leak through a bucket or group either.
    expect(JSON.stringify(scoped)).not.toContain("bob-score");
    const unrestricted = await call(ANALYTICS, "admin");
    expect(unrestricted.status).toBe(200);
    const whole = await unrestricted.json();
    expect(whole).toMatchObject({ read: 2, total: { runs: 2, statuses: { succeeded: 2 } } });
    expect(whole.total.feedback).toContainEqual({ key: "bob-score", count: 1, mean: 1 });
  });

  it("denies analytics to a principal runs:search allows and runs:read denies", async () => {
    const call = await serve();
    await seed(call);
    expect((await call(RUNS, "unread")).status).toBe(200);
    const refused = await call(`${RUNS}/analytics?bucket=day&by=model`, "unread");
    expect(refused.status).toBe(403);
    const body = await refused.text();
    for (const leak of ["alice-score", "bob-score", MODEL, "\"runs\""]) expect(body).not.toContain(leak);
  });

  it("counts only runs inside both the runs:search and the runs:read filter", async () => {
    const call = await serve();
    await seed(call);
    // runs:search alone ({team: red}) covers both runs; runs:read narrows to alice's.
    expect((await (await call(RUNS, "team")).json()).total).toBe(2);
    const answer = await call(ANALYTICS, "team");
    expect(answer.status).toBe(200);
    const scoped = await answer.json();
    expect(scoped).toMatchObject({ read: 1, total: { runs: 1, feedback: [{ key: "alice-score", count: 1, mean: 1 }] } });
    expect(JSON.stringify(scoped)).not.toContain("bob-score");
  });

  it("keeps a run runs:read excludes out of a 1 ms window that isolates it", async () => {
    const call = await serve();
    const { alice, bob } = await seed(call);
    const until = new Date(Date.parse(bob.createdAt) + 1).toISOString();
    const answer = await call(`${RUNS}/analytics?bucket=5m&by=model&since=${encodeURIComponent(bob.createdAt)}&until=${encodeURIComponent(until)}`, "peeker");
    expect(answer.status).toBe(200);
    const window = await answer.json();
    // Only alice's run could share bob's millisecond; bob's model, tokens, cost and feedback stay out.
    const expected = alice.createdAt === bob.createdAt ? 1 : 0;
    expect(window.total.runs).toBe(expected);
    expect(window.read).toBe(expected);
    expect(JSON.stringify(window)).not.toContain("bob-score");
    if (expected === 0) expect(JSON.stringify(window)).not.toContain(MODEL);
  });

  it("refuses when the two filters disagree on a key, or merge past the bounds, or the read filter is malformed", async () => {
    const call = await serve();
    await seed(call);
    for (const user of ["clash", "wide", "broken"]) {
      const refused = await call(ANALYTICS, user);
      expect(refused.status, user).toBe(403);
      expect(await refused.json(), user).toEqual({ error: { code: expect.any(String), message: "Resource authorization unavailable." } });
    }
  });

  it("a deny-on-owner-mismatch runs:read handler with no filter and no getRunAnalytics handler gets 403", async () => {
    const call = await serve(ownerAuth("{ allow: true }"));
    const { alice } = await seed(call);
    // What bob is refused run by run: alice's totals and feedback.
    expect((await call(`${RUNS}/${alice.id}/totals`, "bob")).status).toBe(404);
    expect((await call(`${RUNS}/${alice.id}/feedback`, "bob")).status).toBe(404);
    const until = new Date(Date.parse(alice.createdAt) + 1).toISOString();
    const window = `${RUNS}/analytics?bucket=5m&by=model&since=${encodeURIComponent(alice.createdAt)}&until=${encodeURIComponent(until)}`;
    for (const route of [ANALYTICS, window]) {
      const refused = await call(route, "bob");
      expect(refused.status, route).toBe(403);
      const body = await refused.text();
      expect(JSON.parse(body), route).toEqual({ error: { code: expect.any(String), message: NEEDS_FILTER } });
      for (const leak of ["alice-score", "bob-score", MODEL]) expect(body, route).not.toContain(leak);
    }
  });

  it("the same deny-on-owner-mismatch handler admits analytics only with a filter, which scopes it to the caller's runs", async () => {
    // Same shape; bob's allow for a request with no run in view carries a filter on the stamped owner, alice's carries none.
    const call = await serve(ownerAuth("principal.id === 'bob' ? { allow: true, filter: { owner: principal.id } } : { allow: true }"));
    await seed(call);
    const filtered = await call(ANALYTICS, "bob");
    expect(filtered.status).toBe(200);
    const scoped = await filtered.json();
    expect(scoped).toMatchObject({ read: 1, total: { runs: 1, feedback: [{ key: "bob-score", count: 1, mean: 1 }] } });
    expect(JSON.stringify(scoped)).not.toContain("alice-score");
    const unfiltered = await call(ANALYTICS, "alice");
    expect(unfiltered.status).toBe(403);
    expect(await unfiltered.json()).toEqual({ error: { code: expect.any(String), message: NEEDS_FILTER } });
  });

  it("an explicit getRunAnalytics-keyed allow gives 200 where runs:read alone refuses", async () => {
    // runs:read accepts only a found/linked run in view, so it refuses analytics (no run in view): the key opts in instead.
    const refuse = "{ allow: false, status: 404, reason: 'no run in view' }";
    const call = await serve(ownerAuth(refuse, "getRunAnalytics: () => ({ allow: true }),"));
    const { alice } = await seed(call);
    const answer = await call(ANALYTICS, "bob");
    expect(answer.status).toBe(200);
    const whole = await answer.json();
    expect(whole).toMatchObject({ read: 2, total: { runs: 2, statuses: { succeeded: 2 } } });
    expect(whole.total.feedback).toContainEqual({ key: "alice-score", count: 1, mean: 1 });
    expect(whole.total.feedback).toContainEqual({ key: "bob-score", count: 1, mean: 1 });
    // The key decides analytics only: alice's run itself stays refused to bob.
    expect((await call(`${RUNS}/${alice.id}/totals`, "bob")).status).toBe(404);
  });

  it("a runs:read allow whose filter is a getter is read once: the refusal and the scope see the same filter", async () => {
    // The filter is there for the first two reads only; a second read for the scope would find none and answer unscoped.
    const call = await serve(ownerAuth("(() => { let reads = 0; return { allow: true, get filter() { return ++reads <= 2 ? { owner: principal.id } : undefined; } }; })()"));
    const { alice } = await seed(call);
    const until = new Date(Date.parse(alice.createdAt) + 1).toISOString();
    const window = `${RUNS}/analytics?bucket=5m&by=model&since=${encodeURIComponent(alice.createdAt)}&until=${encodeURIComponent(until)}`;
    for (const route of [ANALYTICS, window]) {
      const answer = await call(route, "bob");
      const body = await answer.text();
      expect(answer.status === 403 || (answer.status === 200 && JSON.parse(body).total.runs <= 1), route).toBe(true);
      expect(body, route).not.toContain("alice-score");
    }
  });

  it("a getRunAnalytics allow with a filter is intersected, and a getRunAnalytics refusal refuses with its own status", async () => {
    const refuse = "{ allow: false, status: 404, reason: 'no run in view' }";
    const call = await serve(ownerAuth(refuse, `getRunAnalytics: ({ principal, resource, action, operationId, resourceContext }) =>
        resource !== 'runs' || action !== 'read' || operationId !== 'getRunAnalytics' || resourceContext?.kind !== 'unsupported'
          ? { allow: false, status: 403, reason: 'unexpected request' }
          : principal.id === 'carol' ? { allow: false, status: 404, reason: 'carol may not' } : { allow: true, filter: { owner: principal.id } },`));
    await seed(call);
    const answer = await call(ANALYTICS, "alice");
    expect(answer.status).toBe(200);
    const scoped = await answer.json();
    expect(scoped).toMatchObject({ read: 1, total: { runs: 1, feedback: [{ key: "alice-score", count: 1, mean: 1 }] } });
    expect(JSON.stringify(scoped)).not.toContain("bob-score");
    const refused = await call(ANALYTICS, "carol");
    expect(refused.status).toBe(404);
    const body = await refused.text();
    for (const leak of ["alice-score", "bob-score", MODEL]) expect(body).not.toContain(leak);
  });

  it("the no-handlers default is unchanged: a project without an auth table answers analytics over every run", async () => {
    const call = await serve(null);
    await seed(call);
    const answer = await call(ANALYTICS, "anyone");
    expect(answer.status).toBe(200);
    const whole = await answer.json();
    expect(whole).toMatchObject({ read: 2, total: { runs: 2, statuses: { succeeded: 2 } } });
    expect(whole.total.feedback).toContainEqual({ key: "alice-score", count: 1, mean: 1 });
    expect(whole.total.feedback).toContainEqual({ key: "bob-score", count: 1, mean: 1 });
  });

  it("an auth table with no handler (authentication alone) is the no-handlers default: analytics answers over every run", async () => {
    const call = await serve("export const auth = { authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }), auth: {} };");
    await seed(call);
    const answer = await call(ANALYTICS, "anyone");
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ read: 2, total: { runs: 2, statuses: { succeeded: 2 } } });
  });
});

/** One thread, run and feedback score each for alice and bob; their runs as the unrestricted list shows them. */
async function seed(call: Awaited<ReturnType<typeof serve>>): Promise<Record<"alice" | "bob", { id: string; createdAt: string }>> {
  const ids: Record<string, string> = {};
  for (const user of ["alice", "bob"]) {
    const thread = await call("/studio/v1/threads", user, {});
    expect(thread.status).toBe(201);
    const run = await call(`/studio/v1/threads/${(await thread.json()).id}/runs`, user, { entry: "greet", input: "Ada" });
    expect(run.status).toBe(200);
    ids[user] = (await run.json()).id;
    const feedback = await call(`${RUNS}/${ids[user]}/feedback`, user, { key: `${user}-score`, score: 1 });
    expect(feedback.status).toBe(201);
  }
  const listed = await call(RUNS, "admin");
  expect(listed.status).toBe(200);
  const runs: Array<{ id: string; createdAt: string }> = (await listed.json()).runs;
  const of = (user: string) => {
    const run = runs.find(item => item.id === ids[user]);
    expect(run?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    return { id: run!.id, createdAt: run!.createdAt };
  };
  return { alice: of("alice"), bob: of("bob") };
}
