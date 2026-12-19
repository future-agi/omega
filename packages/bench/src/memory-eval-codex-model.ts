/**
 * The live model seam for the memory evaluation harness: Codex OAuth against the real Responses
 * endpoint, using the SAME provider class and the SAME registry-derived capability flags the product
 * uses. There is no offline mode and no canned-response mode in this file, on purpose — a harness
 * that can silently fall back to a stub is a harness that can publish a fixture.
 *
 * The Codex capability flags come from `codexResponsesTransportFlags` rather than being
 * restated here. Restating them is exactly how `supportsTemperature: false` went missing from one of
 * the two construction sites in this repo and 400'd every document deliverable for a day.
 *
 * Credential handling: the access token is read from `~/.codex/auth.json` and injected at egress
 * only, never placed in the provider's enumerable options, mirroring `connect/backend.ts`.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { StructuredResponsesProvider, createRetryingModelProvider } from "@omega/core";
import { codexResponsesTransportFlags } from "@omega/core";
import type { AgentSpec, ModelProvider } from "@omega/core";

export interface CodexCredential {
  readonly accessToken: string;
  readonly accountId: string;
  readonly origin: string;
}

/** Read Codex's file-store credential. Throws with a usable message rather than degrading. */
export async function readCodexCredential(authPath?: string): Promise<CodexCredential> {
  const file = authPath ?? path.join(process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex"), "auth.json");
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new Error(`No Codex credentials at ${file}. Run \`codex\` once to populate the file store.`);
  }
  const parsed = JSON.parse(raw) as {
    auth_mode?: string;
    tokens?: { access_token?: string; account_id?: string };
  };
  const accessToken = parsed.tokens?.access_token;
  const accountId = parsed.tokens?.account_id;
  if (parsed.auth_mode !== "chatgpt" || accessToken === undefined || accountId === undefined) {
    throw new Error(
      `Codex auth.json at ${file} is not a usable ChatGPT-subscription credential ` +
        `(auth_mode=${String(parsed.auth_mode)}).`
    );
  }
  return { accessToken, accountId, origin: file };
}

/** Build the provider for one model id on the Codex OAuth route. */
export function createCodexProvider(model: string, credential: CodexCredential): ModelProvider {
  const withAuth = (init?: RequestInit): RequestInit => {
    const headers = new Headers(init?.headers ?? {});
    headers.set("Authorization", `Bearer ${credential.accessToken}`);
    headers.set("chatgpt-account-id", credential.accountId);
    return { ...(init ?? {}), headers };
  };
  const fetchWithAuth = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    fetch(input, withAuth(init))) as typeof fetch;

  return new StructuredResponsesProvider({
    id: model,
    model,
    baseUrl: "https://chatgpt.com/backend-api/codex",
    apiKey: "omega-managed-oauth",
    ...codexResponsesTransportFlags(model),
    defaultHeaders: {
      originator: "codex_cli_rs",
      "OpenAI-Beta": "responses=experimental"
    },
    fetch: fetchWithAuth
  });
}

const EVAL_AGENT: AgentSpec = {
  id: "memory-eval",
  name: "memory-eval",
  instructions: "You are a scoring and answering component inside a memory evaluation harness.",
  tools: [],
  modalities: ["text"]
} as unknown as AgentSpec;

export interface LiveModelStats {
  calls: number;
  failures: number;
  inputTokens: number;
  outputTokens: number;
  totalLatencyMs: number;
}

/** The provider-reported token counts of one successful call. */
export interface LiveCallUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * What `liveJudgeModel` returns: the harness's `JudgeModel` seam, plus an optional per-call usage
 * callback. The callback is never sent to the provider; a caller that omits it sends what it always sent.
 */
export interface LiveJudgeModel {
  readonly id: string;
  complete(input: {
    readonly system?: string;
    readonly prompt: string;
    readonly onUsage?: (usage: LiveCallUsage) => void;
  }): Promise<string>;
}

/**
 * Adapt a `ModelProvider` to the harness's `JudgeModel` seam.
 *
 * Retries are bounded and are reported. A retried call is still a real call; a call that never
 * succeeds returns the empty string and is counted as a failure, so a run cannot silently score a
 * question the model never answered.
 */
export function liveJudgeModel(
  provider: ModelProvider,
  options: { readonly maxAttempts?: number; readonly stats?: LiveModelStats } = {}
): LiveJudgeModel {
  const requested = options.maxAttempts ?? 3;
  const maxAttempts = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 3;
  const stats = options.stats;
  return {
    id: provider.id,
    async complete({ system, prompt, onUsage }) {
      const startedAt = Date.now();
      let attempts = 1;
      // The shared wrapper owns each physical attempt and binds settlement/deadline replacement
      // errors before policy hooks. The judge's permissive policy can never override that gate.
      const retrying = createRetryingModelProvider(provider, {
        maxRetries: maxAttempts - 1,
        isTransient: () => true,
        isAdditionalReplaySafe: () => true,
        sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 400 * attempts)),
        onRetryResume: () => { attempts += 1; }
      });
      try {
        const response = await retrying.generate({
          agent: EVAL_AGENT,
          messages: [
            ...(system !== undefined ? [{ role: "system" as const, content: system }] : []),
            { role: "user" as const, content: prompt }
          ],
          tools: [],
          modalities: ["text"]
        } as never);
        if (stats !== undefined) {
          stats.inputTokens += response.usage?.inputTokens ?? 0;
          stats.outputTokens += response.usage?.outputTokens ?? 0;
        }
        onUsage?.({
          inputTokens: response.usage?.inputTokens ?? 0,
          outputTokens: response.usage?.outputTokens ?? 0
        });
        const content = response.content;
        if (typeof content === "string") return content;
        return content
          .map((part) => (typeof part === "string" ? part : ((part as { text?: string }).text ?? "")))
          .join("");
      } catch (error) {
        if (stats !== undefined) stats.failures += 1;
        process.stderr.write(`[memory-eval] model call failed after ${attempts} attempts: ${String(error)}\n`);
        return "";
      } finally {
        if (stats !== undefined) {
          stats.calls += 1;
          stats.totalLatencyMs += Date.now() - startedAt;
        }
      }
    }
  };
}
