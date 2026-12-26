import { CHAT_SPEND_CAP_HOST_COMMAND } from "../chat/spend-cap-guard.js";

/**
 * Launch flags `omega chat` refuses because another command reads them, or because only the TUI
 * simulation harness may pass them. The refusal names where each one works, so it is a redirection,
 * not a dead end (`formatUnknownChatTuiFlagError` prints these lines under its did-you-mean).
 *
 * What was wrong. The chat launch allowlist (`tui-routing.ts`) accepted these flags because the
 * benchmark harness forwarded "the same launch args" to every lane, but no `omega chat` code reads any
 * of them: only `runCodeWorkerChatRuntime` (`code-worker-chat-runtime.ts`), which `omega code-worker`
 * alone calls. `omega chat --tool-timeout-ms 5000` or `--no-command-approval` therefore started and ran
 * exactly as without the flag, and said nothing. The harness's own `omega chat` runs pass none of them
 * (its terminal-bench bridges call `omega code-worker chat`, and `live-batch-readiness.mjs` turns
 * `--model-retries` into chat's `--max-retries`).
 */

/** Value flags only `omega code-worker chat` reads. */
export const CHAT_CODE_WORKER_ONLY_VALUE_FLAGS: readonly string[] = [
  "--model-retries", "--tool-timeout-ms", "--max-stdout-chars", "--max-stderr-chars",
  "--context-compact-fraction", "--context-compaction-input-chars", "--context-compaction-keep-recent",
  "--context-engage-min-tokens", "--context-max-fresh-starts", "--context-stall-turns",
  "--context-stuck-repeats", "--context-window-max",
  // Chat's help once offered --executed-verify, and chat accepted these four while reading none of them:
  // code-worker-chat-runtime.ts reads the verify retries and the resumed session, code-worker-mailbox-bridge.ts --session-id.
  "--executed-verify-retries", "--adversarial-verify-retries", "--resume-interactive-session", "--session-id",
];

/** Switches only `omega code-worker chat` reads. */
export const CHAT_CODE_WORKER_ONLY_BOOL_FLAGS: readonly string[] = [
  "--alpha-parity", "--minimal", "--deep-ports", "--context-compaction", "--no-model-retry", "--no-command-approval",
  // Read by code-worker-chat-runtime.ts (and code-worker-command.ts); chat accepted them and read none.
  "--executed-verify", "--inherit-env", "--save-interactive-session",
];

export const CHAT_CODE_WORKER_ONLY_FLAGS: readonly string[] = [
  ...CHAT_CODE_WORKER_ONLY_VALUE_FLAGS,
  ...CHAT_CODE_WORKER_ONLY_BOOL_FLAGS,
];

/**
 * Where omega chat has its own flag for the same intent, the refusal names it. Each one is read by chat:
 * `--max-retries` by `resolveExplicitMaxRetries` (`chat/retry-policy.ts`), `--lean` and `--organs` by
 * `resolveChatOrganPosture` (`chat/omega-runtime.ts`), and `--session` names the chat session.
 */
const CHAT_OWN_FLAG_FOR: Readonly<Record<string, string>> = {
  "--model-retries": "the retry count is --max-retries <n>",
  "--no-model-retry": "--max-retries 0 turns retries off",
  "--minimal": "--lean (or --organs lean) builds the agent without its organs",
  "--session-id": "the session id is --session <id>",
};

/**
 * Inputs only the TUI simulation harness passes (`bench/harnesses/tui-real-simulation`). They are not in
 * the public allowlist: chat accepts one only when {@link CHAT_TUI_SIM_ENV} is `1`, which the harness
 * sets beside the fixture path, and the full-screen terminal is the surface that reads it
 * (`loadTuiSimFixtureTools`, `chat/tui-sim-fixture-tools.ts`).
 */
export const CHAT_TUI_HARNESS_VALUE_FLAGS: readonly string[] = ["--tui-sim-tool-fixture"];

/** The explicit test switch the harness flags above need. */
export const CHAT_TUI_SIM_ENV = "OMEGA_TUI_SIM";

/** True when this launch runs under the TUI simulation harness (`OMEGA_TUI_SIM=1`). */
export function chatHarnessFlagsAllowed(env: NodeJS.ProcessEnv | undefined): boolean {
  return env?.OMEGA_TUI_SIM === "1";
}

/** True when `flag` consumes the next argv token: a public value flag or a harness value flag. */
export function chatLaunchFlagTakesValue(flag: string, publicValueFlags: readonly string[]): boolean {
  return publicValueFlags.includes(flag) || CHAT_TUI_HARNESS_VALUE_FLAGS.includes(flag);
}

/**
 * The line that says where a refused flag works, or `undefined` for a flag that is merely unknown (a
 * typo, which gets a did-you-mean instead).
 */
export function chatLaunchFlagRedirect(flag: string): string | undefined {
  if (CHAT_CODE_WORKER_ONLY_FLAGS.includes(flag)) {
    const value = CHAT_CODE_WORKER_ONLY_VALUE_FLAGS.includes(flag) ? " <value>" : "";
    const own = CHAT_OWN_FLAG_FOR[flag];
    return [
      `${flag} is an omega code-worker flag that omega chat never read: run ${CHAT_SPEND_CAP_HOST_COMMAND} "<task>" ${flag}${value}.`,
      ...(own !== undefined ? [`In omega chat, ${own}.`] : []),
    ].join(" ");
  }
  if (CHAT_TUI_HARNESS_VALUE_FLAGS.includes(flag)) {
    return `${flag} is a TUI simulation harness input: omega chat accepts it only with ${CHAT_TUI_SIM_ENV}=1 set, as the harness does.`;
  }
  return OTHER_CHAT_FLAG_FOR[flag];
}

/** Flags people bring from other command-line chats, and how omega chat takes the same thing. */
const OTHER_CHAT_FLAG_FOR: Readonly<Record<string, string>> = {
  "--message": "To send one message and get the answer, write it after the command: omega chat \"<message>\".",
  "--resume": "--continue opens the most recent session again, --session <id> a certain one.",
  "--permission-mode": "--permission-profile <name> says what may run without a question, --full-access lets everything run.",
  "--agent": "An agent runs outside the chat: omega agents run \"<task>\" --model <vendor:model> --workspace <dir>.",
  "--output-format": "--json prints the answer as a JSON record.",
  "--base-url": "Set OMEGA_MODEL_BASE_URL to the address of an OpenAI-compatible server and start with --backend gateway --model <id>.",
};
