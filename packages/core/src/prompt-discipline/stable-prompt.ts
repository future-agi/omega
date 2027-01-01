import { ownField, regExpExec, regExpReplace } from "../own-fields.js";
import type { AgentSpec, ModelProvider, ModelRouteIdentity } from "../types.js";

/**
 * One system prompt for a whole chat.
 *
 * A chat's instructions carry facts that change between turns: the approval posture, the date, counts of recorded
 * work, recalled memory. Every change made the vendor read the system prompt and the whole conversation at the full
 * price again. On the routes below the chat keeps the prompt it sent first, and a turn's own text (recalled memory, the
 * lines that changed) goes behind the user's message.
 */

/** The lines of the composed prompt that state the session's present settings, by label. Only these may change in place. */
const STATE_LINE =
  /^- (Today's date|Approval posture|Browser autonomy|Connected integrations|Active cognitive organs|Code|Memory|Tools): /u;

/** Key of a run's options under which core takes the text that belongs to this run only (core's turn-hint-compaction.ts). */
export const OF_THIS_RUN_SYMBOL: unique symbol = Symbol.for("omega.runtime.of-this-run");

/** Default marker separating a per-turn living wake-up brief from the cached base instructions. */
export const DEFAULT_LIVING_BRIEF_MARKER = "<!-- OMEGA-LIVING-WAKEUP-BRIEF -->";

const ENVIRONMENT_HEADING = "# Operating environment";
const AWARENESS_HEADING = "# Omega TUI Self-Awareness";

/** Markdown section heading used to summarize modified lines in compacted notes. */
export const CHANGED_LINES_HEADING =
  "These lines of your instructions have changed. The lines here hold now, in place of the earlier ones:";
/** Markdown section heading separating detailed summary context in compacted notes. */
export const DETAILED_SECTION_HEADING =
  "For this question, the full self-awareness section, in place of the short one in your instructions:";

/** Options configuring single-system-prompt stability enforcement. */
export interface KeepsOneSystemPromptOptions {
  /**
   * Optional route billing classifier (for example, CLI's `routeBilling` for plan/subscription routes).
   * When present and returning a non-undefined billing tag on an `api` endpoint, one-prompt caching is disabled.
   */
  readonly routeBilling?: ((route: ModelRouteIdentity) => string | undefined) | undefined;
}

function hasNonEmptyEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): boolean {
  const raw = ownField(env, key);
  return typeof raw === "string" && raw.trim().length > 0;
}

/**
 * Whether the chat keeps one system prompt on `provider`'s route: Anthropic and OpenAI with an API key, at the vendor's
 * own address, and the ChatGPT sign-in. Any other subscription sign-in, a gateway, a user's own address and every other
 * vendor keep the prompt composed for each turn.
 */
export function keepsOneSystemPrompt(
  provider: ModelProvider | undefined,
  env: Readonly<Record<string, string | undefined>> = {},
  options?: KeepsOneSystemPromptOptions,
): boolean {
  if (provider === undefined || ownField(provider, "keepsTurnHints") !== true) return false;
  const route = ownField(provider, "route");
  if (route === undefined) return false;
  const providerId = ownField(route, "providerId");
  const endpointId = ownField(route, "endpointId");
  if (providerId === "openai" && endpointId === "codex") return true;
  if (endpointId !== "api") return false;
  const billingLookup = options !== undefined ? ownField(options, "routeBilling") : undefined;
  if (billingLookup !== undefined && billingLookup(route) !== undefined) return false;
  if (providerId === "anthropic") return !hasNonEmptyEnvValue(env, "ANTHROPIC_BASE_URL");
  return providerId === "openai" && !hasNonEmptyEnvValue(env, "OPENAI_BASE_URL");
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
  ) {
    return undefined;
  }
  const changed: string[] = [];
  for (const [index, line] of after.entries()) {
    const earlier = before[index];
    if (earlier === undefined) return undefined;
    if (line === earlier) continue;
    const label = regExpExec(STATE_LINE, line)?.[1];
    if (
      index <= range.first ||
      index > range.last ||
      label === undefined ||
      regExpExec(STATE_LINE, earlier)?.[1] !== label
    ) {
      return undefined;
    }
    changed.push(line);
  }
  return changed;
}

/** A composed prompt without the wake-up brief at its end, and that brief: it is written anew each turn. */
function splitLivingBrief(
  instructions: string,
  livingBriefMarker: string,
): {
  readonly prompt: string;
  readonly brief?: string;
} {
  const at = instructions.lastIndexOf(`\n\n${livingBriefMarker}\n`);
  return at < 0
    ? { prompt: instructions }
    : { prompt: instructions.slice(0, at), brief: instructions.slice(at + 2) };
}

/**
 * The composed prompt with no counts of recorded work in its `- Memory:` line. They grow with every turn, so a prompt
 * that is kept would state old ones; a question about them gets the detailed section, which has them.
 */
function withoutRecordCounts(
  prompt: string,
  preserveLineProvenance?: (originalLine: string, strippedLine: string) => string,
): string {
  return regExpReplace(prompt, /^- Memory: mem=.*$/mu, (line) => {
    const stripped = regExpReplace(
      regExpReplace(line, /, ep=\d+\/dr=\d+(?:\(\/dream\))?/u, ""),
      /(trajectdb=[^\s[\](),;]+\[)\d+;/u,
      "$1",
    );
    return preserveLineProvenance !== undefined ? preserveLineProvenance(line, stripped) : stripped;
  });
}

/** The self-awareness section of a composed prompt (its paragraphs are separated by an empty line). */
function awarenessSection(instructions: string): string | undefined {
  return instructions.split("\n\n").find((part) => part.startsWith(`${AWARENESS_HEADING}\n`));
}

/** Inputs for assembling a cache-stable system and turn prompt pair. */
export interface ChatTurnPromptInput {
  /** The agent with the prompt composed for this turn. */
  readonly spec: AgentSpec;
  /** The prompt with the detailed self-awareness section, on a turn that asks what the chat can do. */
  readonly detailed?: AgentSpec | undefined;
  /** The line on a last chat of the folder that is held back, the same in every turn of the chat. */
  readonly chatBefore?: string | undefined;
  /** This turn's own text for the model, such as earlier work that matches the request. */
  readonly note?: string | undefined;
  /** Whether the turn's route takes one system prompt for the whole chat ({@link keepsOneSystemPrompt}). */
  readonly keep: boolean;
  /** Messages of the conversation before this turn. */
  readonly historyLength: number;
}

/** Assembled turn prompt preserving a stable system prefix across turns. */
export interface ChatTurnPrompt {
  readonly spec: AgentSpec;
  /** What the run's options take along: this turn's own text, and that recalled memory goes with it. Empty on a route without the one prompt. */
  readonly run: {
    readonly [OF_THIS_RUN_SYMBOL]?: { readonly note: string; readonly recall: true };
  };
}

/** Options for constructing a stateful ChatTurnPrompts builder. */
export interface ChatTurnPromptsOptions {
  /** Optional hook to preserve line provenance when dynamic record counts are stripped (e.g. CLI `stillOmegas`). */
  readonly preserveLineProvenance?:
    | ((originalLine: string, strippedLine: string) => string)
    | undefined;
  /** Optional marker separating the per-turn wake-up brief from the cached base instructions. */
  readonly livingBriefMarker?: string | undefined;
  /** Optional heading prepended above changed state lines. Defaults to {@link CHANGED_LINES_HEADING}. */
  readonly changedLinesHeading?: string | undefined;
  /** Optional heading prepended above the detailed self-awareness section. Defaults to {@link DETAILED_SECTION_HEADING}. */
  readonly detailedSectionHeading?: string | undefined;
}

/** The system prompt a chat sends, turn by turn. One instance for each chat session. */
export class ChatTurnPrompts {
  private sent: string | undefined;
  private readonly preserveLineProvenance:
    | ((originalLine: string, strippedLine: string) => string)
    | undefined;
  private readonly livingBriefMarker: string;
  private readonly changedLinesHeading: string;
  private readonly detailedSectionHeading: string;

  constructor(options?: ChatTurnPromptsOptions) {
    this.preserveLineProvenance =
      options !== undefined ? ownField(options, "preserveLineProvenance") : undefined;
    this.livingBriefMarker =
      (options !== undefined ? ownField(options, "livingBriefMarker") : undefined) ??
      DEFAULT_LIVING_BRIEF_MARKER;
    this.changedLinesHeading =
      (options !== undefined ? ownField(options, "changedLinesHeading") : undefined) ??
      CHANGED_LINES_HEADING;
    this.detailedSectionHeading =
      (options !== undefined ? ownField(options, "detailedSectionHeading") : undefined) ??
      DETAILED_SECTION_HEADING;
  }

  next(input: ChatTurnPromptInput): ChatTurnPrompt {
    const spec = ownField(input, "spec") ?? input.spec;
    const detailed = ownField(input, "detailed");
    const note = ownField(input, "note");
    const chatBefore = ownField(input, "chatBefore");
    const keep = ownField(input, "keep") === true;
    const historyLength = ownField(input, "historyLength") ?? 0;

    if (!keep) {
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

    const { prompt: composed, brief } = splitLivingBrief(spec.instructions, this.livingBriefMarker);
    const prompt = [withoutRecordCounts(composed, this.preserveLineProvenance), chatBefore]
      .filter((part) => part !== undefined)
      .join("\n\n");
    const changed =
      this.sent === undefined || historyLength === 0
        ? undefined
        : changedStateLines(this.sent, prompt);
    if (changed === undefined) {
      this.sent = prompt;
    }
    const sentPrompt = this.sent ?? prompt;
    const section = detailed === undefined ? undefined : awarenessSection(detailed.instructions);
    const ofThisTurn = [
      changed !== undefined && changed.length > 0
        ? [this.changedLinesHeading, ...changed].join("\n")
        : undefined,
      brief,
      section === undefined ? undefined : `${this.detailedSectionHeading}\n\n${section}`,
      note,
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n\n");
    return {
      spec: { ...spec, instructions: sentPrompt ?? prompt },
      run: { [OF_THIS_RUN_SYMBOL]: { note: ofThisTurn, recall: true } },
    };
  }
}
