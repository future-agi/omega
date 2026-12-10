// Fall back between models, live: a router whose first route fails for real (nothing listens at
// its address) and whose second route is a real model. The page's report() shows which route
// answered and why the first one was passed over.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm1/fall-back-between-models/fallback.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, chatCompletionsModel, modelRouter, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../../_shared/live-model.ts";
import { report } from "./fallback.ts";

const live = liveModel();

test("the first route fails, and the real model behind it answers", { skip: live.skip }, async (t) => {
  const down = chatCompletionsModel({ id: "primary-down", baseUrl: "http://127.0.0.1:9/v1", model: "any" });
  const router = modelRouter({ id: "support-model", providers: [down, live.provider!] });
  const trace = new InMemoryTraceSink();
  const result = await runAgent({ name: "Support", instructions: "Answer in one sentence.", model: router.id }, "How do I reset my password?", { providers: [router], trace });
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => lines.push(line));
  report(trace);
  log.mock.restore();
  liveLog(`answer: ${liveText(result.content)}`);
  for (const line of lines) liveLog(line);
  assert.ok(liveText(result.content).length > 0);
  assert.equal(lines[0], `answered by: ${live.id} (route 2 of 2)`);
  assert.match(lines[1] ?? "", /^fell back from: primary-down/);
});
