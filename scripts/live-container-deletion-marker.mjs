#!/usr/bin/env node
/**
 * Prints the dedicated-uid workspace-deletion marker the live container tests need. CI writes it, as
 * root, to a root-owned, non-writable file outside the workspace base. The container provider refuses
 * an empty marker and one that is not this JSON, so the gated live groups would fail without it.
 *
 *   node scripts/live-container-deletion-marker.mjs --base <dir> --uid <n>
 *
 * The base is printed canonical (symlinks resolved): the provider compares it with the realpath of
 * the directory it is given. Exit codes: 0 printed; 2 bad arguments or a base that does not exist.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Must equal WORKSPACE_DELETION_PROTOCOL in packages/core/src/harness-os/sandbox-docker/workspace-fs.ts. */
export const WORKSPACE_DELETION_PROTOCOL = "omega-container-workspace-deletion/v1";

/**
 * @param {{ baseDir: string, uid: number }} input
 * @returns {{ protocol: string, expectedUid: number, baseDir: string }}
 */
export function deletionMarker({ baseDir, uid }) {
  if (!Number.isSafeInteger(uid) || uid <= 0) {
    throw new Error(`uid must be a positive integer, got ${uid}`);
  }
  return { protocol: WORKSPACE_DELETION_PROTOCOL, expectedUid: uid, baseDir: realpathSync(baseDir) };
}

function main(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const baseDir = value("--base");
  const uid = Number(value("--uid"));
  if (baseDir === undefined) {
    console.error("usage: node scripts/live-container-deletion-marker.mjs --base <dir> --uid <n>");
    return 2;
  }
  try {
    process.stdout.write(`${JSON.stringify(deletionMarker({ baseDir, uid }))}\n`);
    return 0;
  } catch (error) {
    console.error(`live-container-deletion-marker: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
