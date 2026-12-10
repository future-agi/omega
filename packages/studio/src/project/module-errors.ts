// Import failures as named load errors. A package the module imports but the project has not installed
// becomes one `missing_dependency` error that names the package and says how to install it, rather than a
// resolver stack trace.

import path from "node:path";
import type { StudioEntryLoadError } from "@omega/studio-protocol";

const OMEGA_CORE_PACKAGES = new Set(["@future-agi/omega-core", "@omega/core"]);

export function importLoadError(error: unknown, entry: { readonly id: string; readonly module: string; readonly root: string }): StudioEntryLoadError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
    const pkg = message.match(/Cannot find package '([^']+)'/)?.[1];
    if (pkg !== undefined) {
      const hint = OMEGA_CORE_PACKAGES.has(pkg)
        ? `Install it (for example \`pnpm add ${pkg}\` or \`npm install ${pkg}\`), or in an Omega source checkout scaffold with \`omega init\` (or link \`@omega/core\` to the checkout's \`packages/core\`), then restart omega dev.`
        : `Install it (for example \`pnpm add ${pkg}\` or \`npm install ${pkg}\`), then restart omega dev.`;
      return {
        code: "missing_dependency",
        message: `Entry "${entry.id}" needs the package "${pkg}", which is not installed in this project (imported from ${entry.module}).`,
        hint
      };
    }
    const file = message.match(/Cannot find module '([^']+)'/)?.[1];
    if (file !== undefined) {
      const shown = path.isAbsolute(file) ? `./${path.relative(entry.root, file).split(path.sep).join("/")}` : file;
      return {
        code: "module_failed",
        message: `Entry "${entry.id}": ${entry.module} imports ${shown}, which does not exist.`,
        hint: "Fix the import path in that module."
      };
    }
  }
  const firstLine = message.split("\n")[0] ?? message;
  return {
    code: "module_failed",
    message: `Entry "${entry.id}": importing ${entry.module} failed: ${error instanceof Error ? `${error.name}: ` : ""}${firstLine}`,
    hint: null
  };
}
