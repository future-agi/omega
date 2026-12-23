/**
 * Resets of Omega's features, and their undo from the config history. Apart from feature-catalog.ts because the history
 * is written under a lock of `@omega/core`, which listing and setting a feature start without.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  appendConfigHistory,
  loadConfigHistory,
  restoreConfigHistoryFiles,
  type ConfigHistoryFileSnapshot,
  type ConfigHistoryValueSnapshot,
} from "../chat/config-forensics.js";
import { directoryTrustAllowsRelaxations } from "../chat/directory-trust.js";
import { connectHomeDir } from "../connect/store.js";
import { ownField } from "../own-fields.js";
import {
  OMEGA_FEATURES,
  getFeature,
  prefsFilePath,
  projectConfigPath,
  readJsonObject,
  readJsonStrictForWrite,
  readNestedKey,
  resolveFeatureDefinition,
  unwrapChatSection,
  userConfigPath,
  writeJsonAtomically,
  writeNestedKey,
  type FeatureDefinition,
  type FeatureErrorResult,
  type FeatureIoOptions,
  type FeatureResetResult,
  type FeatureScope,
  type FeatureSetResult,
  type FeatureSnapshot,
  type FeatureUndoResult,
} from "./feature-catalog.js";

function historyValue(raw: Record<string, unknown>, key: string): ConfigHistoryValueSnapshot {
  const value = readNestedKey(raw, key);
  return value === undefined ? { key, exists: false } : { key, exists: true, value };
}

function featureHistorySnapshot(
  file: string,
  defs: readonly FeatureDefinition[],
  prefsFile: boolean,
): ConfigHistoryFileSnapshot {
  if (!existsSync(file)) return { path: file, exists: false, values: [] };
  const raw = readJsonStrictForWrite(file);
  const hasChatWrapper =
    raw.chat !== undefined &&
    raw.chat !== null &&
    typeof raw.chat === "object" &&
    !Array.isArray(raw.chat);
  const values: ConfigHistoryValueSnapshot[] = [];
  for (const def of defs) {
    if (prefsFile && def.storage === "tui-prefs") {
      values.push(historyValue(raw, def.configPath));
    } else if (!prefsFile && def.storage === "chat-config") {
      const prefix = hasChatWrapper ? "chat." : "";
      values.push(historyValue(raw, `${prefix}${def.configPath}`));
      if (def.key === "memory") values.push(historyValue(raw, `${prefix}learning`));
    }
  }
  return { path: file, exists: true, values };
}

/** Reset one feature, or every feature, back to its built-in default. */
export function resetFeatures(
  keyOrAll: string,
  options: FeatureIoOptions & { readonly scope?: FeatureScope } = {},
): FeatureResetResult | FeatureErrorResult {
  const all = keyOrAll.trim().toLowerCase() === "all";
  let defs: readonly FeatureDefinition[] | undefined = all
    ? OMEGA_FEATURES
    : (() => {
        const def = resolveFeatureDefinition(keyOrAll);
        return def === undefined ? undefined : [def];
      })();
  if (defs === undefined) {
    return {
      ok: false,
      reason: `Unknown feature "${keyOrAll}". Known features: ${OMEGA_FEATURES.map((f) => f.key).join(", ")}.`,
    };
  }

  const env = options.env ?? process.env;
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const requestedScope = ownField(options, "scope");
  const files = new Set<string>();
  const untouched =
    all && requestedScope === "project" ? defs.filter((def) => def.storage === "tui-prefs") : [];
  defs = defs.filter((def) => !untouched.includes(def));
  for (const def of defs) {
    if (def.storage === "tui-prefs") {
      files.add(prefsFilePath(env));
      continue;
    }
    if (requestedScope === undefined || requestedScope === "project")
      files.add(projectConfigPath(workspaceRoot));
    if (requestedScope === undefined || requestedScope === "global") files.add(userConfigPath(env));
  }

  const prefsPath = prefsFilePath(env);
  const snapshots: ConfigHistoryFileSnapshot[] = [...files].map((file) =>
    featureHistorySnapshot(file, defs, file === prefsPath),
  );
  const recorded = appendConfigHistory(workspaceRoot, {
    actor: "feature-reset",
    summary: `reset ${all ? "all features" : defs.map((def) => def.key).join(", ")}`,
    keys: defs.map((def) => def.key),
    before: snapshots,
  });
  if (
    recorded !== undefined &&
    snapshots.some(
      (snapshot) => snapshot.exists && snapshot.path !== projectConfigPath(workspaceRoot),
    )
  ) {
    recordResetReceipt(env, recorded.hash);
  }

  const rawByFile = new Map(
    snapshots
      .filter((snapshot) => snapshot.exists)
      .map((snapshot) => [snapshot.path, readJsonStrictForWrite(snapshot.path)]),
  );
  for (const def of defs) {
    const targets =
      def.storage === "tui-prefs"
        ? [prefsFilePath(env)]
        : requestedScope === undefined
          ? [projectConfigPath(workspaceRoot), userConfigPath(env)]
          : [requestedScope === "project" ? projectConfigPath(workspaceRoot) : userConfigPath(env)];
    for (const file of targets) {
      const raw = rawByFile.get(file);
      if (raw === undefined) continue;
      const target = def.storage === "tui-prefs" ? raw : unwrapChatSection(raw);
      writeNestedKey(target, def.configPath, undefined);
      if (def.key === "memory" && def.storage === "chat-config")
        writeNestedKey(target, "learning", undefined);
    }
  }
  for (const [file, raw] of rawByFile) writeJsonAtomically(file, raw);

  return {
    ok: true,
    features: defs
      .map((def) => getFeature(def.key, options)!)
      .filter((feature): feature is FeatureSnapshot => feature !== undefined),
    files: [...files],
    ...(untouched.length > 0 ? { perUser: untouched.map((def) => def.key) } : {}),
  };
}

export function resetFeature(
  keyOrAlias: string,
  options: FeatureIoOptions & { readonly scope?: FeatureScope } = {},
): FeatureSetResult | FeatureErrorResult {
  const result = resetFeatures(keyOrAlias, options);
  if (!result.ok) return result;
  const feature = result.features[0];
  if (feature === undefined) return { ok: false, reason: `Unknown feature "${keyOrAlias}".` };
  return { ok: true, feature, file: result.files[0] ?? feature.storageFile };
}

/** Hashes of the feature resets made on this machine that touched settings outside the workspace. */
function resetReceiptsPath(env: Readonly<Record<string, string | undefined>>): string {
  return path.join(connectHomeDir(env as NodeJS.ProcessEnv), "feature-reset-receipts.json");
}

function readResetReceipts(env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const hashes = ownField(readJsonObject(resetReceiptsPath(env)), "hashes");
  return Array.isArray(hashes)
    ? hashes.filter((hash): hash is string => typeof hash === "string")
    : [];
}

function recordResetReceipt(env: Readonly<Record<string, string | undefined>>, hash: string): void {
  try {
    writeJsonAtomically(resetReceiptsPath(env), {
      hashes: [...readResetReceipts(env).filter((known) => known !== hash), hash].slice(-100),
    });
  } catch {
    // Without the receipt the reset still happened; only its undo of user settings is refused.
  }
}

/** The config keys a reset of `featureKeys` could have changed in one file; undefined for an unknown feature. */
function resetKeysFor(featureKeys: readonly string[], prefsFile: boolean): Set<string> | undefined {
  const keys = new Set<string>();
  for (const featureKey of featureKeys) {
    const def = resolveFeatureDefinition(featureKey);
    if (def === undefined) return undefined;
    if (prefsFile) {
      if (def.storage === "tui-prefs") keys.add(def.configPath);
      continue;
    }
    if (def.storage !== "chat-config") continue;
    for (const key of def.key === "memory" ? [def.configPath, "learning"] : [def.configPath]) {
      keys.add(key);
      keys.add(`chat.${key}`);
    }
  }
  return keys;
}

/** Restore the most recent feature reset from the hash-chained config history. */
export function undoFeatureReset(
  options: FeatureIoOptions = {},
): FeatureUndoResult | FeatureErrorResult {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const loaded = loadConfigHistory(workspaceRoot);
  if (!loaded.chainOk) {
    return {
      ok: false,
      reason: "Nothing was undone: the config history in this workspace does not verify.",
    };
  }
  const history = loaded.entries;
  let resetIndex = -1;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (history[index]!.actor === "feature-reset" && history[index]!.before !== undefined) {
      resetIndex = index;
      break;
    }
  }
  if (resetIndex < 0)
    return { ok: false, reason: "Nothing to undo: no reversible feature reset was recorded." };
  const entry = history[resetIndex]!;
  if (history.slice(resetIndex + 1).some((candidate) => candidate.actor === "feature-undo")) {
    return { ok: false, reason: "Nothing to undo: the latest feature reset is already undone." };
  }
  const env = options.env ?? process.env;
  const projectPath = projectConfigPath(workspaceRoot);
  const prefsPath = prefsFilePath(env);
  const allowed = new Set([userConfigPath(env), projectPath, prefsPath]);
  // The history lives in the workspace, so a cloned repo can ship one. Only the reset's own feature
  // keys may come back, and settings outside the workspace come back only in a trusted directory.
  for (const snapshot of entry.before!) {
    const keys = resetKeysFor(entry.keys, snapshot.path === prefsPath);
    if (keys === undefined || snapshot.values.some((value) => !keys.has(value.key))) {
      return {
        ok: false,
        reason:
          "Nothing was undone: the recorded reset names settings a feature reset never changes.",
      };
    }
  }
  const outsideWorkspace = entry.before!.some(
    (snapshot) => snapshot.exists && snapshot.path !== projectPath,
  );
  // The history's own hash chain is unkeyed, so a planted entry verifies too. Values go back into user
  // settings only for a reset this machine recorded in the Omega home.
  if (outsideWorkspace && !readResetReceipts(env).includes(entry.hash)) {
    return {
      ok: false,
      reason:
        "Nothing was undone: this reset was not made on this machine, so it may not write your user settings.",
    };
  }
  if (
    outsideWorkspace &&
    !directoryTrustAllowsRelaxations({ workspaceRoot, env: env as NodeJS.ProcessEnv })
  ) {
    return {
      ok: false,
      reason:
        "Nothing was undone: this reset restores user settings from this workspace's history; trust the directory first.",
    };
  }
  if (!restoreConfigHistoryFiles(entry.before!, allowed)) {
    return {
      ok: false,
      reason: "Could not restore the files captured by the latest feature reset.",
    };
  }
  appendConfigHistory(workspaceRoot, {
    actor: "feature-undo",
    summary: `undo reset #${entry.id}`,
    keys: entry.keys,
  });
  return {
    ok: true,
    keys: entry.keys,
    files: entry.before!.map((snapshot) => snapshot.path),
    entryId: entry.id,
  };
}
