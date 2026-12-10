// The Okta agent: the model finds the user by email, asks to add the user to the Engineering group,
// approveTool approves it, and the change reaches Okta with the token in its header. A change to any
// other group is refused before any request leaves. Okta's answers are served by a stand-in fetch in
// Okta's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as printRows } from "./okta-output.ts";
import { ENV, FIXTURE_TOKEN, GROUP_ID, USER_ID, turns, withOkta } from "./okta-output.ts";
import { main } from "./okta.ts";

test("the agent finds the user, and the approved group change reaches Okta", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(GROUP_ID) }, () => withOkta(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added Jane Doe to the Engineering group.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/v1/users", `PUT /api/v1/groups/${GROUP_ID}/users/${USER_ID}`]);
  assert.equal(calls[0]!.url.searchParams.get("search"), 'profile.email eq "jane@example.com"');
  assert.equal(calls[0]!.headers.Authorization, `SSWS ${FIXTURE_TOKEN}`);
  assert.equal(calls[1]!.headers.Authorization, `SSWS ${FIXTURE_TOKEN}`);

  const rows = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(rows, {
    items: [{
      id: USER_ID, status: "ACTIVE", created: "2026-01-12T09:30:00.000Z", lastLogin: "2026-11-20T08:15:00.000Z",
      profile: { login: "jane@example.com", email: "jane@example.com", firstName: "Jane", lastName: "Doe" }
    }],
    truncated: false
  });
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: okta_add_user_to_group (critical) yes",
    "okta_search_users: ok",
    "okta_add_user_to_group: ok",
    "answer: Added Jane Doe to the Engineering group."
  ]);
});

test("a change to another group is refused and never reaches Okta", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("00g1emaKYZTWRYYRRTSL") }, () => withOkta(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: okta_add_user_to_group (critical) no",
    "okta_search_users: ok",
    "okta_add_user_to_group: refused"
  ]);
});

test("the model is offered all nine Okta tools, the delete-class tools included behind approval", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(GROUP_ID) }, () => withOkta(() => main(ENV)));
  assert.deepEqual(requests[0]!.view.tools.filter((name) => name.startsWith("okta_")).sort(), [
    "okta_add_user_to_group", "okta_create_user", "okta_deactivate_user", "okta_get_user", "okta_list_app_users", "okta_list_group_members",
    "okta_list_groups", "okta_remove_user_from_group", "okta_search_users"
  ]);
});

test("the output script prints the example's lines and the rows the search returned", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await printRows();
  const lines = log.mock.calls.map((call) => call.arguments[0]);
  assert.deepEqual(lines.slice(0, 4), [
    "approval: okta_add_user_to_group (critical) yes",
    "okta_search_users: ok",
    "okta_add_user_to_group: ok",
    "answer: Added Jane Doe to the Engineering group."
  ]);
  assert.equal(lines[4], "rows:");
  assert.equal(JSON.parse(String(lines[5])).items[0].id, USER_ID);
});

test("without OKTA_ORG and OKTA_API_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set OKTA_ORG/);
  await assert.rejects(main({ OKTA_ORG: "acme" }), /Set OKTA_ORG/);
});
