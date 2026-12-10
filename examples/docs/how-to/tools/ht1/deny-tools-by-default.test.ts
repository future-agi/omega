// How-to "Deny tools by default": listed tools run, an unlisted one is refused before its body runs
// (annotations or not), the model reads the refusal, and each variation's rule has its effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composePreActionAuthorizers,
  runAgent,
  type OmegaPreActionAuthorizationInput,
  type RuntimeContext
} from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as check } from "./deny-tools-by-default-check.ts";
import {
  atMostOneTicket,
  deleteAccount,
  firewallForRun,
  listedToolsOnly,
  searchDocs,
  ticketsForSignedInUsers
} from "./deny-tools-by-default.ts";

function call(toolName: string, context: Partial<RuntimeContext> = {}): OmegaPreActionAuthorizationInput {
  return { toolName, toolCallId: `call_${toolName}`, arguments: {}, context: context as RuntimeContext };
}

test("check that it works: the unlisted tool is refused, never runs, and the model is told why", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran = t.mock.method(deleteAccount, "execute");
  const { result, requests } = await check();
  const reason = "default-deny: 'delete_account' is not trusted and no allow lease granted it";

  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "search_docs: allowed (trusted tool)",
    "open_ticket: allowed (trusted tool)",
    `delete_account: denied (${reason})`,
    "answer: See Reset your password. Ticket T-1 is open; deleting A-7 needs a person.",
    "",
    "the model is sent:",
    'call_1 {"query":"can\'t log in","hits":["Reset your password"]}',
    'call_2 {"ticket":"T-1","summary":"User cannot log in."}',
    `call_3 {"error":"pre-action authorization denied","reason":"${reason}"}`
  ]);
  assert.equal(ran.mock.callCount(), 0, "delete_account's body never ran");
  const refused = result.toolResults[2]!;
  assert.equal(refused.ok, false);
  assert.equal(refused.metadata?.preActionDenied, true);
  assert.deepEqual(requests[0]!.view.tools, ["search_docs", "open_ticket", "delete_account"], "the model is still offered it");
});

test("if something goes wrong: an authorizer that throws rejects the run, and the tool does not run", async (t) => {
  const ran = t.mock.method(searchDocs, "execute");
  const oneCall: ReplayFixture = {
    exchanges: [
      replyExchange(MODELS.openai, {
        id: "01",
        toolCalls: [{ id: "call_1", name: "search_docs", arguments: { query: "reset" } }]
      })
    ]
  };
  const broken = { authorize: () => { throw new Error("rules service unreachable"); } };
  await assert.rejects(
    withReplay(oneCall, () =>
      runAgent(
        { name: "Help desk", instructions: "Help.", model: "openai:gpt-4o-mini", tools: [searchDocs] },
        "How do I reset my password?",
        { preActionAuthorizer: broken }
      )
    ),
    /rules service unreachable/
  );
  assert.equal(ran.mock.callCount(), 0);
});

test("step 2: a listed tool is allowed with a lease id; any other name is denied", async () => {
  assert.deepEqual(await listedToolsOnly.authorize(call("search_docs")), {
    allowed: true,
    reason: "trusted tool",
    leaseId: "lease:search_docs:call_search_docs"
  });
  const denied = await listedToolsOnly.authorize(call("send_email"));
  assert.equal(denied.allowed, false);
});

test("variation: allow opens an unlisted tool on a condition", async () => {
  assert.equal((await ticketsForSignedInUsers.authorize(call("open_ticket"))).allowed, false);
  const signedIn = await ticketsForSignedInUsers.authorize(call("open_ticket", { userId: "ana" }));
  assert.deepEqual(signedIn, { allowed: true, reason: "granted by allow lease", leaseId: "lease:open_ticket:call_open_ticket" });
  assert.equal((await ticketsForSignedInUsers.authorize(call("delete_account", { userId: "ana" }))).allowed, false);
});

test("variation: composed rules must all allow, the first refusal stops the rest, and each run counts afresh", async () => {
  const firewall = firewallForRun();
  assert.equal((await firewall.authorize(call("open_ticket"))).allowed, true);
  assert.deepEqual(await firewall.authorize(call("open_ticket")), { allowed: false, reason: "One ticket per run." });
  assert.equal((await firewallForRun().authorize(call("open_ticket"))).allowed, true, "a new run starts at zero");

  const counter = atMostOneTicket();
  const guarded = composePreActionAuthorizers(listedToolsOnly, counter);
  assert.equal((await guarded.authorize(call("delete_account"))).allowed, false);
  assert.equal((await counter.authorize(call("open_ticket"))).allowed, true, "the counter was not asked about delete_account");
});
