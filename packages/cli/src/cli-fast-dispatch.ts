/**
 * Hardened zero-`@omega/core` fast-path dispatcher for standalone CLI commands that need neither
 * `@omega/core` nor `cli-main.ts`'s full module graph (`theme`, `migrate`, `subscribe`, `logout`,
 * `whoami`, `credits`, multi-provider `auth list|providers|switch|remove|refresh`, and gateway/provider
 * `login`).
 *
 * Security invariants preserved identically to the full path:
 *  - Freezes built-in JavaScript prototypes (P-POLL ruling 51) with override-mistake accessor
 *    protection BEFORE parsing argv or touching the filesystem;
 *  - Masks common credential-shaped spans and credential-named env values on stderr;
 *  - Stands down whenever foreign code is loaded (`execArgv`, `NODE_OPTIONS`) or
 *    `OMEGA_ALLOW_INTRINSIC_MUTATION` is set (checked by `index.ts` before importing this module).
 */

import { installBrokenPipeHandlers, installDiagnosticsPipeHandler } from "./broken-pipe.js";

const OVERRIDE_KEYS = [
  "constructor",
  "toString",
  "valueOf",
  "toLocaleString",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "name",
  "message",
  "stack",
  "bind"
] as const;

function preserveOverrideAssignment(proto: object): void {
  for (const key of OVERRIDE_KEYS) {
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!desc || !desc.configurable || !("value" in desc) || !desc.writable) continue;
    let initial: unknown = desc.value;
    Object.defineProperty(proto, key, {
      configurable: false,
      enumerable: Boolean(desc.enumerable),
      get() {
        return initial;
      },
      set(this: unknown, value: unknown) {
        if (this === proto) {
          throw new TypeError(`Cannot assign to read only property '${key}' of frozen prototype`);
        }
        Object.defineProperty(this as object, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true
        });
      }
    });
  }
}

/** Freeze built-in prototypes without pulling `@omega/core`. */
function hardenIntrinsicsFast(): void {
  const protos: object[] = [
    Object.prototype,
    Array.prototype,
    Function.prototype,
    String.prototype,
    Number.prototype,
    Boolean.prototype,
    RegExp.prototype,
    Date.prototype,
    Error.prototype,
    TypeError.prototype,
    RangeError.prototype,
    SyntaxError.prototype,
    Promise.prototype,
    Map.prototype,
    Set.prototype,
    WeakMap.prototype,
    WeakSet.prototype,
    URL.prototype,
    URLSearchParams.prototype
  ];
  for (const proto of protos) {
    try {
      preserveOverrideAssignment(proto);
      Object.freeze(proto);
    } catch {
      // Already frozen or non-configurable host prototype.
    }
  }
}

const SECRET_SPAN_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|AQ\.[A-Za-z0-9_-]{40,}|(?:gsk|hf|fw|github_pat|tgp_v1)_[A-Za-z0-9_-]{20,}|(?:xai|nvapi|pplx|csk)-[A-Za-z0-9_-]{40,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const CREDENTIAL_ENV_NAME_RE = /(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL|BEARER)/i;

function redactFastStderr(text: string): string {
  let out = text.replace(SECRET_SPAN_RE, "[redacted]");
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && v.length >= 8 && CREDENTIAL_ENV_NAME_RE.test(k)) {
      secrets.push(v);
    }
  }
  secrets.sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

/** A hosted family's help page begins with what it needs (hosted-help.ts); cli-main does the same for the rest. */
async function writeHostedHelpBanner(command: string, rest: readonly string[]): Promise<void> {
  if (!rest.some((arg) => arg === "--help" || arg === "-h") || rest.includes("--json")) return;
  const { hostedHelpBanner } = await import("./hosted-help.js");
  const banner = hostedHelpBanner(command);
  if (banner !== undefined) process.stdout.write(`${banner}\n\n`);
}

/**
 * The same closed-pipe rules as the entry point's (`index.ts`), which registers them only after this fast path has
 * run: a write error is reported on a later tick, so without these a fast command whose reader went away crashed with
 * an uncaught `write EPIPE` (`write EIO` for a closed terminal) and exit code 1. stdout carries the command's result,
 * so a gone reader ends the command quietly; stderr carries diagnostics, so the command finishes with its own exit
 * code. Any other error still throws.
 */
let closedStdioHandled = false;
function handleClosedStdio(): void {
  if (closedStdioHandled) return;
  closedStdioHandled = true;
  installBrokenPipeHandlers([process.stdout]);
  installDiagnosticsPipeHandler(process.stderr);
}

/**
 * Attempt to execute `args` on the zero-`@omega/core` fast path.
 * Returns `true` if handled (setting `process.exitCode`), or `false` to fall back to `cli-main.js`.
 */
export async function tryRunFastCommand(args: readonly string[]): Promise<boolean> {
  handleClosedStdio();
  const command = args[0];
  if (command === undefined || asksInsteadOfRunning(args)) return false; // `omega logout --version` is cli-main's to answer
  const rest = args.slice(1);
  if (!onlyPrints(args)) await (await import("./chat/home-entries.js")).checkHomeBefore(args); const interactive = process.stdin.isTTY === true; if (!args.some((arg) => arg === "--help" || arg === "-h" || arg === "help")) (await import("./first-start.js")).noteFirstStart(process.env);

  const stderrProxy = {
    write(chunk: string): boolean {
      return process.stderr.write(redactFastStderr(chunk));
    }
  };

  // An OMEGA_PROFILE that is no profile name (profile-name.ts), before anything reads or writes the home.
  if (process.env.OMEGA_PROFILE !== undefined) {
    const { settleProfileName } = await import("./profile-name.js");
    if (!(await settleProfileName(args, process.env, stderrProxy))) {
      process.exitCode = 2;
      return true;
    }
  }

  if (
    (args.length === 1 && (command === "--help" || command === "-h" || command === "help")) ||
    (command === "auth" && rest[0]?.toLowerCase() === "status" && (rest.length === 1 || (rest.length === 2 && rest[1] === "--json")))
  ) {
    const { tryRunStartupFastPath } = await import("./startup-fast-path.js");
    const fastResult = tryRunStartupFastPath(args, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env
    });
    if (fastResult.handled) {
      process.exitCode = fastResult.exitCode;
      return true;
    }
    return false;
  }

  if (command === "theme") {
    hardenIntrinsicsFast();
    const { themeCliCommand } = await import("./chat/tui/themes.js");
    process.exitCode = await themeCliCommand(rest, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env
    });
    return true;
  }

  if (command === "migrate") {
    hardenIntrinsicsFast();
    const { migrateCommand } = await import("./migrate/index.js");
    process.exitCode = await migrateCommand(rest, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env,
      workspaceRoot: process.cwd()
    });
    return true;
  }

  if (command === "subscribe") {
    hardenIntrinsicsFast();
    await writeHostedHelpBanner(command, rest);
    const { subscribeCliCommand } = await import("./auth/index.js");
    process.exitCode = await subscribeCliCommand(rest, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env,
      isTty: interactive
    });
    return true;
  }

  if (command === "logout") {
    hardenIntrinsicsFast();
    const { gatewayLogoutCommand, shouldRouteLogoutToAuth } = await import("./gateway-cli-commands.js");
    if (shouldRouteLogoutToAuth(rest)) {
      return false;
    }
    process.exitCode = await gatewayLogoutCommand(rest, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env,
      isTty: interactive
    });
    return true;
  }

  if (command === "whoami") {
    hardenIntrinsicsFast();
    await writeHostedHelpBanner(command, rest);
    const { gatewayWhoamiCommand } = await import("./gateway-cli-commands.js");
    process.exitCode = await gatewayWhoamiCommand(rest, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env,
      isTty: interactive
    });
    return true;
  }

  if (command === "credits") {
    hardenIntrinsicsFast();
    await writeHostedHelpBanner(command, rest);
    const { gatewayCreditsCommand } = await import("./gateway-cli-commands.js");
    process.exitCode = await gatewayCreditsCommand(rest, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env,
      isTty: interactive
    });
    return true;
  }

  if (command === "auth") {
    const first = rest[0]?.toLowerCase();
    if (first === "list" || first === "providers" || first === "switch" || first === "remove" || first === "refresh") {
      hardenIntrinsicsFast();
      const { multiProviderAuthCommand } = await import("./auth/index.js");
      process.exitCode = await multiProviderAuthCommand(rest, {
        stdout: process.stdout,
        stderr: stderrProxy,
        env: process.env,
        isTty: interactive
      });
      return true;
    }
    return false;
  }

  if (command === "login") {
    hardenIntrinsicsFast();
    const { hasExplicitLoginProviderFlag, multiProviderLoginCommand } = await import("./auth/index.js");
    if (hasExplicitLoginProviderFlag(rest)) {
      process.exitCode = await multiProviderLoginCommand(rest, {
        stdout: process.stdout,
        stderr: stderrProxy,
        env: process.env,
        isTty: interactive
      });
      return true;
    }
    const { shouldRouteToGatewayLogin, gatewayLoginCommand } = await import("./gateway-cli-commands.js");
    if (shouldRouteToGatewayLogin(rest, process.env)) {
      process.exitCode = await gatewayLoginCommand(rest, {
        stdout: process.stdout,
        stderr: stderrProxy,
        env: process.env,
        isTty: interactive
      });
      return true;
    }
    return false;
  }

  if (command === "features" || command === "feature") {
    hardenIntrinsicsFast();
    const { featuresCommand } = await import("./features-command.js");
    process.exitCode = await featuresCommand(rest, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env,
      workspaceRoot: process.cwd()
    });
    return true;
  }

  if (command === "config") {
    hardenIntrinsicsFast();
    const { configCommand } = await import("./config-command.js");
    process.exitCode = await configCommand(rest, {
      stdout: process.stdout,
      stderr: stderrProxy,
      env: process.env,
      workspaceRoot: process.cwd()
    });
    return true;
  }

  if (command === "model" || command === "models") {
    const hasSubcommand = rest.some((arg) => !arg.startsWith("-"));
    if (!hasSubcommand && rest.some((arg) => arg === "--help" || arg === "-h") && !rest.includes("--json")) {
      hardenIntrinsicsFast();
      const [{ modelHelpText }, { wrapHelpText }, { familyHelpFilter }] = await Promise.all([
        import("./model-help.js"),
        import("./help-public.js"),
        import("./help-family-filter.js"),
      ]);
      const filter = familyHelpFilter(command);
      const raw = modelHelpText();
      process.stdout.write(wrapHelpText(filter !== undefined ? filter(raw) : raw));
      process.exitCode = 0;
      return true;
    }
    return false;
  }

  if (command === "chat") {
    if (rest.includes("--")) return false; // a prompt follows, which may spell any flag
    if (rest.some((arg) => arg === "--help" || arg === "-h") && !rest.includes("--json")) {
      hardenIntrinsicsFast();
      const { chatHelpText } = await import("./chat/help-text.js");
      process.stdout.write(chatHelpText());
      process.exitCode = 0;
      return true;
    }
    if (
      interactive &&
      process.stdout.isTTY === true &&
      !rest.includes("--classic") &&
      !rest.includes("--no-tui") &&
      !rest.includes("--json") &&
      !rest.includes("--events")
    ) {
      hardenIntrinsicsFast(); if (process.platform === "win32" && (await leavesFolderToTheQuestion(rest))) return false;
      await loopTurn(); const { shouldStepAsideForChatFastBoot } = await import("./user-data-migration-probe.js");
      if (shouldStepAsideForChatFastBoot(rest, process.env, process.cwd())) {
        return false;
      }
      await loopTurn(); const { loadWithProductionReact } = await import("./chat/tui/react-production-load.js");
      const { chatStart } = await import("./chat/tui/fast-boot-start.js");
      const start = await chatStart(rest);
      if (start.kind !== "screen") return start.kind === "refused";
      await loopTurn(); const { askBeforeFirstScreen } = await import("./chat/tui/background-question.js");
      const question = askBeforeFirstScreen(start.args); // the terminal answers while the chat loads
      try {
        const { tryRunFastChatTui } = await loadWithProductionReact(async () => {
          // Small parts come first. Between two of them the answer is read; from then on Ctrl-C ends a slow start at
          // once again.
          const packed = PACKED_SCREEN.filter((load) => typeof load === "function");
          for (const load of packed.length > 0 ? packed : FIRST_SCREEN_PARTS) {
            await load();
            await loopTurn();
          }
          return await import("./chat/tui/fast-boot.js");
        });
        return await tryRunFastChatTui(rest, { start });
      } finally {
        question?.giveUp(); // when the screen did not come
      }
    }
    return false;
  }

  return false;
}

/** In the installed program: the files of the first screen in portions, which bundle.mjs writes in place of these words (bundle-chat-parts.mjs). */
const PACKED_SCREEN: readonly (string | (() => Promise<unknown>))[] = ["omega-packed-screen"];
/** Modules that the first screen of the chat loads anyway, before Ink, which holds the event loop longest. */
const FIRST_SCREEN_PARTS: readonly (() => Promise<unknown>)[] = [
  () => import("./chat/tui/themes.js"),
  () => import("./chat-command/update-notice.js"),
  () => import("react"),
];

// Imported last (imports are hoisted) so the lines above keep the numbers the docs cite.
import { loopTurn } from "./loop-turn.js";
import { asksInsteadOfRunning } from "./typed-command.js";

/** On Windows, before the first screen: from here on Omega's own git waits for trust, and a folder that can lead to another computer is asked about. */
async function leavesFolderToTheQuestion(args: readonly string[]): Promise<boolean> {
  const [{ canLeadAway, chatBegins, isTrustedFolder }, { resolveChatWorkspaceFlag }] = await Promise.all([
    import("./chat/far-start.js"),
    import("./user-data-migration-probe.js"),
  ]);
  chatBegins();
  const folder = resolveChatWorkspaceFlag(args);
  return canLeadAway(folder) && !isTrustedFolder(folder);
}

/** `omega --help`, `omega help <page>` or `omega <command> --help`: checkHomeBefore looks at nothing for them, so it is not loaded. */
function onlyPrints(args: readonly string[]): boolean {
  const [command = ""] = args;
  return (
    /^(?:help|version|-h|-v|--help|--version)$/u.test(command) ||
    (args.length === 2 && command !== "--" && args[1] === "--help")
  );
}
