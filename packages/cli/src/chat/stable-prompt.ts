import { ownField } from "../own-fields.js";
import type { AgentSpec, ModelProvider } from "@omega/core";
import { anthropicBaseUrlFromEnv } from "../connect/vendor-metadata.js";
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
/** Key of a run's options under which core takes the text that belongs to this run only (core's turn-hint-compaction.ts). No option. */
const OF_THIS_RUN: unique symbol = Symbol.for("omega.runtime.of-this-run");
const ENVIRONMENT_HEADING = "# Operating environment";
const AWARENESS_HEADING = "# Omega TUI Self-Awareness";

export const CHANGED_LINES_HEADING =
  "These lines of your instructions have changed. The lines here hold now, in place of the earlier ones:";
export const DETAILED_SECTION_HEADING =
  "For this question, the full self-awareness section, in place of the short one in your instructions:";

/**
 * Whether the chat keeps one system prompt on `provider`'s route: Anthropic and OpenAI with an API key, at the vendor's
 * own address, and the ChatGPT sign-in. Any other subscription sign-in, a gateway, a user's own address and every other
 * vendor keep the prompt composed for each turn.
 */
export function keepsOneSystemPrompt(
  provider: ModelProvider | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (provider === undefined || ownField(provider, "keepsTurnHints") !== true) return false;
  const route = provider.route;
  if (route?.providerId === "openai" && route.endpointId === "codex") return true;
  if (route?.endpointId !== "api" || routeBilling(route) !== undefined) return false;
  if (route.providerId === "anthropic") return anthropicBaseUrlFromEnv(env) === undefined;
  return route.providerId === "openai" && !env.OPENAI_BASE_URL?.trim();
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

/** The self-awareness section of a composed prompt (its paragraphs are separated by an empty line). */
function awarenessSection(instructions: string): string | undefined {
  return instructions.split("\n\n").find((part) => part.startsWith(`${AWARENESS_HEADING}\n`));
}

export interface ChatTurnPromptInput {
  /** The agent with the prompt composed for this turn. */
  readonly spec: AgentSpec;
  /** The prompt with the detailed self-awareness section, on a turn that asks what the chat can do. */
  readonly detailed?: AgentSpec | undefined;
  /** The line on a last chat of the folder that is held back (chat-before.ts), the same in every turn of the chat. */
  readonly chatBefore?: string | undefined;
  /** This turn's own text for the model, such as earlier work that matches the request. */
  readonly note?: string | undefined;
  /** Whether the turn's route takes one system prompt for the whole chat ({@link keepsOneSystemPrompt}). */
  readonly keep: boolean;
  /** Messages of the conversation before this turn. */
  readonly historyLength: number;
}

export interface ChatTurnPrompt {
  readonly spec: AgentSpec;
  /** What the run's options take along: this turn's own text, and that recalled memory goes with it. Empty on a route without the one prompt. */
  readonly run: { readonly [OF_THIS_RUN]?: { readonly note: string; readonly recall: true } };
}

/** The system prompt a chat sends, turn by turn. One instance for each chat session. */
export class ChatTurnPrompts {
  private sent: string | undefined;

  next(input: ChatTurnPromptInput): ChatTurnPrompt {
    const { spec, detailed, note, chatBefore } = input;
    if (!input.keep) {
      this.sent = undefined;
      const base = detailed ?? spec;
      return {
        spec:
          note === undefined && chatBefore === undefined
            ? base
            : {
                ...base,
                instructions: [base.instructions, chatBefore, note]
                  .filter((part) => part !== undefined)
                  .join("\n\n"),
              },
        run: {},
      };
    }
    const { prompt: composed, brief } = splitLivingBrief(spec.instructions);
    const prompt = [withoutRecordCounts(composed), chatBefore]
      .filter((part) => part !== undefined)
      .join("\n\n");
    const changed =
      this.sent === undefined || input.historyLength === 0
        ? undefined
        : changedStateLines(this.sent, prompt);
    if (changed === undefined) this.sent = prompt;
    const section = detailed === undefined ? undefined : awarenessSection(detailed.instructions);
    const ofThisTurn = [
      changed !== undefined && changed.length > 0
        ? [CHANGED_LINES_HEADING, ...changed].join("\n")
        : undefined,
      brief,
      section === undefined ? undefined : `${DETAILED_SECTION_HEADING}\n\n${section}`,
      note,
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n\n");
    return {
      spec: { ...spec, instructions: this.sent! },
      run: { [OF_THIS_RUN]: { note: ofThisTurn, recall: true } },
    };
  }
}
