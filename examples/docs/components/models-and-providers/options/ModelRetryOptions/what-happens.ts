// What createRetryingModelProvider does under each policy. Each case runs a real OpenAI provider,
// wrapped for retry, against recorded replies: the HTTP statuses listed, in order. `sleep` records
// each wait instead of waiting, so the schedule prints at once.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import {
  createProviderFromModel,
  createRetryingModelProvider,
  isTransientModelError,
  modelErrorHttpStatus,
  resolveModelTransportRetryPolicy,
  runAgent,
  type ModelRetryOptions
} from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "../../recorded-failures.ts";

const rateLimited = (error: unknown) => modelErrorHttpStatus(error) === 429;
const always = () => true;

export const CASES: readonly (readonly [string, ModelRetryOptions, readonly number[]])[] = [
  ["{ isAdditionalReplaySafe: 429 }", { isAdditionalReplaySafe: rateLimited }, [429, 429, 200]],
  ["{}", {}, [429]],
  ["{ isAdditionalReplaySafe: always }", { isAdditionalReplaySafe: always }, [401]],
  [
    "{ maxRetries: 5, isAdditionalReplaySafe: always }",
    { maxRetries: 5, isAdditionalReplaySafe: always },
    [503, 503, 503, 503, 503, 503]
  ],
  [
    "{ maxRetries: 4, baseDelayMs: 200, maxDelayMs: 1000, isAdditionalReplaySafe: always }",
    { maxRetries: 4, baseDelayMs: 200, maxDelayMs: 1000, isAdditionalReplaySafe: always },
    [500, 500, 500, 500, 200]
  ]
];

async function runCase(options: ModelRetryOptions, statuses: readonly number[]): Promise<string[]> {
  const waits: number[] = [];
  const exchanges = statuses.map((status) =>
    status === 200 ? replyExchange(MODELS.openai, { text: "Lisbon." }) : failure(status));
  let ending: string;
  try {
    await withReplay({ exchanges }, () => {
      const provider = createRetryingModelProvider(createProviderFromModel(MODELS.openai), {
        ...options,
        sleep: async (ms) => { waits.push(ms); }
      });
      const helper = { name: "Helper", instructions: "Answer in one word.", model: provider.id };
      return runAgent(helper, "Capital of Portugal?", { providers: [provider] });
    });
    ending = "answered";
  } catch (error) {
    const attempts = waits.length + 1;
    const why = attempts > resolveModelTransportRetryPolicy(options).maxRetries
      ? "retries used up"
      : !isTransientModelError(error) ? "not transient" : "not replay-safe";
    ending = `thrown: ${why}`;
  }
  return statuses.map((status, index) => {
    const next = index < waits.length ? `retry in ${waits[index]} ms` : ending;
    return `  attempt ${index + 1}  ${status}  ${next}`;
  });
}

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  for (const [label, options, statuses] of CASES) {
    lines.push(label);
    lines.push(...(await runCase(options, statuses)));
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
