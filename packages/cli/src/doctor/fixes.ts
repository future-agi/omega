/**
 * `omega doctor --fix` repairs — the actual side effects, kept out of the pure checks. Every fix is SAFE:
 * it backs up an existing file (`.bak`) before writing, or creates a project override when absent.
 *
 * No fix descriptor carries a model id. A default model is not saved, so a newer default applies later; where one
 * has to be (savesDefaultModel), it comes from `VENDOR_PROFILES` (via `vendorDefaultModel`) at write time.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { vendorDefaultModel } from "./checks.js";

export interface FixOutcome {
  readonly ok: boolean;
  readonly error?: string;
  /** The model id written (the vendor's CURRENT default), for a truthful receipt; absent when none was. */
  readonly model?: string;
  /** Only present when an existing config was backed up. */
  readonly backupPath?: string;
}

/**
 * Repair the echo-trap: point `chat.config.json`'s `backend` at the connected vendor and take its `model` out, so
 * chat uses the vendor's default; `user`, the person's own settings, can need it saved (savesDefaultModel). Backs up the
 * exact prior content to `<path>.bak` first when the file exists. Preserves all other config keys.
 * An absent project config gets a new override; the caller never passes the user config path.
 *
 * The keys land in the SAME section the chat loader reads (`pickChatConfig` prefers a nested `chat`
 * object over top-level keys), so the "✓ fixed" receipt describes a repair chat actually launches
 * with — never top-level keys a nested-shape loader ignores.
 */
export function applyChatBackendFix(configPath: string, vendor: string, user: ChatConfig = {}): FixOutcome {
  const model = vendorDefaultModel(vendor);
  if (model === undefined) {
    return { ok: false, error: `no current default model is known for vendor "${vendor}" — nothing safe to write` };
  }
  try {
    const existed = existsSync(configPath);
    const raw = existed ? readTextFileSync(configPath) : "{}";
    const config = JSON.parse(raw) as Record<string, unknown>;
    mkdirSync(path.dirname(configPath), { recursive: true });
    const backupPath = existed ? `${configPath}.bak` : undefined;
    if (backupPath !== undefined) {
      writeFileSync(backupPath, raw); // reversible: the exact prior content
    }
    const target = config.chat !== undefined && config.chat !== null && typeof config.chat === "object" && !Array.isArray(config.chat)
      ? config.chat as Record<string, unknown>
      : config;
    target.backend = vendor; delete target.model;
    const saved = savesDefaultModel(user, config, vendor); if (saved) target.model = model;
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    return { ok: true, ...(saved ? { model } : {}), ...(backupPath !== undefined ? { backupPath } : {}) };
  } catch (error) {
    return { ok: false, error: maskCaughtErrorText(error, jsonReadErrorText(error)) };
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js"; import { jsonReadErrorText } from "../json-read-error.js";
import { pickChatConfig, userConfigBeside, type ChatConfig } from "../chat/config.js"; import { chatProviderBackendId } from "../chat/provider-catalog.js";

/**
 * Whether the repaired project file, which names no model yet, needs the default one. A model in the person's own
 * settings applies beside it: one they set for this vendor stays in use, but `echo` or another vendor's would break the repair.
 */
function savesDefaultModel(user: ChatConfig, repaired: Record<string, unknown>, vendor: string): boolean {
  const { backend, model } = userConfigBeside(user, pickChatConfig(repaired), repaired);
  if (model === undefined) return false;
  return model === "echo" || backend === undefined || chatProviderBackendId(backend) !== chatProviderBackendId(vendor);
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readTextFileSync } from "../json-file.js";
