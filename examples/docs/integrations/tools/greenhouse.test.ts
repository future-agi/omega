// The Greenhouse agent: the model reads the application and the job's stages, asks to add a note and to move the
// application, approveTool approves both, and each reaches Greenhouse with the token in its header. Greenhouse's
// answers are served by a stand-in fetch in Greenhouse's own response format; the model's turns are replayed in
// OpenAI's wire format.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./greenhouse.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "greenhouse-fixture-token";
const ENV = { GREENHOUSE_ACCESS_TOKEN: FIXTURE_TOKEN };
const JOB = 4012345007;
const APPLICATION = 5100;
const CANDIDATE = 3100;

interface GreenhouseCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, { status?: number; json?: unknown }> = {
  "GET /v3/applications": { json: [{
    id: APPLICATION, candidate_id: CANDIDATE, job_id: JOB, status: "in_process", stage_id: 7001, job_interview_stage_id: 9001,
    stage_name: "Phone screen", prospect: false, answers: [{ question: "private" }]
  }] },
  "GET /v3/job_interview_stages": { json: [
    { id: 9001, job_id: JOB, name: "Phone screen", sort_order: 1, active: true },
    { id: 9002, job_id: JOB, name: "Onsite", sort_order: 2, active: true }
  ] },
  "POST /v3/notes": { status: 201, json: { id: 8100, candidate_id: CANDIDATE, application_id: APPLICATION, visibility: "admin_only_visible", created_at: "2026-11-20T00:00:00Z" } },
  [`POST /v3/applications/${APPLICATION}/move`]: { status: 204 }
};

/** Answer requests to harvest.greenhouse.io from REPLIES for the length of `run`; pass the rest on. */
async function withGreenhouse<T>(run: () => Promise<T>): Promise<{ result: T; calls: GreenhouseCall[] }> {
  const calls: GreenhouseCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "harvest.greenhouse.io") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = REPLIES[`${method} ${url.pathname}`];
    if (reply === undefined) return new Response(JSON.stringify({ message: "Not found", errors: [] }), { status: 404 });
    return reply.json === undefined
      ? new Response(null, { status: reply.status ?? 200 })
      : new Response(JSON.stringify(reply.json), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(write: "move" | "delete") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "greenhouse_list_applications", arguments: { jobId: JOB, status: "in_process" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "greenhouse_list_job_stages", arguments: { jobId: JOB } }] }),
    replyExchange(MODELS.openai, { id: "03", toolCalls: [{ id: "c3", name: "greenhouse_add_note", arguments: { candidateId: CANDIDATE, applicationId: APPLICATION, body: "The phone screen went well." } }] }),
    replyExchange(MODELS.openai, {
      id: "04",
      toolCalls: [write === "move"
        ? { id: "c4", name: "greenhouse_move_application", arguments: { applicationId: APPLICATION, fromStageId: 9001, toStageId: 9002 } }
        : { id: "c4", name: "greenhouse_delete_note", arguments: { noteId: 8100 } }]
    }),
    replyExchange(MODELS.openai, { id: "05", text: write === "move" ? "Noted and moved to Onsite." : "Deleting a note needs a person to approve it." })
  ];
}

test("the agent reads the application and stages, and the approved note and move reach Greenhouse", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("move") }, () => withGreenhouse(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Noted and moved to Onsite.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    "GET /v3/applications", "GET /v3/job_interview_stages", "POST /v3/notes", `POST /v3/applications/${APPLICATION}/move`
  ]);
  for (const call of calls) assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  for (const call of calls) assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in a URL");
  assert.equal(calls[0]!.url.searchParams.get("job_ids"), String(JOB));
  assert.equal(calls[0]!.url.searchParams.get("status"), "in_process");
  assert.deepEqual(calls[2]!.body, { candidate_id: CANDIDATE, body: "The phone screen went well.", note_type: "NOTE", visibility: "admin_only", application_id: APPLICATION });
  assert.deepEqual(calls[3]!.body, { from_stage_id: 9001, to_stage_id: 9002 });

  const applications = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(applications.applications[0].job_interview_stage_id, 9001);
  assert.equal(applications.applications[0].answers, undefined, "application answers are not shown to the model");
  const moved = JSON.parse(requests[4]!.view.toolResults[3]!.output);
  assert.deepEqual(moved, { moved: true, applicationId: APPLICATION, toStageId: 9002 });
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: greenhouse_add_note (high) yes",
    "approval: greenhouse_move_application (critical) yes",
    "greenhouse_list_applications: ok",
    "greenhouse_list_job_stages: ok",
    "greenhouse_add_note: ok",
    "greenhouse_move_application: ok",
    "answer: Noted and moved to Onsite."
  ]);
});

test("a note delete is refused and never reaches Greenhouse", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("delete") }, () => withGreenhouse(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET", "GET", "POST"]);
  assert.equal(run.result.toolResults[3]!.ok, false);
});

test("the model is offered the read and write tools and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("move") }, () => withGreenhouse(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("greenhouse_"));
  assert.equal(offered.length, 7);
  assert.ok(!offered.includes("greenhouse_delete_note"));
});

test("without GREENHOUSE_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set GREENHOUSE_ACCESS_TOKEN/);
});

test("the example imports the Greenhouse tools from the @omega/core root, not from a built module path", async () => {
  const source = await readFile(new URL("./greenhouse.ts", import.meta.url), "utf8");
  assert.ok(source.includes('import { createGreenhouseTools, runAgent } from "@omega/core";'));
  assert.ok(!source.includes("packages/core/dist"));
});
