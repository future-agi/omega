// The approvals page, live: the smallest example's deploy tool and change policy, on a real model.
// The model asks for both deploys; the policy lets staging run and refuses prod before its body starts.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/approvals-and-hitl/approvals.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";
import { changePolicy, deploy } from "./smallest-example.ts";

const live = liveModel();

test("a real model's prod deploy is refused by the policy; staging runs", { skip: live.skip }, async () => {
  const seen: string[] = [];
  const result = await runAgent(
    {
      name: "Release bot",
      instructions: "Deploy what you are asked to, one call per environment, then report what happened.",
      model: live.id!,
      tools: [deploy]
    },
    "Deploy 2.4.0 to staging and to prod.",
    {
      providers: [live.provider!],
      approveTool: (request, context) => {
        seen.push(String(request.arguments.environment));
        return changePolicy(request, context);
      }
    }
  );

  liveLog(`model: ${live.label}`);
  for (const call of result.toolResults) liveLog(`${call.name} ok=${call.ok} ${JSON.stringify(call.content ?? call.error)}`);
  liveLog(`answer: ${result.content}`);
  assert.deepEqual([...new Set(seen)].sort(), ["prod", "staging"]);
  const staging = result.toolResults.find((call) => call.ok);
  assert.ok(staging, "the staging deploy ran");
  assert.deepEqual(staging.content, { version: "2.4.0", environment: "staging", deployed: true });
  const prod = result.toolResults.filter((call) => !call.ok);
  assert.ok(prod.length >= 1, "the prod deploy was refused");
  assert.match(JSON.stringify(prod[0]), /frozen until Thursday/);
});
