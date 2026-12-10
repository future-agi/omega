// The streaming page, live: onModelStreamEvent on a real model's token-by-token stream. The deltas
// arrive while the model writes, and joined together they are the run's final answer.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/streaming/streaming.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel({ streaming: true });

test("a real model streams its answer as deltas that add up to the final text", { skip: live.skip }, async () => {
  const deltas: string[] = [];
  const kinds = new Set<string>();
  const result = await runAgent(
    { name: "Writer", instructions: "Write plain text, no lists.", model: live.id! },
    "Write three sentences about the sea.",
    {
      providers: [live.provider!],
      run: {
        onModelStreamEvent: (event) => {
          kinds.add(event.kind);
          if (event.kind === "model.stream.delta" && typeof event.content === "string") deltas.push(event.content);
        }
      }
    }
  );

  liveLog(`model: ${live.label}`);
  liveLog(`events: ${[...kinds].sort().join(", ")}`);
  liveLog(`deltas: ${deltas.length > 1 ? "more than one" : String(deltas.length)}`);
  liveLog(`answer: ${result.content}`);
  assert.ok(deltas.length > 1, `expected the text in several deltas, got ${deltas.length}`);
  assert.equal(deltas.join("").trim(), liveText(result.content).trim());
  assert.ok(kinds.has("model.stream.started") && kinds.has("model.stream.completed"));
});
