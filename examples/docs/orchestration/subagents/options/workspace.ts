// A fresh workspace for the subagent option examples: a real temporary directory (the local
// sandbox refuses a root reached through a symlink, and on macOS /tmp is one) and a sandbox over it
// that passes no host environment to the worker.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-subagent-options-")));
  mkdirSync(join(root, "repo"));
  return { root, sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: false }) };
}

/** A Node one-liner, run as the worker: `node -e <script>`. */
export const node = (script: string) => ({ command: process.execPath, args: ["-e", script] });
