// The "Check that it works" command of the Use an open model on Vertex AI how-to. It runs
// use-open-models-on-vertex-ai.ts with a throwaway service-account key, a stand-in token endpoint and recorded
// GLM 5 turns in Vertex AI's OpenAI-compatible wire format, then prints what reached "Google". From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { installReplayFetch, markTestFetch, type RecordedRequest, type ReplayFixture, type SseEvent } from "@omega/core/testing";
import { main as task } from "./use-open-models-on-vertex-ai.ts";
import { MINTED_TOKEN, TOKEN_URL, standInTokenEndpoint, throwawayKeyFile, vertexChatUrl } from "./vertex-stand-in.ts";

export const ANSWER = "250 USD is 230 EUR at today's rate of 0.92.";
export const REASONING = "The user wants 250 USD in euros, so I call convert_to_eur.";
export const SPEC = "vertex-maas:zai-org/glm-5-maas@us-central1";

const chunk = (delta: Record<string, unknown>, finish: string | null = null): SseEvent => ({
  data: { id: "chatcmpl-01", object: "chat.completion.chunk", model: "zai-org/glm-5-maas", choices: [{ index: 0, delta, finish_reason: finish }] }
});
const usage = (prompt: number, completion: number): SseEvent => ({
  data: { id: "chatcmpl-01", object: "chat.completion.chunk", model: "zai-org/glm-5-maas", choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } }
});
const DONE: SseEvent = { data: "[DONE]" };

/** GLM's two streamed turns on us-central1: reasoning and a convert_to_eur call, then the answer from its result. */
export function fixture(project = "my-project"): ReplayFixture {
  const url = vertexChatUrl(project, "us-central1");
  return {
    exchanges: [
      {
        request: { url, expect: { model: "zai-org/glm-5-maas", stream: true, tools: ["convert_to_eur"] } },
        response: {
          sse: [
            chunk({ role: "assistant", reasoning_content: REASONING }),
            chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "convert_to_eur", arguments: "{\"amount\":250}" } }] }, "tool_calls"),
            usage(300, 40),
            DONE
          ]
        }
      },
      {
        request: { url, expect: { toolResultIncludes: ['"eur":230'] } },
        response: { sse: [chunk({ role: "assistant", content: ANSWER }, "stop"), usage(350, 20), DONE] }
      }
    ]
  };
}

export interface MaasCheck {
  readonly result: Awaited<ReturnType<typeof task>>;
  readonly requests: readonly RecordedRequest[];
  readonly exchanges: ReturnType<typeof standInTokenEndpoint>["exchanges"];
  readonly authorizations: readonly string[];
}

/** Run the task against the stand-ins and return what happened, without printing the wire. */
export async function runChecked(): Promise<MaasCheck> {
  const key = throwawayKeyFile();
  const project = process.env.GOOGLE_CLOUD_PROJECT;
  process.env.GOOGLE_CLOUD_PROJECT = "my-project";
  const replay = installReplayFetch(fixture());
  const google = standInTokenEndpoint();
  // The token stand-in wraps the replay; mark it as a test's, so the Vertex AI route sends its model calls to it.
  markTestFetch(globalThis.fetch);
  try {
    const result = await task(SPEC);
    replay.assertDone();
    return { result, requests: replay.requests, exchanges: google.exchanges, authorizations: google.authorizations };
  } finally {
    google.restore();
    replay.restore();
    key.cleanup();
    if (project === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
    else process.env.GOOGLE_CLOUD_PROJECT = project;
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
    const assistant = (request.body.messages as { role: string; reasoning_content?: string }[]).find((message) => message.role === "assistant");
    console.log(`model request ${index + 1}: POST ${request.url}`);
    console.log(
      `  model ${String(request.body.model)}, max_tokens ${String(request.body.max_tokens)}, bearer: ${bearer}, ` +
        `reasoning sent back: ${assistant?.reasoning_content === REASONING ? "yes" : "no"}`
    );
  });
  return check;
}

if (process.argv[1] === import.meta.filename) await main();
