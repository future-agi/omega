// The output block under "Vertex AI": runs vertex.ts with a throwaway service-account key, a
// stand-in for Google's token endpoint and a recorded Vertex reply (no key, no network). Prints what
// the example prints, then how the call was authenticated.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { vendorReply, withReplay } from "@omega/core/testing";
import { throwawayKeyFile, VERTEX_URL, withTokenEndpoint } from "./vertex-key.ts";
import { main as example } from "./vertex.ts";

export async function main(): Promise<void> {
  const key = throwawayKeyFile();
  const before = process.env.OMEGA_VERTEX_CREDS;
  process.env.OMEGA_VERTEX_CREDS = key.file;
  const tokens: string[] = [];
  try {
    const { requests } = await withReplay(
      {
        exchanges: [{
          request: { url: VERTEX_URL, expect: { model: "google/gemini-3.5-flash" } },
          response: vendorReply(MODELS.google, { text: "Lisbon is the capital of Portugal." })
        }]
      },
      async () => {
        const restore = withTokenEndpoint(tokens);
        try { return await example(); } finally { restore(); }
      }
    );
    console.log(`token exchange: ${tokens.join(", ")}; model call: ${new URL(requests[0]!.url).host}, model ${requests[0]!.view.model}`);
  } finally {
    if (before === undefined) delete process.env.OMEGA_VERTEX_CREDS;
    else process.env.OMEGA_VERTEX_CREDS = before;
    key.cleanup();
  }
}

if (process.argv[1] === import.meta.filename) await main();
