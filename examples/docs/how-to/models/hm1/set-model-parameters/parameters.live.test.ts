// Set model parameters, live: the page's main() with a real provider, so a real vendor takes the
// agent's temperature (0.2) and answers. What is sent is checked keyless beside the example.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm1/set-model-parameters/parameters.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { liveLog, liveModel, liveText } from "../../../../_shared/live-model.ts";
import { main } from "./parameters.ts";

const live = liveModel();

test("a real vendor accepts the agent's temperature and suggests one name", { skip: live.skip }, async (t) => {
  t.mock.method(console, "log", () => {});
  const result = await main(live.provider!);
  liveLog(`model: ${live.label}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.ok(liveText(result.content).trim().split(/\s+/).length <= 8, "one name, and nothing else");
});
