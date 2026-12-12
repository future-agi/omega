import { findClaudeCodeBinary, type ClaudeCodeBinaryLookup } from "@omega/code-worker-adapter";
import { isUnusedClaudeToken, type ConnectCredential, type OmegaConnectStore } from "./connect/store.js";

/**
 * The two ways `omega login` connects Claude.
 *
 * Omega never signs in to a Claude plan itself and never presents itself as Claude Code. Anthropic's
 * page (https://code.claude.com/docs/en/legal-and-compliance, read 2026-10-22) says it "does not permit
 * third-party developers to offer Claude.ai login into their own applications, or to route requests
 * through Free, Pro, or Max plan credentials on behalf of their users", and that this does not
 * prevent an end user from signing in to the unmodified Claude Code binary with their own subscription.
 *
 *   - API key (metered): `omega login claude` opens the Anthropic Console's API-keys page in the
 *     browser. The user signs in there, through Anthropic's own flow, creates a key and pastes it into
 *     a hidden prompt; Omega stores the key like any other API key.
 *   - Claude subscription: `omega login --reuse` and the picker's first choice check that Claude Code
 *     (`claude`) is installed and name the code-worker route that runs it. Omega reads no Claude
 *     credential and stores nothing.
 */

/** The Anthropic Console page where an account creates API keys. */
export const ANTHROPIC_CONSOLE_API_KEYS_URL = "https://platform.claude.com/settings/keys";

/** The command that runs a coding task through the user's own Claude Code. */
export const CLAUDE_CODE_ROUTE_COMMAND = "omega code-worker chat --provider claude-code";

/** The seams these flows need; `auth-command.ts` passes its own writers, prompt and browser opener. */
export interface ClaudeRouteContext {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly env: NodeJS.ProcessEnv;
  /** Present only when a user can answer (a terminal, or a test's scripted answers). */
  readonly prompt?: (question: string, opts?: { readonly masked?: boolean }) => Promise<string>;
  readonly openBrowser: (url: string) => void | Promise<void>;
  /** Finds Claude Code; tests inject a fixed answer. */
  readonly locateClaudeCode?: () => ClaudeCodeBinaryLookup;
}

function locate(context: ClaudeRouteContext): ClaudeCodeBinaryLookup {
  return context.locateClaudeCode !== undefined
    ? context.locateClaudeCode()
    : findClaudeCodeBinary({ env: context.env });
}

/**
 * Sign in to the Anthropic Console for an API key: print and open the API-keys page, then read the
 * pasted key from a hidden prompt. Returns the key, or `undefined` after explaining why there is none.
 * Nothing is sent anywhere: the sign-in happens in the browser, on Anthropic's site.
 */
export async function readAnthropicConsoleKey(context: ClaudeRouteContext): Promise<string | undefined> {
  if (context.prompt === undefined) {
    context.err(
      `Signing in to the Anthropic Console needs a terminal. Open ${ANTHROPIC_CONSOLE_API_KEYS_URL}, create an API key, ` +
        "then run `omega login claude --key <value>` (or set ANTHROPIC_API_KEY).\n"
    );
    return undefined;
  }
  context.out(
    "Claude through the Anthropic API uses an API key from the Anthropic Console; its usage is billed to the\n" +
      "Console organization the key belongs to. Opening the Console's API-keys page in your browser:\n" +
      `  ${ANTHROPIC_CONSOLE_API_KEYS_URL}\n` +
      "Sign in there with your Anthropic account (Omega never sees that sign-in), create a key, and paste it here.\n" +
      "To use a Claude subscription instead, Omega runs Claude Code itself: `omega login --reuse` explains how.\n"
  );
  try {
    await context.openBrowser(ANTHROPIC_CONSOLE_API_KEYS_URL);
  } catch {
    // The printed address is the fallback.
  }
  const key = (await context.prompt("Paste the API key (input hidden): ", { masked: true })).trim();
  if (key.length === 0) {
    context.err("No key entered; nothing stored.\n");
    return undefined;
  }
  return key;
}

/**
 * The Claude subscription route: check that Claude Code is installed and say how Omega runs it.
 * Reads no credential and stores nothing. Returns 0 when Claude Code was found, 1 when it was not.
 */
export function claudeCodeSubscriptionRoute(context: ClaudeRouteContext): number {
  const found = locate(context);
  if (!found.ok) {
    context.err(`${found.reason}\n`);
    return 1;
  }
  context.out(
    `Claude Code found: ${found.path}\n` +
      "Omega uses your Claude subscription by running Claude Code itself, signed in with your own Claude account.\n" +
      "This route reads and stores no Claude credential, and nothing was changed. Run a coding task through it:\n" +
      `  ${CLAUDE_CODE_ROUTE_COMMAND} --task "..." [--sandbox-root <dir>] [--permission-mode acceptEdits --allow-accept-edits]\n` +
      "Without the last two flags Claude Code runs in its default mode, where nobody can approve a file edit that needs\n" +
      "approval: Claude Code refuses it, and the run exits 1 and names those two flags for an edit inside the sandbox root.\n" +
      "If it is not signed in yet, run `claude` once. For `omega chat` and the Anthropic API, use an API key: `omega login claude`.\n"
  );
  return 0;
}

/** The `omega auth status` line for Claude Code. */
export function claudeCodeStatusLine(context: Pick<ClaudeRouteContext, "env" | "locateClaudeCode">): string {
  const found = context.locateClaudeCode !== undefined ? context.locateClaudeCode() : findClaudeCodeBinary({ env: context.env });
  return found.ok
    ? `  claude-code: ${found.path} (a Claude subscription runs through it: ${CLAUDE_CODE_ROUTE_COMMAND})\n`
    : "  claude-code: not found on PATH (install Claude Code to use a Claude subscription through it)\n";
}

/** The command that removes only a Claude subscription token an earlier version stored. */
export const REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND = "omega auth logout --claude-token";

/**
 * The note `omega auth status` prints on the line of a Claude subscription token an earlier version stored:
 * with that line it is the one-line notice that names the token and the command that removes only it.
 */
export const UNUSED_CLAUDE_TOKEN_STATUS =
  " · not used, kept in quarantine: Omega never sends a Claude subscription token. " +
  `\`${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND}\` removes only this token and \`omega login claude\` replaces it with an API key, ` +
  "each after asking (or with --yes); `omega login --reuse` shows the Claude Code route";

/** Why `loginViaOAuth` (the chat TUI's browser login) refuses Anthropic. */
export const NO_CLAUDE_BROWSER_LOGIN =
  "Omega has no browser sign-in to a Claude plan: Anthropic does not permit third-party applications to offer " +
  "Claude.ai login. Use an Anthropic API key (`omega login claude` opens the Anthropic Console), or use your plan " +
  `through Claude Code itself (\`${CLAUDE_CODE_ROUTE_COMMAND}\`).\n`;

/**
 * `omega auth logout --claude-token [--yes]`: remove the Claude subscription token an earlier version stored,
 * and nothing else. Omega keeps such a token in quarantine and never deletes it on its
 * own. This asks first ({@link confirmRemoveUnusedClaudeToken}); `--claude-token=<value>` and any argument
 * but `--yes` are usage errors. An anthropic API key in the same place is never removed by it.
 */
export async function removeUnusedClaudeToken(
  context: Pick<ClaudeRouteContext, "out" | "err" | "prompt">,
  store: OmegaConnectStore,
  args: readonly string[]
): Promise<number> {
  if (args.some((arg) => arg.startsWith("--claude-token="))) {
    context.err(`--claude-token takes no value: write ${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND} [--yes], not --claude-token=<value>. Nothing removed.\n`);
    return 1;
  }
  const extra = args.find((arg) => arg !== "--claude-token" && arg !== "--yes");
  if (extra !== undefined) {
    // A value is never repeated: it may be the token itself.
    context.err(`${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND} takes no argument but --yes: drop ${maskEchoedSpan(extra.startsWith("-") ? extra : "the argument that is not a flag (not shown)")}.\n`);
    return 1;
  }
  const stored = (await store.load()).credentials.anthropic;
  if (stored === undefined || !isUnusedClaudeToken("anthropic", stored.authMode)) {
    context.out(
      `No Claude subscription token is stored in ${store.file}; nothing removed` +
        `${stored !== undefined ? " (the anthropic API key there is kept)" : ""}.\n`
    );
    return 0;
  }
  return await confirmRemoveUnusedClaudeToken(context, store, stored, args.includes("--yes"));
}

/**
 * Remove `stored`, the Claude subscription token in the anthropic entry, after asking: `omega auth logout
 * --claude-token`, and `omega auth logout` or `--anthropic` when that entry holds such a token. It asks with
 * `prompt` (a terminal) and removes the token only after a typed `y`; `yes` (`--yes`) answers for the caller.
 * Without either it removes nothing. The removal is a compare-and-remove that keeps every other entry.
 */
export async function confirmRemoveUnusedClaudeToken(
  context: Pick<ClaudeRouteContext, "out" | "err" | "prompt">,
  store: OmegaConnectStore,
  stored: ConnectCredential,
  yes: boolean
): Promise<number> {
  if (!yes) {
    if (context.prompt === undefined) {
      context.err(
        `Removing the Claude subscription token stored for anthropic in ${store.file} needs confirmation: run ` +
          `\`${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND}\` in a terminal and type y, or add --yes. Nothing removed.\n`
      );
      return 1;
    }
    const answer = await context.prompt(
      `Remove the Claude subscription token stored for anthropic in ${store.file} (${stored.secret.preview()})? ` +
        "Only that token is removed. Type y to remove it: "
    );
    if (answer.trim().toLowerCase() !== "y") {
      context.out("Not removed.\n");
      return 1;
    }
  }
  if (!(await store.removeUnusedClaudeToken(stored.secret))) {
    context.err(`The anthropic entry in ${store.file} changed before it was removed; nothing removed.\n`);
    return 1;
  }
  context.out(`Removed the Claude subscription token stored for anthropic from ${store.file}; nothing else in it was changed.\n`);
  return 0;
}

/**
 * Before a command stores an anthropic API key: when the anthropic entry holds a Claude subscription token an
 * earlier version stored, the key would replace it. Then this says so, asks with `prompt` (a terminal) and
 * replaces the token only after a typed `y`; `yes` (`--yes`) answers for the caller, and without either
 * nothing is stored. The replacement is a compare-and-set: it happens only while the entry is still that token.
 *
 * Returns `"none"` when the entry holds no such token (the caller stores the key as usual), `"replaced"` once
 * the key has replaced the token, or 1 when nothing was stored (the reason is already written).
 */
export async function replaceUnusedClaudeTokenWithApiKey(
  context: Pick<ClaudeRouteContext, "out" | "err" | "prompt">,
  store: OmegaConnectStore,
  credential: ConnectCredential,
  yes: boolean
): Promise<"none" | "replaced" | 1> {
  if (credential.vendor !== "anthropic") return "none";
  const stored = (await store.load()).credentials.anthropic;
  if (stored === undefined || !isUnusedClaudeToken("anthropic", stored.authMode)) return "none";
  context.out(
    `The anthropic entry in ${store.file} is a Claude subscription token an earlier version stored, kept in ` +
      `quarantine (${stored.secret.preview()}); this API key replaces it.\n`
  );
  if (!yes) {
    if (context.prompt === undefined) {
      context.err("Replacing it needs confirmation: run the command in a terminal and type y, or add --yes. Nothing stored; the token is kept.\n");
      return 1;
    }
    const answer = await context.prompt("Replace the token with this API key? Type y to replace it: ");
    if (answer.trim().toLowerCase() !== "y") {
      context.out("Not stored; the token is kept.\n");
      return 1;
    }
  }
  const replaced = await store.compareAndSetOAuthCredential(
    "anthropic",
    {
      accessToken: stored.secret,
      ...(stored.refreshToken !== undefined ? { refreshToken: stored.refreshToken } : {}),
      ...(stored.meta?.chatgptAccountId !== undefined ? { accountId: stored.meta.chatgptAccountId } : {})
    },
    credential
  );
  if (!replaced) {
    context.err(`The anthropic entry in ${store.file} changed before the key was stored; nothing stored.\n`);
    return 1;
  }
  return "replaced";
}

/**
 * What the chat's API-key paths (`/login` → Use an API key, and `/import <tool> keys`) say instead of storing
 * an anthropic API key over a Claude subscription token an earlier version stored: the chat cannot ask first,
 * so it stores nothing and names the commands that do.
 */
export const UNUSED_CLAUDE_TOKEN_KEY_NOT_STORED =
  "anthropic API key not stored: Omega's credential store holds a Claude subscription token an earlier version " +
  "stored, kept in quarantine, and this key would replace it. Run `omega login claude` in a terminal, which asks " +
  `before it replaces the token, or remove the token with \`${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND}\` and add the key again.`;

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "./environment-variable-name.js";
