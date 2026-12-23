// Run in a fresh process: it hardens the built-in prototypes, as every `omega` command does, and that cannot be undone.
import { createServer } from "node:http";
import { hardenIntrinsics } from "../src/harden-intrinsics.ts";
import { createModelHttpFetch } from "../src/model-http-fetch.ts";
import { createRetryingModelProvider } from "../src/model-retry.ts";
import { ChatCompletionsCompatibleProvider, withRefusedRetry } from "../src/models.ts";

hardenIntrinsics();

// An address where nothing listens any more.
const server = createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
await new Promise((resolve) => server.close(resolve));

const results = {};
for (const [name, fetchImpl] of [
  ["own", createModelHttpFetch()],
  ["default", undefined],
  ["native", globalThis.fetch],
]) {
  let tries = 0;
  let waits = 0;
  // The policy of `omega eval`, `omega workflow` and `omega run`.
  const provider = createRetryingModelProvider(
    new ChatCompletionsCompatibleProvider({
      id: "local",
      model: "m",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      fetch: fetchImpl,
      token: async () => {
        tries++;
        return "none";
      },
    }),
    withRefusedRetry({
      resendStreamCutBeforeOutput: true,
      resendGatewayErrorStatus: true,
      connectionBackoff: {},
      sleep: async () => {
        waits++;
      },
    }),
  );
  const codes = [];
  for (let call = 0; call < 3; call++) {
    codes.push(
      await provider.generate({ messages: [], tools: [] }).then(
        () => "answered",
        (error) => error.cause?.code,
      ),
    );
  }
  results[name] = { codes, tries, waits };
}
console.log(JSON.stringify(results));
