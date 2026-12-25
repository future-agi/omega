/**
 * operator-apex.ts — Live `/apex [on|off|status]` operator toggle for `omega chat` & TUI.
 */

export interface ChatApexCommandResult {
  readonly handled: boolean;
  readonly enabled: boolean;
  readonly text: string;
  readonly json?: { readonly ok: boolean; readonly apex: boolean; readonly surface: string };
}

/** True when Omega-Apex mode is currently active in the given environment. */
export function isChatApexEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const surface = (env["OMEGA_CHAT_TOOL_SURFACE"] ?? env["OMEGA_TOOL_SURFACE"] ?? "")
    .trim()
    .toLowerCase();
  const falsifier = (env["OMEGA_APEX_FALSIFIER"] ?? "").trim().toLowerCase();
  return surface === "apex" || falsifier === "1" || falsifier === "true" || falsifier === "on";
}

/** Mutate the active session environment to enable or disable Omega-Apex mode. */
export function applyChatApexSetting(
  env: Record<string, string | undefined>,
  enabled: boolean,
): void {
  if (enabled) {
    env["OMEGA_CHAT_TOOL_SURFACE"] = "apex";
    env["OMEGA_APEX_FALSIFIER"] = "1";
    env["OMEGA_APEX_PRUNER"] = "1";
    env["OMEGA_APEX_STAGNATION_PIVOT"] = "1";
    env["OMEGA_PREMATURE_STOP_GUARD"] = "1";
  } else {
    if ((env["OMEGA_CHAT_TOOL_SURFACE"] ?? "").trim().toLowerCase() === "apex") {
      delete env["OMEGA_CHAT_TOOL_SURFACE"];
    }
    env["OMEGA_APEX_FALSIFIER"] = "0";
    env["OMEGA_PREMATURE_STOP_GUARD"] = "0";
  }
}

/** Handle `/apex [on|off|status] [--json]` in line-mode chat or the TUI controller. */
export function handleChatApexSlashCommand(
  line: string,
  env: Record<string, string | undefined> = process.env,
): ChatApexCommandResult {
  const tokens = line.trim().split(/\s+/u).filter(Boolean);
  if ((tokens[0] ?? "").toLowerCase() !== "/apex") {
    return { handled: false, enabled: isChatApexEnabled(env), text: "" };
  }
  const args = tokens.slice(1).filter((t) => t !== "--json");
  const wantJson = tokens.includes("--json");
  const sub = (args[0] ?? "status").toLowerCase();

  if (args.length > 1 || (sub !== "on" && sub !== "off" && sub !== "status")) {
    const enabled = isChatApexEnabled(env);
    const msg = `Usage: /apex [on|off|status] (got ${JSON.stringify(args.join(" "))}).`;
    return {
      handled: true,
      enabled,
      text: wantJson ? JSON.stringify({ ok: false, error: msg, apex: enabled }) : msg,
      json: { ok: false, apex: enabled, surface: env["OMEGA_CHAT_TOOL_SURFACE"] ?? "default" },
    };
  }

  if (sub === "on") {
    applyChatApexSetting(env, true);
    const msg =
      "Apex mode ON — full workspace toolbelt, stepwise pruner, stagnation pivot, premature-stop guard, and fresh-context adversarial falsifier enabled.";
    return {
      handled: true,
      enabled: true,
      text: wantJson ? JSON.stringify({ ok: true, apex: true, surface: "apex" }) : msg,
      json: { ok: true, apex: true, surface: "apex" },
    };
  }

  if (sub === "off") {
    applyChatApexSetting(env, false);
    const msg =
      "Apex mode OFF — fresh-context adversarial falsifier and premature-stop guard disabled.";
    return {
      handled: true,
      enabled: false,
      text: wantJson
        ? JSON.stringify({
            ok: true,
            apex: false,
            surface: env["OMEGA_CHAT_TOOL_SURFACE"] ?? "default",
          })
        : msg,
      json: { ok: true, apex: false, surface: env["OMEGA_CHAT_TOOL_SURFACE"] ?? "default" },
    };
  }

  const enabled = isChatApexEnabled(env);
  const msg = enabled
    ? "Apex mode is ON (fresh-context adversarial falsifier, stepwise pruner, stagnation pivot, premature-stop guard). Use /apex off to disable."
    : "Apex mode is OFF (safe-by-default pruner/stagnation active on long runs). Use /apex on to enable full adversarial verification.";
  return {
    handled: true,
    enabled,
    text: wantJson
      ? JSON.stringify({
          ok: true,
          apex: enabled,
          surface: env["OMEGA_CHAT_TOOL_SURFACE"] ?? "default",
        })
      : msg,
    json: { ok: true, apex: enabled, surface: env["OMEGA_CHAT_TOOL_SURFACE"] ?? "default" },
  };
}
