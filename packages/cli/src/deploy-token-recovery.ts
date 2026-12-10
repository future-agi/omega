import path from "node:path";
import type { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import { legacyTokenMigrationNote } from "./deploy-legacy-token.js";
import { readControlPlaneToken } from "./deploy-connection-output.js";
import { environmentCredential } from "./store-environment.js";

type TokenStore = ReturnType<typeof controlPlaneTokenStore>;
interface SelectedLegacy { readonly file: string; readonly id: string; readonly token: string }

/**
 * A deployment access token need not authorize workspace management. When --token-file explicitly
 * selects a legacy candidate, a separate OMEGA_CONTROL_PLANE_TOKEN (if set) authenticates the
 * management request and only the selected file is adopted. Other files retain explicit-file
 * bearer precedence, including over a malformed environment value. Without separate management
 * auth, the existing explicit-file bearer route remains available to servers that accept it.
 */
export function controlPlaneCommandCredentials(store: TokenStore, file: string | undefined, env: NodeJS.ProcessEnv): { token: string; authenticationFile: string | undefined; selected?: SelectedLegacy } {
  const candidate = file === undefined ? null : store.selectedLegacyFile(file);
  const selectedToken = readControlPlaneToken(file, env);
  if (candidate === null) return { token: selectedToken, authenticationFile: file };
  const management = environmentCredential(env, "OMEGA_CONTROL_PLANE_TOKEN");
  return { token: management ?? selectedToken, authenticationFile: management === undefined ? file : undefined, selected: { ...candidate, token: selectedToken } };
}

interface Recovery {
  readonly tokenFile: string | null;
  readonly legacyTokenCandidate?: string;
  readonly note: string;
}

/**
 * Recovery is metadata, not the remote operation's result. Never throw after remote success (or
 * replace the original remote error). No unselected legacy bytes are read. Adoption reuses the
 * already-read, explicitly selected bytes only after a same-origin authenticated successful
 * operation and matching returned deployment identity; an unrelated management file is not an
 * access credential. The create-only issued-token path takes precedence at the caller.
 */
export function completedControlPlaneTokenRecovery(
  store: TokenStore, id: string, selected?: SelectedLegacy, verified = selected === undefined
): Recovery {
  if (!verified) return { tokenFile: null, note: " Returned deployment identity did not match the requested deployment; no stored credential was associated or adopted." };
  let candidate: string | null = null;
  try {
    const bound = store.existingFile(id);
    if (bound !== null) return { tokenFile: bound, note: "" };
    candidate = store.legacyTokenCandidate(id);
    if (candidate === null) return { tokenFile: null, note: "" };
    if (selected !== undefined && selected.id === id && path.resolve(selected.file) === candidate) {
      const adopted = store.adopt(selected.token, id);
      return { tokenFile: adopted, note: " Explicit legacy selection resolved to origin-v1 after a successful authenticated operation at the selected origin. The earlier file is unchanged; an existing origin-v1 credential is never replaced by adoption." };
    }
    return { tokenFile: null, legacyTokenCandidate: candidate, note: legacyTokenMigrationNote(candidate, store.file(id)) };
  } catch {
    // Do not echo filesystem errors: they may contain caller-selected data. Remote status is final.
    return { tokenFile: null, ...(candidate === null ? {} : { legacyTokenCandidate: candidate }),
      note: (candidate === null ? "" : legacyTokenMigrationNote(candidate, "")) +
        " Local token recovery could not be completed. The remote operation's result is unchanged; verify the local token paths and retry explicit recovery if needed." };
  }
}

export function controlPlaneRecoveryFailureNote(store: TokenStore, id: string): string | undefined {
  const recovery = completedControlPlaneTokenRecovery(store, id);
  if (recovery.tokenFile !== null) return `Existing deployment access token file ${recovery.tokenFile} was not changed.`;
  if (recovery.legacyTokenCandidate !== undefined) return `Legacy deployment token candidate ${recovery.legacyTokenCandidate}.` + recovery.note;
  return recovery.note === "" ? undefined : recovery.note.trim();
}
