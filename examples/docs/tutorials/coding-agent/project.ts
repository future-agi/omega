// The project the coding agent fixes in this tutorial: add() subtracts, so test.mjs fails.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const BUGGY = "export const add = (a, b) => a - b;\n";
export const FIXED = "export const add = (a, b) => a + b;\n";

export const TEST = [
  'import { add } from "./src/math.mjs";',
  "const got = add(2, 3);",
  "if (got !== 5) {",
  "  console.log(`FAIL add(2, 3) = ${got}`);",
  "  process.exit(1);",
  "}",
  'console.log("PASS add(2, 3) = 5");',
  ""
].join("\n");

/** A new directory under the OS temp directory, with symlinks resolved. */
export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export async function main(root = tempDir("omega-project-")) {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "math.mjs"), BUGGY);
  writeFileSync(join(root, "test.mjs"), TEST);
  return root;
}

/** Write the buggy project into `root` and return its path. */
export const createProject = (root?: string) => main(root);

if (process.argv[1] === import.meta.filename) console.log(await main());
