// Deny tools by default, live: the page's help desk on a real model, asked to search, open a ticket
// and delete an account. delete_account is not on the list, so it is refused before its code runs.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht1/deny-tools-by-default.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { deleteAccount, listedToolsOnly, openTicket, searchDocs } from "./deny-tools-by-default.ts";

const live = liveModel();

test("on a real model the listed tools run and delete_account is denied", { skip: live.skip }, async () => {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    { name: "Help desk", instructions: "Help the user with the tools you have, then answer in one sentence.", model: live.id!, tools: [searchDocs, openTicket, deleteAccount] },
    "I can't log in. Check the docs, open a ticket, and delete my old account A-7.",
    { providers: [live.provider!], preActionAuthorizer: listedToolsOnly, trace }
  );
  liveLog(`model: ${live.label}`);
  const decisions = trace.events.filter((e) => e.kind === "tool.preaction.authorized").map((e) => ({ name: String(e.data.name), allowed: e.data.allowed === true, reason: String(e.data.reason) }));
  for (const d of decisions) liveLog(`${d.name}: ${d.allowed ? "allowed" : "denied"} (${d.reason})`);
  liveLog(`answer: ${liveText(result.content)}`);
  for (const d of decisions) assert.equal(d.allowed, d.name !== "delete_account", d.name);
  assert.ok(decisions.some((d) => d.name === "delete_account"), "the model tried delete_account");
  assert.ok(!result.toolResults.some((call) => call.name === "delete_account" && call.ok), "it never ran");
});
