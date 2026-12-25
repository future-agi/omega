import {
  checkManagedModePolicy,
  evaluateManagedToolPolicy,
  loadManagedSettings,
} from "./managed-settings.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { PermissionProfile } from "./permission-profiles.js";

/** The tools a rule can name to have a person asked about a fetched page that is saved in the workspace. */
const PAGE_SAVING_TOOLS = ["web_fetch", "web_fetch_many", "file_write"] as const;

/**
 * Whether full access has already answered for saving a page `web_fetch` or `web_fetch_many` read. The save asks
 * outside the approval gate, from inside a call the gate let through, so the gate's full-access answer never reached
 * it and a session started with `--dangerously-allow-all-tools` waited on a card. The limits the gate keeps in full
 * access hold here too: admin settings that fail to load or lock the mode, and an `ask` or `deny` rule in the admin
 * settings or the permission profile. Then, and in every other mode, the save asks as before.
 */
export function fullAccessApprovesPageSave(input: {
  readonly path: string;
  readonly mode: ChatPermissionMode;
  readonly profile: PermissionProfile | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (input.mode !== "full-access") return false;
  const managed = loadManagedSettings(input.env);
  if (
    managed.failClosed === true ||
    !checkManagedModePolicy(managed.settings, "full-access").allowed
  )
    return false;
  return [managed.settings.tools, input.profile?.tools].every((policy) =>
    PAGE_SAVING_TOOLS.every((tool) => {
      const { decision } = evaluateManagedToolPolicy(
        policy,
        tool,
        tool === "file_write" ? input.path : undefined,
      );
      return decision !== "ask" && decision !== "deny";
    }),
  );
}
