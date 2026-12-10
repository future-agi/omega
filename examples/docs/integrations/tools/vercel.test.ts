// The Vercel agent: the model lists the docs project's ERROR deployments, reads the failed build's events,
// lists the project's environment variable names, finds the last READY preview deployment and asks to
// redeploy it; approveTool approves the preview redeploy, and Vercel is asked for the deployment's name and
// project id before the POST. A production redeploy is refused before any request leaves. Vercel's answers
// are served by a stand-in fetch in Vercel's own response format; the model's turns are replayed in
// OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./vercel.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "vercel-fixture-not-a-token";
const ENV = { VERCEL_TOKEN: FIXTURE_TOKEN };
const PROJECT = "prj_docs1";
const FAILED = "dpl_failed1";
const GOOD = "dpl_good1";

interface VercelCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string;
}

const REPLIES: Record<string, unknown> = {
  "GET /v7/deployments?state=ERROR": {
    deployments: [{ uid: FAILED, name: "docs", projectId: PROJECT, url: "docs-failed.vercel.app", state: "ERROR", target: null, created: 1700000200000, meta: { githubCommitMessage: "private" } }],
    pagination: { next: null }
  },
  "GET /v7/deployments?state=READY": {
    deployments: [{ uid: GOOD, name: "docs", projectId: PROJECT, url: "docs-good.vercel.app", state: "READY", target: null, created: 1700000100000 }],
    pagination: { next: null }
  },
  [`GET /v3/deployments/${FAILED}/events`]: [
    { type: "stdout", created: 1, payload: { text: "Running build", date: 1 } },
    { type: "stderr", created: 2, payload: { text: "Error: Cannot find module 'left-pad'", date: 2 } }
  ],
  [`GET /v10/projects/${PROJECT}/env`]: {
    envs: [{ id: "env_1", key: "DATABASE_URL", value: "postgres://fixture-secret", type: "encrypted", target: ["production", "preview"], updatedAt: 1 }]
  },
  [`GET /v13/deployments/${GOOD}`]: { id: GOOD, name: "docs", projectId: PROJECT, url: "docs-good.vercel.app", readyState: "READY", target: null },
  "POST /v13/deployments": { id: "dpl_new1", url: "docs-new.vercel.app", readyState: "QUEUED", target: null, inspectorUrl: "https://vercel.com/acme/docs/new1" }
};

/** Answer requests to api.vercel.com from REPLIES for the length of `run`; pass the rest on. */
async function withVercel<T>(run: () => Promise<T>): Promise<{ result: T; calls: VercelCall[] }> {
  const calls: VercelCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.vercel.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers, body: String(init?.body ?? "") });
    const state = url.pathname === "/v7/deployments" ? `?state=${url.searchParams.get("state")}` : "";
    const reply = REPLIES[`${method} ${url.pathname}${state}`];
    return reply === undefined
      ? new Response(JSON.stringify({ error: { code: "not_found", message: "no such thing" } }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(target: "preview" | "production") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "vercel_list_deployments", arguments: { projectId: PROJECT, states: ["ERROR"] } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "vercel_get_deployment_events", arguments: { deploymentId: FAILED } }] }),
    replyExchange(MODELS.openai, { id: "03", toolCalls: [{ id: "c3", name: "vercel_list_env_names", arguments: { projectId: PROJECT } }] }),
    replyExchange(MODELS.openai, { id: "04", toolCalls: [{ id: "c4", name: "vercel_list_deployments", arguments: { projectId: PROJECT, target: "preview", states: ["READY"], limit: 1 } }] }),
    replyExchange(MODELS.openai, { id: "05", toolCalls: [{ id: "c5", name: "vercel_redeploy_deployment", arguments: { deploymentId: GOOD, target } }] }),
    replyExchange(MODELS.openai, { id: "06", text: target === "preview" ? "Redeployed the last good preview as dpl_new1." : "A production redeploy needs a person." })
  ];
}

test("the agent finds the failure and the approved preview redeploy reaches Vercel", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("preview") }, () => withVercel(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Redeployed the last good preview as dpl_new1.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    "GET /v7/deployments",
    `GET /v3/deployments/${FAILED}/events`,
    `GET /v10/projects/${PROJECT}/env`,
    "GET /v7/deployments",
    `GET /v13/deployments/${GOOD}`,
    "POST /v13/deployments"
  ]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[2]!.url.searchParams.get("decrypt"), "false");
  assert.deepEqual(JSON.parse(calls[5]!.body), { name: "docs", project: PROJECT, deploymentId: GOOD });
  assert.equal(calls[5]!.headers["Content-Type"], "application/json");
  assert.ok(calls.every((c) => !c.url.href.includes(FIXTURE_TOKEN)), "the token is only in the header");

  const events = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(events.events[1].text, "Error: Cannot find module 'left-pad'");
  const names = JSON.parse(requests[3]!.view.toolResults[2]!.output);
  assert.equal(names.envs[0].key, "DATABASE_URL");
  assert.equal(names.envs[0].value, undefined, "an environment variable value is not shown to the model");
  const seen = JSON.stringify(requests.map((r) => r.view));
  assert.ok(!seen.includes("fixture-secret"), "the variable value never reaches the model");
  assert.ok(!seen.includes("private"), "deployment meta never reaches the model");
  assert.ok(!seen.includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: vercel_redeploy_deployment (critical) yes",
    "vercel_list_deployments: ok",
    "vercel_get_deployment_events: ok",
    "vercel_list_env_names: ok",
    "vercel_list_deployments: ok",
    "vercel_redeploy_deployment: ok",
    "answer: Redeployed the last good preview as dpl_new1."
  ]);
});

test("a production redeploy is refused and never posts to Vercel", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("production") }, () => withVercel(() => main(ENV)));

  assert.ok(!run.calls.some((c) => c.method === "POST"));
  assert.equal(run.result.toolResults[4]!.ok, false);
  assert.equal(log.mock.calls[0]!.arguments[0], "approval: vercel_redeploy_deployment (critical) no");
});

test("the model is offered the read and write tools but no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("preview") }, () => withVercel(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("vercel_"));
  assert.equal(names.length, 8);
  assert.ok(!names.includes("vercel_delete_deployment"));
});

test("without VERCEL_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set VERCEL_TOKEN/);
});
