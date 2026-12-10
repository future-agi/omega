// Use Vertex AI, live: the page's command against Vertex AI in your own Google Cloud project. It
// sets OMEGA_VERTEX_CREDS and GOOGLE_CLOUD_PROJECT as the page does and runs use-vertex-ai.ts, so
// the answer comes from Gemini 3.5 Flash calling the real tool. Google bills your project (under
// a cent; the example's cap refuses anything past 10 US cents).
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm2/use-vertex-ai.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand, vertexEnv } from "../../../_shared/live-command.ts";

const vertex = await vertexEnv();

test("the page's command: Gemini on Vertex AI calls convert_to_eur and answers from it", { skip: "skip" in vertex ? vertex.skip : undefined }, () => {
  if ("skip" in vertex) return;
  const run = runCommand("node", ["--import", "tsx", "examples/docs/how-to/models/hm2/use-vertex-ai.ts"], { env: vertex.env });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^answer: .*230/m, "250 USD at 0.92 is 230 EUR, from the tool");
  const cost = Number(/^cost: \$(\d+\.\d+)$/m.exec(run.stdout)?.[1]);
  assert.ok(cost > 0 && cost < 0.1, `priced and under the cap: ${cost}`);
});
