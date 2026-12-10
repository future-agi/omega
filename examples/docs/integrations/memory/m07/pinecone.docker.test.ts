// The Pinecone page's minimal example against Pinecone Local, Pinecone's own emulator image, in
// Docker: the store's real fetch client talks HTTP to a real process. It must print exactly the lines
// the page shows. It runs only when OMEGA_TEST_PINECONE_LOCAL_HOST names an emulator index, and it
// empties the two namespaces it wrote afterwards; the first test always runs and checks that the
// page shows an output block at all. The real serverless service is tested by the key-gated
// `memory-pinecone.live.test.ts` in `@omega/memory`.
//
//   docker run -d --name omega-pinecone-local -m 1g -p 5081:5081 -e PORT=5081 -e INDEX_TYPE=serverless \
//     -e DIMENSION=32 -e METRIC=cosine ghcr.io/pinecone-io/pinecone-index:latest
//   OMEGA_TEST_PINECONE_LOCAL_HOST=http://127.0.0.1:5081 node --import tsx \
//     --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/memory/m07/pinecone.docker.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPineconeFetchClient } from "@omega/memory";
import { pageOutputAfter, printedBy } from "../live-output.ts";
import { main } from "./pinecone.ts";
import { withEnv } from "./wire.ts";

const PAGE = "docs/public-docs/integrations/memory/pinecone.md";
const EXAMPLE = "examples/docs/integrations/memory/m07/pinecone.ts";
const HOST = process.env.OMEGA_TEST_PINECONE_LOCAL_HOST;
const API_KEY = "pclocal"; // Pinecone Local accepts any key.

async function emulatorUp(): Promise<boolean> {
  if (HOST === undefined) return false;
  try {
    const response = await fetch(`${HOST}/describe_index_stats`, {
      method: "POST",
      headers: { "content-type": "application/json", "api-key": API_KEY },
      body: "{}",
      signal: AbortSignal.timeout(5000)
    });
    return response.ok && typeof ((await response.json()) as { dimension?: unknown }).dimension === "number";
  } catch {
    return false;
  }
}

const live = await emulatorUp();

test("the page shows what the example prints", () => {
  assert.equal(pageOutputAfter(PAGE, EXAMPLE).length, 1);
});

test("the example prints the page's output against Pinecone Local", { skip: !live && "set OMEGA_TEST_PINECONE_LOCAL_HOST to a running Pinecone Local index" }, async () => {
  const client = createPineconeFetchClient({ host: HOST!, apiKey: API_KEY });
  const empty = async () => {
    for (const namespace of ["omega_memory_records", "omega_memory_vectors"]) {
      await client.request("POST", "/vectors/delete", { namespace, deleteAll: true }).catch(() => undefined);
    }
  };
  await empty();
  try {
    const env = { PINECONE_INDEX_HOST: HOST!, PINECONE_API_KEY: API_KEY };
    const { printed } = await printedBy(() => withEnv(env, () => main()));
    assert.deepEqual(printed, pageOutputAfter(PAGE, EXAMPLE));
    console.log(`pinecone-local: ${printed.join(" | ")}`);
  } finally {
    await empty();
  }
});
