/**
 * How the INTERACTIVE chat skeptic asks its model — one concern: the reasoning effort and verdict
 * format of the skeptic's own call. What the skeptic is shown (the task, the claimed solution, the
 * transcript evidence, the turn's reproducer and workspace diff, the tampering checklist) is core's
 * prompt and does not change here.
 *
 * Measured 2026-09-24 on the 12-task gpt-6-luna harness bench (label omega-rel-preshell): 22 skeptic
 * calls, p50 1.65 s, max 27.5 s. The 27.5 s call returned the same 7.5 KB stream as a 1.2 s
 * `VERDICT: CORRECT` — ~24 s of silent reasoning at the model's default effort, not output. The 5–10 s
 * calls streamed 11–28 KB: a verdict followed by an explanation nobody reads (the parser keeps the
 * `VERDICT:` and `FLAW:` lines only). So the interactive skeptic asks for `low` effort where the
 * route takes one, and for the two lines the parser reads and nothing else.
 *
 * Benchmark assemblies never use this posture (`chatBenchmarkAssembly`): their verifier contract is
 * exact, so their skeptic call is byte-identical to before.
 */
import { normalizeChatEffortMode, type ChatNativeReasoningEffort } from "./operator-effort.js";
import { resolveChatRequestedReasoningEffort } from "./reasoning-effort-provider.js";

export const CHAT_SKEPTIC_EFFORT_ENV = "OMEGA_CHAT_SKEPTIC_EFFORT";
export const CHAT_SKEPTIC_EFFORT_DEFAULT: ChatNativeReasoningEffort = "low";
/**
 * `OMEGA_CHAT_SKEPTIC_EFFORT=default`: the skeptic request carries no explicit effort (the operator's
 * effort or the model default applies, as before this posture); the compact verdict format still does.
 */
export const CHAT_SKEPTIC_EFFORT_MODEL_DEFAULT = "default";

/** The skeptic's role line — the system instruction every chat skeptic call has always carried. */
export const CHAT_SKEPTIC_ROLE_INSTRUCTION =
  "You are an independent skeptic verifier. Try to refute the claimed solution with a concrete flaw.";

/**
 * The compact verdict format. It restates the response contract core's prompt already ends with
 * (`adversarial-verify.ts`: the verdict on the first line, one `FLAW:` line when not CORRECT) and
 * forbids everything else, so the verdict is the whole output.
 */
export const CHAT_SKEPTIC_COMPACT_VERDICT_INSTRUCTION =
  "Reply with at most two lines: the VERDICT line, then, only when the verdict is not CORRECT, one FLAW line naming the flaw in a single sentence. No other text.";

/** The skeptic's system instruction: the role line, plus the compact format when asked for. */
export function chatSkepticInstructions(compactVerdict: boolean): string {
  return compactVerdict
    ? `${CHAT_SKEPTIC_ROLE_INSTRUCTION}\n${CHAT_SKEPTIC_COMPACT_VERDICT_INSTRUCTION}`
    : CHAT_SKEPTIC_ROLE_INSTRUCTION;
}

const SAYS_WHO_WORKS =
  /\b(?:(?:sub-?)?agent\w*|helpers?|swarms?|soci\w*t\w*|fan[- ]?out|workers?|team of \d+)\b/iu;

/**
 * "Make a game, use 1000s of agents": the check called a finished game wrong for the second half, sent the agent back up to
 * three times and left "could not confirm this" under it. How many agents worked can be seen in the answer and changed by
 * nobody afterwards. Agents that the thing itself is to have ("a support team with five agents") are another matter.
 * Each sentence was tried with a real model: on twelve such answers, and on six where a part of the thing was missing or
 * more agents were claimed than there were. With softer words it still refused a third of the twelve.
 */
export const CHAT_SKEPTIC_WHO_WORKS_RULE =
  "One rule goes before all others here. Where the task also says who is to do the work (agents, helpers, a team, a society, a swarm), " +
  "that wish is not part of what you judge: Omega starts as many as the work has parts, and it cannot be made up for afterwards. Read the task without it. " +
  "This is only about who works on the task. Agents, helpers, players or teams that the finished thing itself is to have are part of the task, with their number, " +
  "and a part of the thing that is missing stays a flaw, also when an agent was to make it. " +
  '"Thousands of agents were not used", "only a few helpers ran" and "a plan or task tree for them is not finished" are never a flaw. ' +
  "If that is all you find, the verdict is CORRECT. Only one thing about who worked is a flaw: the answer claims more agents than the evidence shows.";

/** Behind the rule when the task is only "go on", and an earlier message says who is to do the work. */
export const CHAT_SKEPTIC_SAID_EARLIER =
  "All of this holds as well for what an earlier message of the user says about who is to do the work.";
/** The messages of the person in the transcript that the check reads (core runtime-adversarial-evidence.ts). */
const BETWEEN_MESSAGES = /\n+(?=\[[^\]\n]{1,80}\]\n)/u;

/**
 * The skeptic's prompt for `task`, with {@link CHAT_SKEPTIC_WHO_WORKS_RULE} behind it when the task says who is to work, or
 * when an earlier message in `evidence` does.
 */
export function chatSkepticPrompt(task: string, prompt: string, evidence = ""): string {
  if (SAYS_WHO_WORKS.test(task)) return `${prompt}\n\n${CHAT_SKEPTIC_WHO_WORKS_RULE}`;
  const transcript = evidence.slice(Math.max(evidence.lastIndexOf("\n[Recent transcript:"), 0));
  return transcript
    .split(BETWEEN_MESSAGES)
    .some((message) => message.startsWith("[user]\n") && SAYS_WHO_WORKS.test(message))
    ? `${prompt}\n\n${CHAT_SKEPTIC_WHO_WORKS_RULE} ${CHAT_SKEPTIC_SAID_EARLIER}`
    : prompt;
}

/**
 * `OMEGA_CHAT_SKEPTIC_EFFORT`: the effort the interactive skeptic requests. Absent or empty ⇒
 * {@link CHAT_SKEPTIC_EFFORT_DEFAULT}; `default` ⇒ `undefined` (no explicit effort, so the operator's
 * effort or the model default applies as before this posture; the compact verdict format is separate
 * and still applies); any
 * effort the operator `/effort` command takes (`low|medium|high|xhigh|max` and its aliases) ⇒ that level.
 * A present-but-unusable value is REFUSED rather than silently replaced, like
 * `OMEGA_CHAT_VERIFY_RETRIES`: substituting a level the operator did not ask for is how a knob lies.
 */
export function resolveChatSkepticEffort(
  env: Readonly<Record<string, string | undefined>>,
): ChatNativeReasoningEffort | undefined {
  const raw = env[CHAT_SKEPTIC_EFFORT_ENV];
  if (raw === undefined || raw.trim().length === 0) return CHAT_SKEPTIC_EFFORT_DEFAULT;
  if (raw.trim().toLowerCase() === CHAT_SKEPTIC_EFFORT_MODEL_DEFAULT) return undefined;
  const effort = normalizeChatEffortMode(raw);
  if (effort === undefined || effort === "off") {
    throw new Error(
      `${CHAT_SKEPTIC_EFFORT_ENV} needs low, medium, high, xhigh, max or ${CHAT_SKEPTIC_EFFORT_MODEL_DEFAULT} ` +
        `(got ${JSON.stringify(raw)}).`,
    );
  }
  return effort;
}

/**
 * The effort to put on ONE skeptic request, read per call so `/model` and `/login` rebinds are
 * honoured: the requested level where the live route takes a native effort, otherwise none. The live
 * provider's id is the route's model id on every Connect route (`connect/backend.ts`: `id: model`).
 */
export function chatSkepticRequestEffort(
  requested: ChatNativeReasoningEffort | undefined,
  providerId: string,
): ChatNativeReasoningEffort | undefined {
  if (requested === undefined) return undefined;
  const effort = resolveChatRequestedReasoningEffort({
    effort: requested,
    model: providerId,
    providerId,
  });
  return effort === "" ? undefined : effort;
}
