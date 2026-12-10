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
  "stack"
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

const SECRET_SPAN_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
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

/**
 * Attempt to execute `args` on the zero-`@omega/core` fast path.
 * Returns `true` if handled (setting `process.exitCode`), or `false` to fall back to `cli-main.js`.
 */
export async function tryRunFastCommand(args: readonly string[]): Promise<boolean> {
  const command = args[0];
  if (command === undefined) return false;
  const rest = args.slice(1);
  const interactive = process.stdin.isTTY === true;

  const stderrProxy = {
    write(chunk: string): boolean {
      return process.stderr.write(redactFastStderr(chunk));
    }
  };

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
    const { gatewayLogoutCommand } = await import("./gateway-cli-commands.js");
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

  return false;
}
