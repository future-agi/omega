/** Which permission mode is in force when the managed settings forbid some: the approval gate and the screen both ask here. */
import {
  checkManagedModePolicy,
  loadManagedSettings,
  type ManagedSettings,
} from "./managed-settings.js";
import { CHAT_PERMISSION_CYCLE, type ChatPermissionMode } from "./operator-state.js";

/** The mode the approval gate works in when `asked` was chosen. */
export function modeInForce(
  settings: ManagedSettings,
  asked: ChatPermissionMode,
): ChatPermissionMode {
  if (checkManagedModePolicy(settings, asked).allowed) return asked;
  return checkManagedModePolicy(settings, "default").allowed ? "default" : "plan";
}

/** The next mode for Shift+Tab. A forbidden one is stepped over; with nothing else to step to, the mode stays. */
export function nextPermittedMode(
  settings: ManagedSettings,
  current: ChatPermissionMode,
): ChatPermissionMode {
  const at = CHAT_PERMISSION_CYCLE.indexOf(current); // -1 for full access: it is not in the cycle, so the first mode comes next
  const order = [...CHAT_PERMISSION_CYCLE.slice(at + 1), ...CHAT_PERMISSION_CYCLE.slice(0, at + 1)];
  return (
    order.find((mode) => checkManagedModePolicy(settings, mode).allowed) ??
    modeInForce(settings, current)
  );
}

/** Why the managed settings of this computer forbid `mode` now, or undefined when it may be chosen. */
export function modeRefusal(env: NodeJS.ProcessEnv, mode: ChatPermissionMode): string | undefined {
  const check = checkManagedModePolicy(loadManagedSettings(env).settings, mode);
  return check.allowed ? undefined : check.reason;
}
