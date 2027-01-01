/**
 * The company's managed settings for the agent of an editor (`omega acp`): its tool rules and the modes it permits, asked
 * before every tool call, as the terminal chat asks them. The server in @omega/agent-server only knows that such settings
 * exist; without this it lets the agent read and nothing else.
 */
import type { OmegaAcpBackendOptions } from "@omega/agent-server/acp";
import { checkManagedModePolicy, loadManagedSettings } from "./chat/managed-settings.js";
import { commandsOfCall, ruleOnCall } from "./chat/tool-rule-commands.js";

type ToolPolicy = NonNullable<OmegaAcpBackendOptions["toolPolicy"]>;

/** The tools of the editor agent that change something. */
const CHANGES = new Set(["file_write", "edit_file", "file_delete", "shell"]);

export function managedAcpToolPolicy(
  env: Readonly<Record<string, string | undefined>>,
): ToolPolicy {
  return async ({ toolName, arguments: args, cwd, mode }) => {
    // Read anew for each call: a rule written while the editor is open holds from the next one.
    const { failClosed, errors, settings } = loadManagedSettings(env as NodeJS.ProcessEnv);
    if (failClosed === true)
      return {
        decision: "deny",
        reason: `Managed settings failed closed (${errors.join("; ") || "unreadable or malformed admin file"}).`,
      };
    const call = { toolName, arguments: args };
    const commands = await commandsOfCall(call, [settings.tools], {}, cwd);
    const rule = ruleOnCall(settings.tools, { ...call, root: cwd }, commands);
    if (rule.decision === "deny")
      return { decision: "deny", reason: `Blocked by managed settings: ${rule.reason}` };
    if (!CHANGES.has(toolName) || mode === "read-only")
      return { decision: rule.decision === "ask" ? "ask" : "allow" };
    if (toolName === "shell" && settings.sandbox !== undefined)
      return {
        decision: "deny",
        reason:
          "The managed settings of this computer have sandbox rules for commands, which the editor agent cannot apply. Use omega chat.",
      };
    if (checkManagedModePolicy(settings, mode).allowed)
      return { decision: rule.decision === "ask" ? "ask" : "allow" };
    // As in the terminal chat: a mode that is not permitted counts as the one that asks, and else as Plan.
    const asks = checkManagedModePolicy(settings, "default");
    return asks.allowed
      ? { decision: "ask" }
      : { decision: "deny", reason: `Blocked by managed settings: ${asks.reason}` };
  };
}
