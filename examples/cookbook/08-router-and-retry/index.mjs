/**
 * Cookbook 08: router and retry. A support agent that keeps answering when its main endpoint fails.
 *
 * The primary route is an OpenAI-compatible HTTP endpoint wrapped in createRetryingModelProvider, so
 * a 429 (rate limited) is retried with backoff. The router puts a backup model behind it: when the
 * primary still fails, or fails in a way that must not be resent, the same request goes to the backup.
 * The run's trace records which route answered and why the others failed.
 *
 * Keyless by default: the primary is a local fake endpoint (127.0.0.1, random port) scripted to fail,
 * and the backup is a scripted model. With OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS) the backup is
 * Gemini on Vertex AI; the primary stays local, so the whole recipe makes at most one live call.
 *
 *     node examples/cookbook/08-router-and-retry/index.mjs
 */
import { InMemoryTraceSink, chatCompletionsModel, createRetryingModelProvider, modelErrorHttpStatus, modelRouter, runAgent } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted, startFakeOpenAIServer } from "@omega/core/testing";

// 1. The primary route: any OpenAI-compatible endpoint, retried on 429 only. Built-in HTTP providers
//    never mark a failure as safe to resend, so the retry wrapper resends nothing until you name the
//    failures that are. A 429 is refused before the server does any work, so resending it is safe.
export const isRateLimited = (error) => modelErrorHttpStatus(error) === 429;

export function createPrimary(baseUrl, { baseDelayMs = 200, onRetry } = {}) {
  const endpoint = chatCompletionsModel({ id: "primary", model: "primary-model", baseUrl, apiKey: "local-key" });
  return createRetryingModelProvider(endpoint, {
    maxRetries: 2,
    baseDelayMs,
    maxDelayMs: 2_000,
    isAdditionalReplaySafe: isRateLimited,
    ...(onRetry !== undefined ? { onRetry } : {})
  });
}

// 2. The backup route and the router. The default policy ("ordered") tries routes in the order
//    given and, with fallbackOnError (default true), moves to the next route when one throws.
export function createBackup() {
  return liveOrScripted({
    scripted: { id: "backup", turns: ["Backup here: reset it from Settings > Security > Reset password."] },
    maxCalls: 1
  });
}

export function createRouter({ primary, backup }) {
  return modelRouter({ id: "support-router", providers: [primary, backup] });
}

// 3. Ask once. The agent's model is the router's id. The router stamps each answer with its route,
//    and the runtime copies that onto the run's `model.responded` trace event.
export async function askSupport(router, question = "How do I reset my password?") {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    { name: "Support", instructions: "Answer the customer's question in one sentence.", model: router.id },
    question,
    { providers: [router], trace }
  );
  const route = trace.events.find((event) => event.kind === "model.responded")?.data.modelRouter;
  return { answer: result.content, route };
}

// 4. Two outages, played by a local fake endpoint: each entry answers one HTTP request, in order.
export const SCENARIOS = {
  "rate limited, then recovers": [
    { status: 429, error: "rate limit exceeded" },
    { status: 429, error: "rate limit exceeded" },
    { content: "Primary here: reset it from Settings > Security > Reset password." }
  ],
  "primary is down": [{ status: 503, error: "service unavailable" }]
};

export async function runScenario(name, { turns = SCENARIOS[name], baseDelayMs } = {}) {
  const endpoint = await startFakeOpenAIServer({ turns });
  const retries = [];
  try {
    const primary = createPrimary(endpoint.baseUrl, {
      ...(baseDelayMs !== undefined ? { baseDelayMs } : {}),
      onRetry: ({ attempt, delayMs }) => retries.push({ attempt, delayMs })
    });
    const backup = createBackup();
    const { answer, route } = await askSupport(createRouter({ primary, backup }));
    return { name, answer, route, retries, primaryRequests: endpoint.requests.length, backup };
  } finally {
    await endpoint.close();
  }
}

if (isMain(import.meta.url)) {
  for (const name of Object.keys(SCENARIOS)) {
    const { answer, route, retries, primaryRequests } = await runScenario(name);
    console.log(`[${name}] ${answer}`);
    const waits = retries.map((retry) => `${retry.delayMs} ms`).join(", ");
    console.log(`  primary HTTP requests: ${primaryRequests}, retries: ${retries.length}${waits ? ` (waited ${waits})` : ""}`);
    console.log(`  answered by: ${route.providerId} (route ${route.attempt} of ${route.rankedProviderIds.length})`);
    for (const failure of route.fallbackFailures ?? []) console.log(`  failed over from: ${failure}`);
  }
}
