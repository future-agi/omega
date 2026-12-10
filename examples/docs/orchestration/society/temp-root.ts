// A fresh temporary directory for the governed-process examples. It is resolved to its real path,
// because the local sandbox refuses a base directory reached through a symlink (on macOS, /tmp is
// one), and it holds an empty `sandboxes` folder for `sandboxOptions.baseDir`.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tempRoot(prefix = "omega-harness-"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  mkdirSync(join(root, "sandboxes"));
  return root;
}
