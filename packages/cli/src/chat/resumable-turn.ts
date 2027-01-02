import { ownField } from "../own-fields.js";
import type { AgentSpec, ModelProvider, OmegaRuntime, RunInput } from "@omega/core";
import { LIVING_BRIEF_MARKER } from "../living-memory-hook.js";
import { routeBilling } from "../providers/resolve-selection.js";
import { DID_BEFORE, stillOmegas } from "./request-lines.js";

/** Key of a run's options under which core takes the text that belongs to this run only (core's turn-hint-compaction.ts). */
const OF_THIS_RUN: unique symbol = Symbol.for("omega.runtime.of-this-run");

function keepsOnePromptForResume(provider: ModelProvider | undefined): boolean {
  if (provider === undefined || ownField(provider, "keepsTurnHints") !== true) return false;
  const { route } = provider;
  if (route?.providerId === "openai" && route.endpointId === "codex") return true;
  return routeBilling(route) !== "plan";
}

function splitLivingBrief(instructions: string): {
  readonly prompt: string;
  readonly brief?: string;
} {
  const at = instructions.lastIndexOf(`\n\n${LIVING_BRIEF_MARKER}\n`);
  return at < 0
    ? { prompt: instructions }
    : { prompt: instructions.slice(0, at), brief: instructions.slice(at + 2) };
}

function withoutRecordCounts(prompt: string): string {
  return prompt.replace(/^- Memory: mem=.*$/mu, (line) =>
    stillOmegas(
      line,
      line
        .replace(/, ep=\d+\/dr=\d+(?:\(\/dream\))?/u, "")
        .replace(/(trajectdb=[^\s[\](),;]+\[)\d+;/u, "$1"),
    ),
  );
}

/**
 * One turn of a conversation that every process continues anew (`omega chat --session <id> -p ...`). Nothing remembers the
 * prompt of the turn before, so what differs between turns may not stand in front of the conversation: the wake-up brief,
 * the recalled memory and the text that pinned files moved behind the history go behind the user's message instead. With
 * them in front, each resume wrote the whole conversation to the vendor's cache again.
 */
function splitDidBefore(input: RunInput): {
  readonly input: RunInput;
  readonly didBefore?: string;
} {
  const prefix = `${DID_BEFORE}\n`;
  if (typeof input.input === "string") {
    if (!input.input.startsWith(prefix)) return { input };
    const sep = input.input.indexOf("\n\n", prefix.length);
    if (sep < 0) return { input };
    return {
      input: { ...input, input: input.input.slice(sep + 2) },
      didBefore: input.input.slice(0, sep),
    };
  }
  return { input };
}

export function resumableTurn(
  spec: AgentSpec,
  input: RunInput,
  turnContext: string | undefined,
): {
  readonly spec: AgentSpec;
  readonly input: RunInput;
  readonly turnContext?: string;
  readonly run: { readonly [OF_THIS_RUN]: { readonly note: string; readonly recall: true } };
} {
  const { prompt: composed, brief: tail } = splitLivingBrief(spec.instructions);
  // The brief ends with a line break of its own. What the caller put behind it, such as the form the answer must have, is
  // the same on every turn and stays in the prompt.
  const end = tail?.indexOf("\n\n\n") ?? -1;
  const brief = end < 0 ? tail : tail!.slice(0, end + 1);
  const prompt = end < 0 ? composed : `${composed}\n\n${tail!.slice(end + 3)}`;
  const { input: cleanInput, didBefore } = splitDidBefore(input);
  const history = cleanInput.history ?? [];
  const moved = history.filter(
    ({ role, metadata }) => role === "system" && metadata?.omegaSyntheticTurn === "turn-context",
  );
  const context = [...moved.map(({ content }) => content), didBefore, brief, turnContext]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join("\n\n");
  return {
    spec: {
      ...spec,
      instructions: withoutRecordCounts(prompt),
    },
    input:
      moved.length === 0
        ? cleanInput
        : { ...cleanInput, history: history.filter((row) => !moved.includes(row)) },
    ...(context === "" ? {} : { turnContext: context }),
    run: { [OF_THIS_RUN]: { note: context, recall: true } },
  };
}

/** Lets the chat agent's runs of `runtime` go out as {@link resumableTurn}s, on the routes that take one system prompt. */
export function keepPromptAcrossResumes(
  runtime: OmegaRuntime,
  agentId: string,
  provider: () => ModelProvider | undefined,
): void {
  const run = runtime.run.bind(runtime);
  runtime.run = ((agent, input, options) => {
    if (agent.id !== agentId || !keepsOnePromptForResume(provider()))
      return run(agent, input, options);
    const existing =
      options === undefined
        ? undefined
        : (Object.getOwnPropertyDescriptor(options, OF_THIS_RUN)?.value as
            | { readonly note?: unknown }
            | undefined);
    const priorNote =
      typeof existing?.note === "string" && existing.note !== "" ? existing.note : undefined;
    const turn = resumableTurn(agent, input, priorNote);
    return run(turn.spec, turn.input, {
      ...options,
      ...turn.run,
    });
  }) as typeof runtime.run;
}
