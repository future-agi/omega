// The Python files of a project in which no agent was found: one concern, what the page of an empty project says about them. The
// files are those that discovery looks at (foreign-sources.ts), read as text and never run: which of them imports a framework that
// the Python bridge has no adapter for (sdks/python/omega_bridge/adapters). The look is bounded, so a large folder costs little.

import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import path from "node:path";
import type { StudioPythonSeen } from "@omega/studio-protocol";
import { PYTHON_EXCLUDED, pythonIdentifierExec } from "./foreign-sources.js";

/** Python agent frameworks without an adapter, by the package that a file imports. */
export const PYTHON_WITHOUT_ADAPTER: Readonly<Record<string, string>> = {
  llama_index: "LlamaIndex",
  haystack: "Haystack",
  dspy: "DSPy",
};

const MAX_FILES = 50;
const MAX_FOLDERS = 50;
const HEAD_BYTES = 16_384;
const IMPORTS = new RegExp(
  `^[ \\t]*(?:from|import)[ \\t]+(${Object.keys(PYTHON_WITHOUT_ADAPTER).join("|")})(?=[\\s.,]|$)`,
  "gmu",
);

function head(file: string): string {
  let open: number | undefined;
  try {
    open = openSync(file, "r");
    const bytes = Buffer.alloc(HEAD_BYTES);
    return bytes.toString("utf8", 0, readSync(open, bytes, 0, HEAD_BYTES, 0));
  } catch {
    return "";
  } finally {
    if (open !== undefined) closeSync(open);
  }
}

/** Undefined where the folder holds no Python file that discovery looks at. */
export function pythonSeen(root: string): StudioPythonSeen | undefined {
  const files: string[] = [],
    folders = [""];
  for (let at = 0; at < folders.length && files.length < MAX_FILES; at += 1) {
    const folder = folders[at]!;
    let entries;
    try {
      entries = readdirSync(path.join(root, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const name = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) {
        if (
          folders.length < MAX_FOLDERS &&
          !PYTHON_EXCLUDED.has(entry.name) &&
          pythonIdentifierExec(entry.name) !== null
        )
          folders.push(name);
        continue;
      }
      const stem = entry.name.slice(0, -3);
      if (
        !entry.isFile() ||
        !entry.name.endsWith(".py") ||
        pythonIdentifierExec(stem) === null ||
        stem === "__init__" ||
        stem === "conftest" ||
        stem.startsWith("test_") ||
        stem.endsWith("_test") ||
        files.length >= MAX_FILES
      )
        continue;
      files.push(name);
    }
  }
  if (files.length === 0) return undefined;
  const frameworks = new Set<string>(),
    using: string[] = [];
  for (const file of files) {
    const found = [...head(path.join(root, file)).matchAll(IMPORTS)].map(
      (match) => PYTHON_WITHOUT_ADAPTER[match[1]!]!,
    );
    if (found.length > 0) using.push(file);
    for (const framework of found) frameworks.add(framework);
  }
  return { files: (using.length > 0 ? using : files).slice(0, 3), frameworks: [...frameworks] };
}
