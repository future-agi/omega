// The "Check that it works" command of the Use Vertex AI how-to. It runs use-vertex-ai.ts with a
// throwaway service-account key, a stand-in token endpoint and recorded Gemini replies in the
// Chat Completions wire format, then prints what reached "Google". From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../_shared/models.ts";
import { installReplayFetch, type RecordedRequest, type ReplayFixture, vendorReply } from "@omega/core/testing";
import { main as task } from "./use-vertex-ai.ts";
import { MINTED_TOKEN, TOKEN_URL, standInTokenEndpoint, throwawayKeyFile, vertexChatUrl } from "./vertex-stand-in.ts";

export const ANSWER = "250 USD is 230 EUR at today's rate of 0.92.";

/** Gemini's two turns: call convert_to_eur, then answer from its result. */
export function fixture(project = "my-project"): ReplayFixture {
  const url = vertexChatUrl(project);
  return {
    exchanges: [
      {
        request: { url, expect: { model: "google/gemini-3.5-flash", tools: ["convert_to_eur"] } },
        response: vendorReply(MODELS.google, {
          id: "01",
          toolCalls: [{ id: "call_1", name: "convert_to_eur", arguments: { amount: 250 } }],
          usage: { input: 100, output: 20 }
        })
      },
      {
        request: { url, expect: { toolResultIncludes: ['"eur":230'] } },
        response: vendorReply(MODELS.google, { id: "02", text: ANSWER, usage: { input: 100, output: 20 } })
      }
    ]
  };
}

export interface VertexCheck {
  readonly result: Awaited<ReturnType<typeof task>>;
  readonly requests: readonly RecordedRequest[];
  readonly exchanges: ReturnType<typeof standInTokenEndpoint>["exchanges"];
  readonly authorizations: readonly string[];
}

/** Run the task against the stand-ins and return what happened, without printing the wire. */
export async function runChecked(): Promise<VertexCheck> {
  const key = throwawayKeyFile();
  const replay = installReplayFetch(fixture());
  const google = standInTokenEndpoint();
  try {
    const result = await task("my-project");
    replay.assertDone();
    return { result, requests: replay.requests, exchanges: google.exchanges, authorizations: google.authorizations };
  } finally {
    google.restore();
    replay.restore();
    key.cleanup();
  }
}

export async function main() {
  const check = await runChecked();
  for (const exchange of check.exchanges) {
    const grant = exchange.grantType?.split(":").at(-1) ?? "none";
    console.log(`token request: POST ${TOKEN_URL} (${grant} grant, signed JWT: ${exchange.signedJwt})`);
  }
  check.requests.forEach((request, index) => {
    const bearer = check.authorizations[index] === `Bearer ${MINTED_TOKEN}` ? "the minted token" : "unexpected";
    console.log(`model request ${index + 1}: POST ${request.url}`);
    console.log(
      `  model ${String(request.body.model)}, reasoning_effort ${String(request.body.reasoning_effort)}, ` +
        `max_tokens ${String(request.body.max_tokens)}, bearer: ${bearer}`
    );
  });
  return check;
}

if (process.argv[1] === import.meta.filename) await main();
