// Continue a conversation, live: the page's reply() on a real model, with a new app for each turn
// as after a restart. The second turn can only name the order from the saved history.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/agents/ha/continue-a-conversation.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agent, createOmega } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { reply } from "./continue-a-conversation.ts";

const live = liveModel();

test("after a restart, a real model answers from the saved history", { skip: live.skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-conversations-"));
  const app = () => createOmega({ providers: [live.provider!], agents: [agent({ name: "Order desk", instructions: "Answer in one sentence.", model: live.id! })] });
  const first = await reply(app(), dir, "c-42", "My order number is A-1042.");
  const second = await reply(app(), dir, "c-42", "Which order did I mention?");
  liveLog(`model: ${live.label}`);
  liveLog(`first answer: ${liveText(first.content)}`);
  liveLog(`second answer: ${liveText(second.content)}`);
  assert.match(liveText(second.content), /A-1042/);
});
