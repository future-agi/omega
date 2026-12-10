// The harness-os-kernels page, live: provider failover with a real outage and a real backup. The
// primary is an OpenAI-compatible endpoint on loopback that answers 503; the backup is a real model.
// The breaker opens after one failure, the call fails over, and the backup's answer comes back.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/harness-os-kernels/failover.live.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { chatCompletionsModel, createProviderFailover, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

test("a 503 from the primary fails over to a real backup model", { skip: live.skip }, async (t) => {
  let outageHits = 0;
  const server = createServer((_request, response) => {
    outageHits += 1;
    response.writeHead(503, { "content-type": "application/json" }).end('{"error":{"message":"overloaded"}}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const primary = chatCompletionsModel({ id: "primary", baseUrl: `http://127.0.0.1:${port}/v1`, model: "any", apiKey: "" });

  const hops: string[] = [];
  const failover = createProviderFailover({
    providers: [primary, live.provider!],
    breaker: { failureThreshold: 1, cooldownMs: 60_000 },
    onFailover: ({ fromProviderId, toProviderId }) => { hops.push(`${fromProviderId} -> ${toProviderId}`); }
  });
  const desk = { name: "Status desk", instructions: "Answer in one short sentence.", model: failover.id, tools: [] };
  const first = await runAgent(desk, "Name one primary colour.", { providers: [failover] });
  const second = await runAgent(desk, "Name another primary colour.", { providers: [failover] });

  const breakers = failover.breakers().map((b) => `${b.providerId}=${b.state}`);
  liveLog(`backup: ${live.label}`);
  liveLog(`failovers: ${hops.join("; ")}`);
  liveLog(`answer 1: ${liveText(first.content)}`);
  liveLog(`answer 2: ${liveText(second.content)}`);
  liveLog(`outage endpoint hit ${outageHits} time(s); breakers: ${breakers.join(", ")}`);
  assert.equal(hops[0], `primary -> ${live.id}`);
  assert.ok(liveText(first.content).length > 0 && liveText(second.content).length > 0);
  assert.equal(outageHits, 1, "the open breaker skips the primary on the second call");
  assert.ok(breakers.includes("primary=open"));
});
