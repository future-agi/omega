// The Jira and Linear tools against a local stand-in that answers in each vendor's wire format; the
// model's turns are replayed, so the test needs no key and no network. The replay passes loopback
// requests through to the stand-in.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.js";
import { fileFollowUp, main } from "./jira-linear.js";

type Seen = { method: string; path: string; headers: IncomingHttpHeaders; body: unknown };

const ISSUE = {
  id: "10007", key: "OPS-7",
  fields: {
    summary: "Disk full on build host", status: { name: "To Do" }, assignee: null,
    priority: { name: "High" }, issuetype: { name: "Bug" }, updated: "2026-11-02T09:00:00.000+0000",
  },
};

/** Answers Jira's search and Linear's issueCreate, and records every request it gets. */
async function standIn(t: TestContext) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += String(chunk); });
    request.on("end", () => {
      const body: unknown = raw === "" ? undefined : JSON.parse(raw);
      seen.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, body });
      const answer = request.url === "/graphql"
        ? { data: { issueCreate: { success: true, issue: { id: "uuid-31", identifier: "ENG-31", url: "https://example.com/acme/issue/ENG-31" } } } }
        : { issues: [ISSUE], isLast: true };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, base };
}

function credentials(t: TestContext) {
  const saved = { ...process.env };
  Object.assign(process.env, { JIRA_EMAIL: "dev@example.com", JIRA_API_TOKEN: "jira-docs-token", LINEAR_API_KEY: "linear-docs-key" });
  t.after(() => {
    for (const key of ["JIRA_EMAIL", "JIRA_API_TOKEN", "LINEAR_API_KEY"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

test("the agent answers from a JQL search; the token goes only in the Basic header", async (t) => {
  t.mock.method(console, "log", () => {});
  credentials(t);
  const { seen, base } = await standIn(t);
  const jql = { jql: "project = OPS AND type = Bug AND status != Done ORDER BY created DESC", maxResults: 1 };
  const { result, requests } = await withReplay({ exchanges: [
    replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "jira_search_issues", arguments: jql }] }),
    replyExchange(MODELS.openai, { text: "OPS-7: Disk full on build host (High, To Do).", id: "02" }),
  ] }, () => main(base));
  assert.equal(result.content, "OPS-7: Disk full on build host (High, To Do).");
  assert.deepEqual(requests[0]!.view.tools, [
    "jira_search_issues", "jira_get_issue", "jira_create_issue", "jira_add_comment", "jira_transition_issue",
  ]);
  assert.deepEqual(seen.map((request) => [request.method, request.path]), [["POST", "/rest/api/3/search/jql"]]);
  const basic = Buffer.from("dev@example.com:jira-docs-token").toString("base64");
  assert.equal(seen[0]!.headers.authorization, `Basic ${basic}`);
  const shown = requests[1]!.view.toolResults[0]!.output;
  assert.deepEqual(JSON.parse(shown), { issues: [{
    key: "OPS-7", summary: "Disk full on build host", status: "To Do", assignee: null, priority: "High",
    type: "Bug", updated: "2026-11-02T09:00:00.000+0000", url: `${base}/browse/OPS-7`,
  }] });
  assert.ok(!shown.includes("jira-docs-token") && !shown.includes(basic));
});

for (const approved of [false, true]) {
  test(`linear_create_issue runs only when the handler approves (approved: ${approved})`, async (t) => {
    credentials(t);
    const { seen, base } = await standIn(t);
    const asked: string[] = [];
    const create = { teamId: "team-eng", title: "Rotate the build host's logs" };
    const { result } = await withReplay({ exchanges: [
      replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "linear_create_issue", arguments: create }] }),
      replyExchange(MODELS.openai, { text: approved ? "Filed ENG-31." : "The issue was not filed.", id: "02" }),
    ] }, () => fileFollowUp((request) => {
      asked.push(`${request.toolName} (${request.risk})`);
      return { approved, reason: approved ? "lead approved" : "lead refused" };
    }, `${base}/graphql`));
    assert.deepEqual(asked, ["linear_create_issue (high)"]);
    assert.equal(result.toolResults[0]!.ok, approved);
    assert.equal(seen.length, approved ? 1 : 0);
    if (approved) {
      assert.equal(seen[0]!.headers.authorization, "linear-docs-key");
      assert.deepEqual((seen[0]!.body as { variables: unknown }).variables, { input: create });
      assert.deepEqual(result.toolResults[0]!.content, { id: "uuid-31", identifier: "ENG-31", url: "https://example.com/acme/issue/ENG-31" });
    }
  });
}
