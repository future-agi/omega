// G1/tsx compatibility controls on B2: explicit preloads now assert exact launch refusals.
// The enum-positive and tsx-remapping obligations remain unchanged and unresolved under L06's
// native-only loader; do not skip them or report native-stripping parity from their failures.
// Requires the ordinary bundled worker. Missing builds/early exits are setup failures, not RED. Non-certifying.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const fixture = fileURLToPath(new URL("./project-core-studio-tsx.fixture.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const cases: readonly string[] = [
  // Studio's own pair with omega init's tsconfig (no paths, baseUrl, allowJs or extends): the entry loads and its core is registered.
  "published-copy-studio-tsx",
  "pnpm-studio-tsx",
  // A user's --import is refused before fork: worker NODE_OPTIONS or the actual CLI startup profile for parent flags.
  "user-import-node-options",
  "user-import-parent-execargv",
  // Studio's pair naming a tsx other than the one the project resolves, or two pairs, or the one-token spelling.
  "other-tsx-copy",
  "two-studio-pairs",
  "import-equals-form",
  // tsx could remap the core specifier: tsconfig paths, a tsconfig named by TSX_TSCONFIG_PATH, an extends chain, or a
  // tsconfig JSON cannot parse (tsx reads JSONC; G1 fails closed rather than guess).
  "tsconfig-paths-core",
  "tsx-tsconfig-path-env",
  "tsconfig-extends",
  "tsconfig-comment",
  // File-URL remapping and configs hidden above a nearer clean project config.
  "allowjs-refused",
  "ancestor-paths-refused",
  // Separate the cwd config, entry-only config and unreadable/non-regular config branches.
  "baseurl-only-refused",
  "entry-dir-remap-refused",
  "dangling-tsconfig-link-refused",
  "tsconfig-directory-refused",
  // Any TSX_ name at startup, not just TSX_TSCONFIG_PATH.
  "other-tsx-env-refused"
];

// Skipped, with its reason, since ledger L06 (main 11-05): B2's launch never forwards a loader preload, so G1's Studio-tsx
// admission (kept in module-scope.ts as defense, main ruling) cannot be reached by a worker; B2's launch policy refuses every
// --import before G1 runs (caller-guard tests cover that). Re-enable if Studio's own tsx loader returns (c2.7 item).
describe.skip("project-core Studio tsx loader admission (skip: unreachable under ledger L06; G1 tsx admission kept as defense)", () => {
  for (const name of cases) {
    it(name, async () => {
      // Full ancestor checks must not inherit the checkout's own tsconfig (which uses extends).
      const directory = await mkdtemp(path.join(tmpdir(), ".g1-studio-tsx-"));
      directories.push(directory);
      const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), {
        PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory,
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
      });
      // A FAIL verdict exits 1; keep its value-free JSON line so the diff names the fixture's code and phase.
      const { stdout } = await run(process.execPath, [fixture, name, directory], {
        cwd: directory, env, timeout: 90_000, maxBuffer: 1024 * 1024
      }).catch((error: { readonly stdout?: unknown }) => ({ stdout: typeof error.stdout === "string" ? error.stdout : "" }));
      expect(JSON.parse(stdout.trim())).toEqual({
        case: name, status: "PASS", kind: "local-studio-tsx-worker-control", certifying: false
      });
    }, 95_000);
  }
});
