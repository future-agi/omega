import { carryProviderRequestMask, keepInternalCallsOnGenerate, type Message, type ModelProvider, type ModelRequest, type RuntimeMiddleware } from "@omega/core";
import type { AgentTaskInput } from "./contract.js";

type DeadlineWrapup = (() => Message | undefined) & {
  middleware(agentId: string): RuntimeMiddleware;
  wrapProvider(provider: ModelProvider, agentId: string): ModelProvider;
  onModelResponse(): void;
};

/**
 * One advisory user message per single-agent attempt, including its completion repair.
 * onToolResult queues it after sibling results; beforeModel restores it after context review/assembly,
 * before core captures the request. The provider boundary is an idempotent fallback for direct calls.
 * onModelResponse confirms delivery only after a request carried it.
 * No timer, cancellation or tool-policy changes; an in-flight model/tool call is never interrupted.
 * The clock starts before task setup and is injectable for deterministic callers/tests.
 */
export function createDeadlineWrapup(
  task: Pick<AgentTaskInput, "wallClockBudgetMs" | "wrapUpAtFraction">,
  now: () => number = Date.now
): DeadlineWrapup | undefined {
  const fraction = task.wrapUpAtFraction === undefined ? 0.85 : task.wrapUpAtFraction;
  if (!Number.isFinite(fraction) || fraction < 0.5 || fraction > 0.99) {
    throw new RangeError("wrapUpAtFraction must be finite and between 0.5 and 0.99 inclusive.");
  }
  const budget = task.wallClockBudgetMs;
  if (budget === undefined) return undefined;
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new RangeError("wallClockBudgetMs must be a positive finite number.");
  }
  const startedAt = now();
  let notice: Message | undefined;
  let delivered = false;
  let sentNotice = false;
  const onToolResult = (): Message | undefined => {
    if (notice !== undefined) return undefined;
    const elapsed = now() - startedAt;
    if (elapsed < budget * fraction) return undefined;
    const seconds = Math.ceil(Math.max(0, budget - elapsed) / 1_000);
    notice = {
      role: "user",
      content: `Time budget notice: about ${seconds} second${seconds === 1 ? "" : "s"} remain. Please verify your work and finish with your final answer.`
    };
    return notice;
  };
  const prepare = (request: ModelRequest, agentId: string): ModelRequest => {
    const queued = notice;
    if (request.agent.id !== agentId || delivered || queued === undefined) return request;
    sentNotice = true;
    if (request.messages.some((message) => message.role === queued.role && message.content === queued.content)) return request;
    return carryProviderRequestMask(request, { ...request, messages: [...request.messages, queued] });
  };
  return Object.assign(onToolResult, {
    middleware(agentId: string): RuntimeMiddleware {
      return {
        name: "deadline-wrapup",
        beforeModel(request) {
          const prepared = prepare(request, agentId);
          return prepared === request ? undefined : prepared;
        }
      };
    },
    onModelResponse(): void {
      // Core calls this only for a successful main-loop response, streamed or generated.
      delivered ||= sentNotice;
    },
    wrapProvider(provider: ModelProvider, agentId: string): ModelProvider {
      // Preserve provider capabilities and spend binding; only the main loop's requests are edited.
      // A failed call leaves the notice pending for a retry, including a context-overflow refit.
      return keepInternalCallsOnGenerate(provider, Object.create(provider, {
        generate: { value: (request: ModelRequest) => provider.generate(prepare(request, agentId)) },
        ...(provider.stream !== undefined
          ? { stream: { value: (request: ModelRequest) => provider.stream!(prepare(request, agentId)) } }
          : {})
      }) as ModelProvider);
    }
  });
}
