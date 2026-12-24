/**
 * LOCAL-AGENT IMPORT — the injectable, read-only filesystem port every scanner/reader shares.
 *
 * WHY a port: the scan runs on a first-run onboarding path and touches OTHER tools' config trees. It
 * must (a) never throw (a permission error or an odd filesystem can't be allowed to crash onboarding),
 * (b) be trivially unit-testable, and (c) be provably read-only. This port exposes only read
 * operations and every one swallows errors into a safe empty result, mirroring the discipline in
 * `chat/world-import-adapters.ts` (`WorldImportFs`) and `chat/reusable-login.ts` (existence-only
 * stat). Tests inject a real `os.tmpdir()` tree through {@link nodeScanFs} (proving the shipped path)
 * or a fixture map through {@link fixtureScanFs} (pure, no disk).
 *
 * There is deliberately NO write/append/mkdir/rename here: this module cannot mutate a foreign tool's
 * files even by accident.
 */
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

export interface ScanFs {
  /** File contents (utf8), or undefined when missing/unreadable/not a file. */
  readFile(filePath: string): string | undefined;
  /** Directory entry names, or [] when missing/unreadable/not a directory. */
  readDir(dirPath: string): readonly string[];
  /** True when the path is a regular file (any size). */
  isFile(filePath: string): boolean;
  /** True when the path is a NON-EMPTY regular file — the "a login store exists" test from reusable-login. */
  isNonEmptyFile(filePath: string): boolean;
  /** True when the path exists and is a directory. */
  isDirectory(dirPath: string): boolean;
}

/**
 * Text of a settings file as other tools and shells write it: UTF-8 with or without a byte order mark, and the
 * UTF-16 that Windows PowerShell writes by default.
 */
export { decodeTextFile as decodeSettingsText } from "../json-file.js";

/** The real, node-backed port. Every operation is guarded so a reader can never throw. */
export function nodeScanFs(): ScanFs {
  return {
    readFile(filePath) {
      try {
        return statSync(filePath).isFile() ? readTextFileSync(filePath) : undefined;
      } catch {
        return undefined;
      }
    },
    readDir(dirPath) {
      try {
        return readdirSync(dirPath);
      } catch {
        return [];
      }
    },
    isFile(filePath) {
      try {
        return statSync(filePath).isFile();
      } catch {
        return false;
      }
    },
    isNonEmptyFile(filePath) {
      try {
        const stat = statSync(filePath);
        return stat.isFile() && stat.size > 0;
      } catch {
        return false;
      }
    },
    isDirectory(dirPath) {
      try {
        return statSync(dirPath).isDirectory();
      } catch {
        return false;
      }
    }
  };
}

/**
 * An in-memory port built from a `{ relativePath: contents }` map rooted at `root`. Pure — for unit
 * tests that want to exercise parsing without writing to disk. Directories are synthesized from the
 * ancestry of every file path so `isDirectory`/`readDir` behave like a real tree.
 */
export function fixtureScanFs(root: string, files: Readonly<Record<string, string>>): ScanFs {
  const norm = (p: string): string => path.resolve(p);
  const rootAbs = norm(root);
  const fileMap = new Map<string, string>();
  const dirs = new Set<string>([rootAbs]);
  for (const [rel, contents] of Object.entries(files)) {
    const abs = norm(path.join(rootAbs, rel));
    fileMap.set(abs, contents);
    let dir = path.dirname(abs);
    while (dir.length >= rootAbs.length) {
      dirs.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return {
    readFile: (filePath) => fileMap.get(norm(filePath)),
    readDir: (dirPath) => {
      const target = norm(dirPath);
      const names = new Set<string>();
      for (const abs of fileMap.keys()) {
        if (path.dirname(abs) === target) {
          names.add(path.basename(abs));
        }
      }
      for (const dir of dirs) {
        if (path.dirname(dir) === target && dir !== target) {
          names.add(path.basename(dir));
        }
      }
      return [...names];
    },
    isFile: (filePath) => fileMap.has(norm(filePath)),
    isNonEmptyFile: (filePath) => {
      const contents = fileMap.get(norm(filePath));
      return contents !== undefined && contents.length > 0;
    },
    isDirectory: (dirPath) => dirs.has(norm(dirPath))
  };
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readTextFileSync } from "../json-file.js";
