import { ownField } from "../own-fields.js";
import type { AgentSpec, ModelProvider, OmegaRuntime, RunInput } from "@omega/core";
import { LIVING_BRIEF_MARKER } from "../living-memory-hook.js";
import { routeBilling } from "../providers/resolve-selection.js";

/**
 * One system prompt for a whole chat.
 *
 * The chat's instructions carry facts that change between turns: the approval posture, the date, counts of recorded
 * work, recalled memory. Every change made the vendor read the system prompt and the whole conversation at the full
 * price again. On the routes below the chat keeps the prompt it sent first, and a turn's own text (recalled memory, the
 * lines that changed) goes behind the user's message.
 */

/** The lines of the composed prompt that state the session's present settings, by label. Only these may change in place. */
const STATE_LINE =
  /^- (Today's date|Approval posture|Browser autonomy|Connected integrations|Active cognitive organs|Code|Memory|Tools): /u;
const ENVIRONMENT_HEADING = "# Operating environment";
const AWARENESS_HEADING = "# Omega TUI Self-Awareness";

export const CHANGED_LINES_HEADING =
  "These lines of your instructions have changed. The lines here hold now, in place of the earlier ones:";
export const DETAILED_SECTION_HEADING =
  "For this question, the full self-awareness section, in place of the short one in your instructions:";

/**
 * Whether the chat keeps one system prompt on `provider`'s route: every route that leaves a turn's own text where it was
 * shown (`ModelProvider.keepsTurnHints`), at the vendor's address, a gateway or the user's own address, and the ChatGPT
 * sign-in. Any other subscription sign-in keeps the prompt composed for each turn.
 */
export function keepsOneSystemPrompt(provider: ModelProvider | undefined): boolean {
  if (provider === undefined || ownField(provider, "keepsTurnHints") !== true) return false;
  const { route } = provider;
  if (route?.providerId === "openai" && route.endpointId === "codex") return true;
  return routeBilling(route) !== "plan";
}

/** The first and last line of the settings part of a composed prompt, or undefined when it has none. */
function stateLines(
  lines: readonly string[],
): { readonly first: number; readonly last: number } | undefined {
  const first = lines.indexOf(ENVIRONMENT_HEADING);
  if (first < 0) return undefined;
  const awareness = lines.indexOf(AWARENESS_HEADING, first);
  let last = awareness < 0 ? first : awareness;
  // The self-awareness heading is followed by one sentence, then by its list.
  if (awareness >= 0 && lines[last + 1]?.startsWith("- ") === false) last += 1;
  while (lines[last + 1]?.startsWith("- ") === true) last += 1;
  return { first, last };
}

/**
 * The settings lines of `now` that differ from `sent`, or undefined when the two differ in any other way: another
 * number of lines, a line outside the settings part, a line without a known label.
 */
function changedStateLines(sent: string, now: string): string[] | undefined {
  if (sent === now) return [];
  const before = sent.split("\n");
  const after = now.split("\n");
  const range = stateLines(before);
  const present = stateLines(after);
  if (
    range === undefined ||
    before.length !== after.length ||
    range.first !== present?.first ||
    range.last !== present.last
  )
    return undefined;
  const changed: string[] = [];
  for (const [index, line] of after.entries()) {
    const earlier = before[index]!;
    if (line === earlier) continue;
    const label = STATE_LINE.exec(line)?.[1];
    if (
      index <= range.first ||
      index > range.last ||
      label === undefined ||
      STATE_LINE.exec(earlier)?.[1] !== label
    )
      return undefined;
    changed.push(line);
  }
  return changed;
}

/** A composed prompt without the wake-up brief that line mode puts at its end, and that brief: it is written anew each turn. */
function splitLivingBrief(instructions: string): {
  readonly prompt: string;
  readonly brief?: string;
} {
  const at = instructions.lastIndexOf(`\n\n${LIVING_BRIEF_MARKER}\n`);
  return at < 0
    ? { prompt: instructions }
    : { prompt: instructions.slice(0, at), brief: instructions.slice(at + 2) };
}

/**
 * The composed prompt with no counts of recorded work in its `- Memory:` line. They grow with every turn, so a prompt
 * that is kept would state old ones; a question about them gets the detailed section, which has them.
 */
function withoutRecordCounts(prompt: string): string {
  return prompt.replace(/^- Memory: mem=.*$/mu, (line) =>
    line
      .replace(/, ep=\d+\/dr=\d+(?:\(\/dream\))?/u, "")
      .replace(/(trajectdb=[^\s[\](),;]+\[)\d+;/u, "$1"),
  );
}

/** `text` without the last `piece` in it. */
export function withoutLast(text: string, piece: string): string {
  const at = text.lastIndexOf(piece);
  return at < 0 ? text : text.slice(0, at) + text.slice(at + piece.length);
}

/** The self-awareness section of a composed prompt (its paragraphs are separated by an empty line). */
function awarenessSection(instructions: string): string | undefined {
  return instructions.split("\n\n").find((part) => part.startsWith(`${AWARENESS_HEADING}\n`));
}

export interface ChatTurnPromptInput {
  /** The agent with the prompt composed for this turn. */
  readonly spec: AgentSpec;
  /** The prompt with the detailed self-awareness section, on a turn that asks what the chat can do. */
  readonly detailed?: AgentSpec | undefined;
  /** This turn's own text for the model, such as earlier work that matches the request. */
  readonly note?: string | undefined;
  /**
   * The memory blocks of a turn with pinned files. A block that changes would change the kept prompt, and with it all the
   * vendor has cached of the files behind it, so on such a turn the blocks leave the prompt and go with the turn's own text.
   */
  readonly blocks?: string | undefined;
  /** Whether the turn's route takes one system prompt for the whole chat ({@link keepsOneSystemPrompt}). */
  readonly keep: boolean;
  /** Messages of the conversation before this turn. */
  readonly historyLength: number;
}

export interface ChatTurnPrompt {
  readonly spec: AgentSpec;
  /** Whether `spec` has the prompt the chat keeps for all its turns. */
  readonly kept: boolean;
  /** `OmegaRuntimeRunOptions.turnContext` for this turn. */
  readonly turnContext?: string;
}

/** The system prompt a chat sends, turn by turn. One instance for each chat session. */
export class ChatTurnPrompts {
  private sent: string | undefined;
  private earlierLength = 0;

  next(input: ChatTurnPromptInput): ChatTurnPrompt {
    const { spec, detailed, note } = input;
    // A conversation that got shorter (/compact, a rewind) is read anew by the vendor, so its prompt is composed anew.
    const shortened = input.historyLength < this.earlierLength;
    this.earlierLength = input.historyLength;
    if (!input.keep) {
      this.sent = undefined;
      const base = detailed ?? spec;
      return {
        kept: false,
        spec:
          note === undefined ? base : { ...base, instructions: `${base.instructions}\n\n${note}` },
      };
    }
    const { prompt: composed, brief } = splitLivingBrief(spec.instructions);
    // Line mode passes the blocks with the wake-up brief behind them, which is split off already.
    const given = splitLivingBrief(input.blocks ?? "").prompt;
    const blocks = given !== "" && composed.includes(`\n\n${given}`) ? given : undefined;
    const prompt = withoutRecordCounts(
      blocks === undefined ? composed : withoutLast(composed, `\n\n${blocks}`),
    );
    const changed =
      this.sent === undefined || input.historyLength === 0 || shortened
        ? undefined
        : changedStateLines(this.sent, prompt);
    if (changed === undefined) this.sent = prompt;
    const section = detailed === undefined ? undefined : awarenessSection(detailed.instructions);
    const turnContext = [
      changed !== undefined && changed.length > 0
        ? [CHANGED_LINES_HEADING, ...changed].join("\n")
        : undefined,
      brief,
      blocks,
      section === undefined ? undefined : `${DETAILED_SECTION_HEADING}\n\n${section}`,
      note,
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n\n");
    return {
      kept: true,
      spec: {
        ...spec,
        instructions: this.sent!,
        ...(spec.memory !== undefined
          ? { memory: { ...spec.memory, recallPlacement: "hint" as const } }
          : {}),
      },
      ...(turnContext === "" ? {} : { turnContext }),
    };
  }
}

/**
 * One turn of a conversation that every process continues anew (`omega chat --session <id> -p ...`). Nothing remembers the
 * prompt of the turn before, so what differs between turns may not stand in front of the conversation: the wake-up brief,
 * the recalled memory and the text that pinned files moved behind the history go behind the user's message instead. With
 * them in front, each resume wrote the whole conversation to the vendor's cache again.
 */
export function resumableTurn(
  spec: AgentSpec,
  input: RunInput,
  turnContext: string | undefined,
): { readonly spec: AgentSpec; readonly input: RunInput; readonly turnContext?: string } {
  const { prompt: composed, brief: tail } = splitLivingBrief(spec.instructions);
  // The brief ends with a line break of its own. What the caller put behind it, such as the form the answer must have, is
  // the same on every turn and stays in the prompt.
  const end = tail?.indexOf("\n\n\n") ?? -1;
  const brief = end < 0 ? tail : tail!.slice(0, end + 1);
  const prompt = end < 0 ? composed : `${composed}\n\n${tail!.slice(end + 3)}`;
  const history = input.history ?? [];
  const moved = history.filter(
    ({ role, metadata }) => role === "system" && metadata?.omegaSyntheticTurn === "turn-context",
  );
  const context = [...moved.map(({ content }) => content), brief, turnContext]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join("\n\n");
  return {
    spec: {
      ...spec,
      instructions: withoutRecordCounts(prompt),
      ...(spec.memory === undefined
        ? {}
        : { memory: { ...spec.memory, recallPlacement: "hint" as const } }),
    },
    input:
      moved.length === 0
        ? input
        : { ...input, history: history.filter((row) => !moved.includes(row)) },
    ...(context === "" ? {} : { turnContext: context }),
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
    if (agent.id !== agentId || !keepsOneSystemPrompt(provider()))
      return run(agent, input, options);
    const turn = resumableTurn(agent, input, options?.turnContext);
    const { turnContext } = turn;
    return run(turn.spec, turn.input, {
      ...options,
      ...(turnContext === undefined ? {} : { turnContext }),
    });
  }) as typeof runtime.run;
}
