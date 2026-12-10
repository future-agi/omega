// Isolate tenants, live: the page's helpdesk on a real model, asked the same question as an Acme
// user and as a Globex user from one store. Each answer may use only its own organization's policy.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/memory/hme1/isolate-tenants.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { QUESTION, helpdesk, seedHelpdesk } from "./isolate-tenants.ts";

const live = liveModel();

test("each organization's answer uses only its own policy", { skip: live.skip }, async () => {
  const store = new InMemoryMemoryStore();
  await seedHelpdesk(store);
  const desk = { ...helpdesk, spec: { ...helpdesk.spec, model: live.id! } };
  const ask = async (caller: { userId: string; orgId: string }) => liveText((await runAgent(desk, QUESTION, { providers: [live.provider!], memory: store, run: caller })).content);
  const acme = await ask({ userId: "alice", orgId: "acme" });
  const globex = await ask({ userId: "dan", orgId: "globex" });
  liveLog(`model: ${live.label}`);
  liveLog(`alice@acme: ${acme}`);
  liveLog(`dan@globex: ${globex}`);
  assert.match(acme, /30 days/);
  assert.doesNotMatch(acme, /14 days|store credit/i);
  assert.match(globex, /14 days|store credit/i);
  assert.doesNotMatch(globex, /30 days/);
});
